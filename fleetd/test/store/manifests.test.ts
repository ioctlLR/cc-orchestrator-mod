// Sub-item 5b: ManifestRepo, the `manifests` table (STEP-2-PLAN §3 5b's file list, §3 7a "recorded in
// `manifests`"; DESIGN §8 "the citation manifests delivered", §4a In, §6 Minimal context, §7 "Handoffs carry
// citations"). Columns are schema v1's: id, task, attempt, session, groups, delivered_at. No migration.
//
// What `manifests` records: each citation manifest fleetd itself delivers to a worker, one row per delivery:
// a first turn's (7a writes it: the node's declared inputs, the latest handoff's citations; never file content),
// a replacement's first turn (5a's relaunch, composed by 7a), and later a judge call's (item 4, §7 Judges). Not an
// ESA relay's first turn: ESA composes that itself from the session's handoff (X10, X12), so fleetd delivers no
// manifest and writes no row. The plan names the file under 5b and the writing under 7a; this file pins only 5b's
// part, the repo (G218). When the row is written and what goes in its groups are 7a's. The one recorder rule that touches
// manifests (a session_start attaches the delivery that went with the delegate) is S3 in test/esa/events.test.ts.
//
// Seam (src/store/manifests.ts, new):
//   export interface ManifestRow { id: number; task: TaskId; attempt: number; session: number | null;
//     groups: CitationGroup[]; delivered_at: number }
//   export interface NewManifest { task: TaskId; attempt: number; session?: number | null; groups: CitationGroup[] }
//   export class ManifestRepo {
//     constructor(store: Store);
//     record(m: NewManifest): number;                       // the row id
//     get(id: number): ManifestRow | undefined;
//     forAttempt(attempt: number): ManifestRow[];           // by id
//     forTask(task: TaskId): ManifestRow[];                 // by id, every attempt of the task
//     latest(task: TaskId): ManifestRow | undefined;        // the highest id
//     attachSession(attempt: number, session: number): number;   // rows updated
//   }
// Constructed directly (`new ManifestRepo(store)`): store.ts is edited by other items in flight, so wiring it
// as `store.manifests` comes later and breaks nothing here.
//
// Rules (the plan is silent; the store's repo rules, src/store/store.ts header, where they apply):
//   M1 record writes one row: delivered_at = store.clock.now(), groups stored as JSON and read back equal, session
//      null when omitted (the first turn goes with the delegate, before any sessions row exists).
//   M2 record refuses (throws, writes nothing): an unknown attempt; an attempt of another task; a session that is
//      not a sessions row of that attempt; groups that are not an array of { header: string, citations: array }
//      whose citations each have a string path. Nothing else about a citation is checked here (the gate's validator
//      checks lines against the tree, 5c; 7a builds the groups).
//   M3 forAttempt and forTask list by id ([] when none); latest is the task's highest id (undefined when none); get
//      of an unknown id is undefined. Rows are plain objects.
//   M4 attachSession(attempt, session) sets `session` on that attempt's rows that have none and returns how many;
//      rows that have a session, and other attempts' rows, are unchanged; a session not of that attempt throws.
//
// Left open: a size cap on groups (7a bounds the first turn); retention (6d's cleanup removes the task's rows with
// its artifacts, or keeps them for G57's `result`).
//
// Until src/store/manifests.ts exists this file fails to import.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import { ManifestRepo, type ManifestRow } from '../../src/store/manifests.ts';

let clock: FakeClock;
let store: Store;
let repo: ManifestRepo;
let task: TaskId;
let other: TaskId;
let attempt: number;
let session: number;

const G = (header: string, p = 'src/a.ts'): CitationGroup => ({ header, citations: [{ path: p, lines: [[1, 2]] }] });

function startAttempt(t: TaskId): number {
  return store.attempts.start({ task: t, endpoint: 'llama-router', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });
}

const count = (): number => Number((store.db.prepare('SELECT COUNT(*) AS c FROM manifests').get() as { c: number }).c);

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  repo = new ManifestRepo(store);
  const root = seedPipeline(store);
  task = seedTask(store, root, { node: 'tests' });
  other = seedTask(store, root, { node: 'review' });
  attempt = startAttempt(task);
  session = store.attempts.addSession(attempt, { esa_job: 'j-1', conversation_id: 'c-1' });
});

describe('ManifestRepo (5b)', () => {
  it('M1: one row per delivery; delivered_at the clock; groups round trip; session null when omitted', () => {
    clock.advance(5);
    const groups = [G('The card'), { header: 'The latest handoff', citations: [{ path: 'notes/h.md' }, { path: 'src/b.ts', lines: [[3, 9], [12, 12]] as [number, number][] }] }];
    const id = repo.record({ task, attempt, groups });
    assert.deepEqual(repo.get(id), { id, task, attempt, session: null, groups, delivered_at: T0 + 5 });
    const id2 = repo.record({ task, attempt, session, groups: [] });
    assert.equal(repo.get(id2)?.session, session);
    assert.deepEqual(repo.get(id2)?.groups, []);
    assert.equal(count(), 2);
    const raw = store.db.prepare('SELECT groups FROM manifests WHERE id = ?').get(id) as { groups: string };
    assert.deepEqual(JSON.parse(raw.groups), groups, 'stored as JSON text');
  });

  const REFUSED: { name: string; m: () => Parameters<ManifestRepo['record']>[0] }[] = [
    { name: 'an unknown attempt', m: () => ({ task, attempt: attempt + 99, groups: [G('x')] }) },
    { name: 'an attempt of another task', m: () => ({ task: other, attempt, groups: [G('x')] }) },
    { name: 'an unknown session', m: () => ({ task, attempt, session: session + 99, groups: [G('x')] }) },
    { name: 'groups not an array', m: () => ({ task, attempt, groups: { header: 'x' } as unknown as CitationGroup[] }) },
    { name: 'a group without a header', m: () => ({ task, attempt, groups: [{ citations: [] }] as unknown as CitationGroup[] }) },
    { name: 'a header that is not a string', m: () => ({ task, attempt, groups: [{ header: 7, citations: [] }] as unknown as CitationGroup[] }) },
    { name: 'citations not an array', m: () => ({ task, attempt, groups: [{ header: 'x', citations: 'src/a.ts' }] as unknown as CitationGroup[] }) },
    { name: 'a citation without a path', m: () => ({ task, attempt, groups: [{ header: 'x', citations: [{ lines: [[1, 2]] }] }] as unknown as CitationGroup[] }) },
    { name: 'a null group', m: () => ({ task, attempt, groups: [null] as unknown as CitationGroup[] }) },
  ];
  for (const c of REFUSED) {
    it(`M2: record refuses ${c.name} and writes nothing`, () => {
      assert.throws(() => repo.record(c.m()));
      assert.equal(count(), 0);
    });
  }

  it('M2: a session of another attempt of the same task is refused', () => {
    store.attempts.end(attempt, { state: 'failed' });
    const second = startAttempt(task);
    assert.throws(() => repo.record({ task, attempt: second, session, groups: [] }));
    assert.equal(count(), 0);
  });

  it('M3: forAttempt and forTask by id, latest the highest id, unknowns empty', () => {
    assert.deepEqual(repo.forTask(task), []);
    assert.equal(repo.latest(task), undefined);
    assert.equal(repo.get(1), undefined);
    const a1 = repo.record({ task, attempt, groups: [G('one')] });
    const a2 = repo.record({ task, attempt, session, groups: [G('two')] });
    store.attempts.end(attempt, { state: 'failed' });
    const second = startAttempt(task);
    const b1 = repo.record({ task, attempt: second, groups: [G('three')] });
    const otherAttempt = (() => { const id = startAttempt(other); repo.record({ task: other, attempt: id, groups: [] }); return id; })();
    assert.deepEqual(repo.forAttempt(attempt).map((r: ManifestRow) => r.id), [a1, a2]);
    assert.deepEqual(repo.forAttempt(second).map((r: ManifestRow) => r.id), [b1]);
    assert.deepEqual(repo.forTask(task).map((r: ManifestRow) => r.id), [a1, a2, b1]);
    assert.equal(repo.latest(task)?.id, b1);
    assert.equal(repo.forAttempt(otherAttempt).length, 1);
    assert.deepEqual(repo.forAttempt(9999), []);
    const r = repo.get(a1)!;
    assert.equal(Object.getPrototypeOf(r), Object.prototype, 'a plain object');
    assert.equal(Object.getPrototypeOf(r.groups[0]), Object.prototype);
  });

  it('M4: attachSession fills only the attempt\'s rows with no session and counts them', () => {
    const none1 = repo.record({ task, attempt, groups: [G('one')] });
    const none2 = repo.record({ task, attempt, groups: [G('two')] });
    const has = repo.record({ task, attempt, session, groups: [G('three')] });
    const otherAttempt = startAttempt(other);
    const elsewhere = repo.record({ task: other, attempt: otherAttempt, groups: [] });
    const s2 = store.attempts.addSession(attempt, { esa_job: 'j-1', conversation_id: 'c-2' });
    assert.equal(repo.attachSession(attempt, s2), 2);
    assert.equal(repo.get(none1)?.session, s2);
    assert.equal(repo.get(none2)?.session, s2);
    assert.equal(repo.get(has)?.session, session, 'a row with a session keeps it');
    assert.equal(repo.get(elsewhere)?.session, null, 'another attempt\'s row is untouched');
    assert.equal(repo.attachSession(attempt, s2), 0, 'nothing left to attach');
    const foreign = store.attempts.addSession(otherAttempt, { esa_job: 'j-2', conversation_id: 'c-3' });
    assert.throws(() => repo.attachSession(attempt, foreign), 'a session of another attempt');
    assert.equal(repo.get(elsewhere)?.session, null);
  });
});
