// SnapshotRepo (STEP-2-PLAN.md §3 2c "snapshots repo", §1 store/snapshots.ts; DESIGN §4 Commits and
// snapshots, §8): the `snapshots` rows (schema v1: id, attempt, seq, ref, tree, created_at) and the
// attempts' `policy_violations` that a snapshot or a gate commit finds. The git side
// (src/git/{commits,snapshots}.ts) is tested in test/git/{commits,snapshots}.test.ts.
//
// Seam (src/store/snapshots.ts, new, the implementer's):
//   export interface SnapshotRow { id: number; attempt: number; seq: number; ref: string; tree: string; created_at: number }
//   export interface Violation { kind: 'gitignore' | 'gitlink' | 'nested-repo'; path: string; [k: string]: unknown }
//   export class SnapshotRepo {
//     constructor(store: Store);
//     nextSeq(attempt: number): number;
//     add(s: { attempt: number; seq: number; ref: string; tree: string; violations?: Violation[] }): number;
//     addViolations(attempt: number, v: Violation[]): void;
//     get(id: number): SnapshotRow | undefined;
//     byRef(ref: string): SnapshotRow | undefined;
//     forAttempt(attempt: number): SnapshotRow[];
//     forRoot(root: TaskId): SnapshotRow[];
//   }
//
// Pinned rules (the plan names the repo only; the simplest that serves 2c, 6d and 7a):
// - Constructed directly (`new SnapshotRepo(store)`), as ArtifactRepo was: store.ts is not 2c's file.
//   Wiring it onto Store later is allowed and breaks nothing here.
// - nextSeq: 1 + the attempt's highest seq, 1 when it has none; other attempts do not count (§4 "seq
//   counts the snapshots of one attempt").
// - add: one store.tx() that checks, then inserts the row (created_at = store.clock.now()) and appends
//   `violations` (when given and non-empty) to the attempt's policy_violations. It throws, writing
//   nothing (no row, no violation), on an unknown attempt, a taken (attempt, seq), or a ref already
//   recorded (schema v1 has no unique index, so the repo checks). Returns the row id.
// - addViolations: appends to the attempt's policy_violations, a JSON array stored with the entries
//   as given, in order; never replaces (a NULL column starts as []). An empty list changes nothing.
//   It throws on an unknown attempt, and works on an ended one (an attempt's end snapshot follows
//   `attempts.end`, which itself throws on a non-running attempt).
// - get, byRef: the row or undefined. forAttempt: by seq. forRoot: every row whose attempt's task has
//   that root, by id (6d prunes them; ownsRef and judges' diffs read them); [] when none.
// - Rows are plain objects (mapped, as every repo returns them).
//
// Left open: deletion (6d's cleanup prunes refs; whether rows go too is 6d's); a `why` column.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';
import { SnapshotRepo, type SnapshotRow } from '../../src/store/snapshots.ts';

let clock: FakeClock;
let store: Store;
let repo: SnapshotRepo;
let root: TaskId;
let a1: number;
let a2: number;

const start = (task: TaskId) => store.attempts.start({ task, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });
const T = 'a'.repeat(40);
const ref = (attempt: number, seq: number, r: TaskId = root) => `refs/fleet/${r}/7/${attempt}/${seq}`;
const raw = () => store.db.prepare('SELECT * FROM snapshots ORDER BY id').all().map((r) => ({ ...r }));
const violations = (attempt: number) => store.attempts.get(attempt)?.policy_violations;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  repo = new SnapshotRepo(store);
  root = seedPipeline(store);
  a1 = start(seedTask(store, root, { node: 'tests' }));
  a2 = start(seedTask(store, root, { node: 'implement' }));
});
afterEach(() => store.close());

describe('SnapshotRepo: rows', () => {
  it('add then get returns the row with every column; created_at is the clock', () => {
    clock.advance(5);
    const id = repo.add({ attempt: a1, seq: 1, ref: ref(a1, 1), tree: T });
    assert.deepEqual(repo.get(id), { id, attempt: a1, seq: 1, ref: ref(a1, 1), tree: T, created_at: T0 + 5 });
    assert.equal(repo.get(id + 99), undefined);
  });

  it('nextSeq counts per attempt from 1', () => {
    assert.equal(repo.nextSeq(a1), 1);
    repo.add({ attempt: a1, seq: 1, ref: ref(a1, 1), tree: T });
    repo.add({ attempt: a1, seq: 2, ref: ref(a1, 2), tree: T });
    assert.equal(repo.nextSeq(a1), 3);
    assert.equal(repo.nextSeq(a2), 1);
    repo.add({ attempt: a1, seq: 7, ref: ref(a1, 7), tree: T });
    assert.equal(repo.nextSeq(a1), 8, '1 + the highest, not the count');
  });

  it('a taken (attempt, seq), a recorded ref or an unknown attempt throws and writes nothing', () => {
    repo.add({ attempt: a1, seq: 1, ref: ref(a1, 1), tree: T });
    const before = raw();
    const v = [{ kind: 'gitignore' as const, path: '.gitignore' }];
    assert.throws(() => repo.add({ attempt: a1, seq: 1, ref: ref(a1, 9), tree: T, violations: v }));
    assert.throws(() => repo.add({ attempt: a2, seq: 1, ref: ref(a1, 1), tree: T, violations: v }));
    assert.throws(() => repo.add({ attempt: 9_999, seq: 1, ref: ref(9_999, 1), tree: T }));
    assert.deepEqual(raw(), before);
    assert.equal(violations(a1), null);
    assert.equal(violations(a2), null);
  });

  it('byRef, forAttempt by seq, forRoot by id across the root’s tasks only', () => {
    const other = seedPipeline(store);
    const a3 = start(seedTask(store, other, { node: 'tests' }));
    const x = repo.add({ attempt: a2, seq: 2, ref: ref(a2, 2), tree: T });
    const y = repo.add({ attempt: a1, seq: 1, ref: ref(a1, 1), tree: T });
    const z = repo.add({ attempt: a2, seq: 1, ref: ref(a2, 1), tree: T });
    repo.add({ attempt: a3, seq: 1, ref: ref(a3, 1, other), tree: T });
    assert.equal(repo.byRef(ref(a1, 1))?.id, y);
    assert.equal(repo.byRef(ref(a1, 2)), undefined);
    assert.deepEqual(repo.forAttempt(a2).map((r: SnapshotRow) => r.seq), [1, 2]);
    assert.deepEqual(repo.forRoot(root).map((r: SnapshotRow) => r.id), [x, y, z]);
    assert.deepEqual(repo.forRoot(other).map((r: SnapshotRow) => r.attempt), [a3]);
    assert.deepEqual(repo.forRoot(9_999), []);
    assert.deepEqual(repo.forAttempt(9_999), []);
  });

  it('rows are plain objects', () => {
    const id = repo.add({ attempt: a1, seq: 1, ref: ref(a1, 1), tree: T });
    for (const r of [repo.get(id), repo.byRef(ref(a1, 1)), ...repo.forAttempt(a1), ...repo.forRoot(root)]) {
      assert.equal(Object.getPrototypeOf(r), Object.prototype);
    }
  });
});

describe('SnapshotRepo: policy violations on the attempt (§4 "the attempt records a policy violation")', () => {
  it('add with violations appends them in the same transaction', () => {
    const v = [{ kind: 'gitignore' as const, path: '.gitignore', ref: ref(a1, 1) }, { kind: 'nested-repo' as const, path: 'vendor/x' }];
    repo.add({ attempt: a1, seq: 1, ref: ref(a1, 1), tree: T, violations: v });
    assert.deepEqual(violations(a1), v);
    repo.add({ attempt: a1, seq: 2, ref: ref(a1, 2), tree: T, violations: [] });
    repo.add({ attempt: a1, seq: 3, ref: ref(a1, 3), tree: T });
    assert.deepEqual(violations(a1), v, 'none given, none added');
    assert.equal(violations(a2), null);
  });

  it('addViolations appends, never replaces, and works after the attempt ended', () => {
    const first = [{ kind: 'gitlink' as const, path: 'vendor/lib' }];
    const second = [{ kind: 'gitignore' as const, path: 'sub/.gitignore' }, { kind: 'gitignore' as const, path: '.gitignore' }];
    repo.addViolations(a2, first);
    store.attempts.end(a2, { state: 'failed' });
    repo.addViolations(a2, second);
    assert.deepEqual(violations(a2), [...first, ...second]);
    repo.addViolations(a2, []);
    assert.deepEqual(violations(a2), [...first, ...second]);
    const stored = store.db.prepare('SELECT policy_violations AS v FROM attempts WHERE id = ?').get(a2) as { v: string };
    assert.deepEqual(JSON.parse(stored.v), [...first, ...second], 'a JSON array in the column');
  });

  it('addViolations on an unknown attempt throws; an empty list on a fresh attempt leaves it null', () => {
    assert.throws(() => repo.addViolations(9_999, [{ kind: 'gitignore', path: '.gitignore' }]));
    repo.addViolations(a1, []);
    assert.equal(violations(a1), null);
  });
});
