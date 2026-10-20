// F1 store: WakeRepo (STEP-4-PLAN §3 F1, G65, G67, G68, G88; DESIGN §0 wake, §2 chat sessions).
// Rulings accepted (orchestrator, 2026-10-20): one cursor per (account, project); acks by
// account, idempotent; a new cursor starts at 0 above the migration floor.
// Schema version 3 (src/store/schema.sql.ts SCHEMA_V3, migrate.ts SCHEMA_VERSION = 3; F2 takes 4)
// adds three tables: `wakes` (digest turns), `wake_cursors` (the last task_events id taken into a
// digest, per (account, project)) and `ff_requests` (fast-forward requests: not wakes, G88).
// Columns are the implementer's; the rows below are what the repo returns.
//
// Seams, src/store/wakes.ts (a repo like the others; construct it with `new WakeRepo(store)`, so
// store.ts needs no edit — adding `store.wakes` too is allowed):
//   export interface DigestChange {            // one task_events row, resolved for the renderer
//     event: number; at: number; task: TaskId; root: TaskId; project: ProjectKey | null;
//     node: string; to: TaskState; reason: string | null }
//   export interface WakeRow { id: number; account: AccountName; project: ProjectKey | null;
//     text: string; roots: TaskId[]; created_at: number; acked_at: number | null }
//   export type FfOutcome = 'ff' | 'dirty' | 'not-checked-out-moved' | 'diverged';
//   export const FF_OUTCOMES: readonly FfOutcome[];
//   export interface NewFfRequest { account: AccountName; project: ProjectKey; root: TaskId;
//     target: string; head: string; checkout: string }
//   export interface FfRequestRow extends NewFfRequest { id: number; created_at: number;
//     done_at: number | null; outcome: FfOutcome | null; done_head: string | null }
//   export interface LiveAttachment { id: string; project: ProjectKey | null; kind: 'chat' | 'issue'; attached_at: number }
//   export class WakeRepo {
//     constructor(store: Store);
//     pendingChanges(account: AccountName): DigestChange[];
//     cursor(account: AccountName, project: ProjectKey | null): number;
//     advance(account: AccountName, project: ProjectKey | null, event: number): void;
//     addWake(w: { account: AccountName; project: ProjectKey | null; text: string; roots: TaskId[] }): number;
//     get(id: number): WakeRow | undefined;
//     unacked(account: AccountName): WakeRow[];
//     ack(account: AccountName, ids: readonly number[]): number[];
//     liveAttachments(account: AccountName): LiveAttachment[];
//     addFf(r: NewFfRequest): number;
//     getFf(id: number): FfRequestRow | undefined;
//     pendingFf(account: AccountName): FfRequestRow[];
//     finishFf(account: AccountName, id: number, outcome: FfOutcome, head: string | null): boolean;
//   }
//
// Pins:
// - pendingChanges: the task_events of the account's pipelines (pipelines.account) whose id is
//   greater than the cursor of (account, project), ascending event id. `project` is the pipeline
//   root task's project (node tasks may carry none), `node` the task's node, `reason` the event's.
//   '@root' container events are included (node '@root'): the engine moves a pipeline's root to
//   done / cancelled when it closes (engine.ts 'close'), and that is a completion (DESIGN §9); the
//   renderer tells it as a pipeline line. Insert events count (their `to` is the first state).
// - cursor: 0 when (account, project) has none (ruling: a new cursor starts at 0); a null project is
//   its own key, with ONE cursor row however often it is advanced (SQLite's UNIQUE lets NULLs repeat,
//   so key it with a non-null stand-in or an upsert that matches NULL). advance never moves a
//   cursor back.
// - The floor (ruling): migration 3 records the highest task_events id present when it runs (0 on a
//   fresh database; where it is kept is the implementer's, e.g. `meta`), and pendingChanges takes
//   events above max(cursor, floor), so a live database's history is never digested.
// - addWake: created_at = clock.now(), acked_at null; ids ascend and are never reused (the mod
//   skips a resent id it already delivered, G67), so a deleted top row's id does not come back.
// - unacked(account): that account's wakes with acked_at null, ascending id.
// - ack(account, ids): acked_at = now on each listed id that is the account's and unacked; unknown
//   ids, another account's and already acked ones are ignored (no throw). Returns the ids acked,
//   ascending. Ack is by account, not attachment: after /clear the next poll comes from a new one.
// - liveAttachments: the account's attachments with detached_at and expired_at null, both kinds.
// - addFf: created_at = now, not done. pendingFf: the account's requests not done, ascending id.
// - finishFf: the first report wins: done_at = now, outcome, done_head = head; returns true. An
//   unknown id, another account's, or one already done → false, nothing written. On true, when the
//   account has an issue for the request's root (issues keyed (account, root)), one issue_events
//   row of kind 'ff_done' whose text names the outcome (and the head when given) is appended; the
//   issue's state is not changed (a resolved merge issue stays resolved). No issue → none raised.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { Store } from '../../src/store/store.ts';
import { FF_OUTCOMES, WakeRepo } from '../../src/store/wakes.ts';
import { SCHEMA_VERSION } from '../../src/store/migrate.ts';
import { SCHEMA_V1, SCHEMA_V2 } from '../../src/store/schema.sql.ts';

const P = 'local/afward/scratch';
const Q = 'github/o/other';

let clock: FakeClock;
let store: Store;
let repo: WakeRepo;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  repo = new WakeRepo(store);
});
afterEach(() => store.close());

const eventIds = (task: number): number[] =>
  (store.db.prepare('SELECT id FROM task_events WHERE task = ? ORDER BY id').all(task) as { id: number }[]).map((r) => r.id);

function attach(account: string, project: string | null, kind: 'chat' | 'issue' = 'chat'): string {
  return store.attachments.attach({
    session_id: `s-${clock.now()}-${Math.random()}`, cwd: '/w', project, account, kind,
    issue: kind === 'issue' ? 1 : undefined, protocol: 1, peer_uid: 1000, peer_pid: 1,
  });
}

describe('migration 3', () => {
  it('upgrades a version 2 database in place, keeping its rows, with a floor at its last event', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleetd-wakes-'));
    const file = join(dir, 'fleet.db');
    try {
      const db = new DatabaseSync(file);
      db.exec(SCHEMA_V1);
      db.exec(SCHEMA_V2);
      db.exec('PRAGMA user_version = 2;');
      db.exec(`
        INSERT INTO tasks (id, root, node, project, state, max_attempts) VALUES (1, 1, '@root', '${P}', 'running', 2);
        INSERT INTO tasks (id, root, node, state, max_attempts) VALUES (2, 1, 'implement', 'needs-input', 2);
        INSERT INTO pipelines (root, account, state) VALUES (1, 'owner', 'open');
        INSERT INTO task_events (task, at, from_state, to_state) VALUES (2, 1, NULL, 'running');
        INSERT INTO task_events (task, at, from_state, to_state) VALUES (2, 2, 'running', 'needs-input');`);
      db.close();

      const s2 = Store.open(file, clock);
      try {
        assert.ok(SCHEMA_VERSION >= 3, `SCHEMA_VERSION ${SCHEMA_VERSION}`);   // F2 takes 4 later
        assert.equal((s2.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
        assert.equal((s2.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 2);
        for (const t of ['wakes', 'wake_cursors', 'ff_requests']) {
          assert.ok(s2.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), `missing ${t}`);
        }
        const r2 = new WakeRepo(s2);
        assert.equal(r2.cursor('owner', P), 0, 'a new cursor starts at 0');
        assert.deepEqual(r2.pendingChanges('owner'), [], 'history before the migration is below the floor');
        s2.tasks.setState(2, 'running');
        assert.deepEqual(r2.pendingChanges('owner').map((c) => [c.task, c.to]), [[2, 'running']]);
      } finally {
        s2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('digest changes and cursors', () => {
  it('lists the account\'s events after the cursor, root container included, resolved, in event order', () => {
    const root = seedPipeline(store, { account: 'owner', project: P });
    const theirs = seedPipeline(store, { account: 'second', project: P });
    clock.advance(10);
    const t = seedTask(store, root, { node: 'implement', state: 'running' });
    seedTask(store, theirs, { state: 'running' });
    clock.advance(10);
    store.tasks.setState(t, 'failed', 'tests did not build');
    store.tasks.setState(root, 'cancelled', 'pipeline cancelled');   // engine.ts 'close' as cancelled
    store.tasks.setState(theirs, 'done', 'pipeline closed');

    const got = repo.pendingChanges('owner');
    assert.deepEqual(got.map((c) => [c.task, c.to]), [[t, 'running'], [t, 'failed'], [root, 'cancelled']], 'not the other account');
    const [ins, fail] = eventIds(t);
    assert.deepEqual(got[1], {
      event: fail, at: T0 + 20, task: t, root, project: P, node: 'implement', to: 'failed', reason: 'tests did not build',
    });
    assert.equal(got[0]!.event, ins);
    assert.equal(got[0]!.reason, null);
    assert.deepEqual(got[2], {
      event: eventIds(root)[0], at: T0 + 20, task: root, root, project: P, node: '@root', to: 'cancelled', reason: 'pipeline cancelled',
    });
  });

  it('a cursor is per (account, project) and only moves forward', () => {
    const inP = seedPipeline(store, { account: 'owner', project: P });
    const inQ = seedPipeline(store, { account: 'owner', project: Q });
    const none = seedPipeline(store, { account: 'owner', project: null });
    const a = seedTask(store, inP, { state: 'running' });
    const b = seedTask(store, inQ, { state: 'running' });
    const c = seedTask(store, none, { state: 'running' });
    assert.equal(repo.cursor('owner', P), 0);
    assert.equal(repo.cursor('owner', null), 0);

    repo.advance('owner', P, eventIds(a)[0]!);
    repo.advance('owner', null, eventIds(c)[0]!);
    repo.advance('owner', null, eventIds(c)[0]!);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM wake_cursors').get() as { n: number }).n, 2,
      'one row per key, the null project\'s included');
    assert.deepEqual(repo.pendingChanges('owner').map((x) => x.task), [b]);
    assert.equal(repo.pendingChanges('owner')[0]!.project, Q);

    store.tasks.setState(a, 'done');
    store.tasks.setState(c, 'done');
    assert.deepEqual(repo.pendingChanges('owner').map((x) => [x.task, x.to, x.project]),
      [[b, 'running', Q], [a, 'done', P], [c, 'done', null]]);

    repo.advance('owner', P, eventIds(a)[1]!);
    repo.advance('owner', P, eventIds(a)[0]!);   // backwards: ignored
    assert.equal(repo.cursor('owner', P), eventIds(a)[1]);
    assert.deepEqual(repo.pendingChanges('owner').map((x) => x.task), [b, c]);
    assert.equal(repo.cursor('second', P), 0, 'another account has its own');
  });
});

describe('wakes', () => {
  it('addWake, get, unacked: now, not acked, ascending, per account', () => {
    clock.advance(5);
    const w1 = repo.addWake({ account: 'owner', project: P, text: 'one', roots: [3, 9] });
    const w2 = repo.addWake({ account: 'owner', project: null, text: 'two', roots: [4] });
    const w3 = repo.addWake({ account: 'second', project: P, text: 'three', roots: [5] });
    assert.ok(w1 < w2 && w2 < w3);
    assert.deepEqual(repo.get(w1), { id: w1, account: 'owner', project: P, text: 'one', roots: [3, 9], created_at: T0 + 5, acked_at: null });
    assert.deepEqual(repo.unacked('owner').map((w) => w.id), [w1, w2]);
    assert.deepEqual(repo.unacked('second').map((w) => w.id), [w3]);
    assert.equal(repo.get(9999), undefined);
  });

  it('ack marks only the account\'s unacked ids and ignores the rest', () => {
    const w1 = repo.addWake({ account: 'owner', project: P, text: 'a', roots: [1] });
    const w2 = repo.addWake({ account: 'owner', project: P, text: 'b', roots: [1] });
    const w3 = repo.addWake({ account: 'second', project: P, text: 'c', roots: [2] });
    clock.advance(7);
    assert.deepEqual(repo.ack('owner', [w2, w3, 4242, w1]), [w1, w2]);
    assert.equal(repo.get(w1)?.acked_at, T0 + 7);
    assert.equal(repo.get(w3)?.acked_at, null, 'another account\'s wake is untouched');
    clock.advance(1);
    assert.deepEqual(repo.ack('owner', [w1]), [], 'already acked');
    assert.equal(repo.get(w1)?.acked_at, T0 + 7);
    assert.deepEqual(repo.ack('owner', []), []);
    assert.deepEqual(repo.unacked('owner'), []);
  });

  it('wake ids are never reused', () => {
    repo.addWake({ account: 'owner', project: P, text: 'a', roots: [1] });
    const top = repo.addWake({ account: 'owner', project: P, text: 'b', roots: [1] });
    store.db.prepare('DELETE FROM wakes WHERE id = ?').run(top);
    assert.ok(repo.addWake({ account: 'owner', project: P, text: 'c', roots: [1] }) > top);
  });

  it('liveAttachments: the account\'s attachments neither detached nor expired, both kinds', () => {
    const a = attach('owner', P);
    clock.advance(1);
    const b = attach('owner', null, 'issue');
    const gone = attach('owner', P);
    const old = attach('owner', Q);
    attach('second', P);
    store.attachments.detach(gone);
    store.db.prepare('UPDATE attachments SET expired_at = ? WHERE id = ?').run(clock.now(), old);
    const live = repo.liveAttachments('owner');
    assert.deepEqual(live.map((x) => x.id).sort(), [a, b].sort());
    assert.deepEqual(live.find((x) => x.id === b), { id: b, project: null, kind: 'issue', attached_at: T0 + 1 });
  });
});

describe('fast-forward requests', () => {
  const req = (over: Record<string, unknown> = {}) => ({
    account: 'owner', project: P, root: 0, target: 'main', head: 'a1b2c3d', checkout: '/w/scratch', ...over,
  });

  it('the outcomes are §2.2\'s four', () => {
    assert.deepEqual([...FF_OUTCOMES].sort(), ['dirty', 'diverged', 'ff', 'not-checked-out-moved']);
  });

  it('addFf, getFf, pendingFf', () => {
    const root = seedPipeline(store, { account: 'owner', project: P });
    clock.advance(3);
    const f1 = repo.addFf(req({ root }));
    const f2 = repo.addFf(req({ root, head: 'e4f5a6b' }));
    repo.addFf(req({ account: 'second', root }));
    assert.deepEqual(repo.getFf(f1), {
      id: f1, account: 'owner', project: P, root, target: 'main', head: 'a1b2c3d', checkout: '/w/scratch',
      created_at: T0 + 3, done_at: null, outcome: null, done_head: null,
    });
    assert.deepEqual(repo.pendingFf('owner').map((f) => f.id), [f1, f2]);
  });

  it('finishFf: first report wins; unknown and other accounts\' ids are refused', () => {
    const root = seedPipeline(store, { account: 'owner', project: P });
    const f = repo.addFf(req({ root }));
    const theirs = repo.addFf(req({ account: 'second', root }));
    clock.advance(4);
    assert.equal(repo.finishFf('owner', theirs, 'ff', null), false);
    assert.equal(repo.getFf(theirs)?.done_at, null);
    assert.equal(repo.finishFf('owner', 9999, 'ff', null), false);
    assert.equal(repo.finishFf('owner', f, 'ff', 'a1b2c3d'), true);
    assert.deepEqual([repo.getFf(f)?.done_at, repo.getFf(f)?.outcome, repo.getFf(f)?.done_head], [T0 + 4, 'ff', 'a1b2c3d']);
    clock.advance(1);
    assert.equal(repo.finishFf('owner', f, 'dirty', null), false);
    assert.equal(repo.getFf(f)?.outcome, 'ff');
    assert.deepEqual(repo.pendingFf('owner'), []);
  });

  it('finishFf appends to the merge\'s issue without reopening it, and raises none', () => {
    const root = seedPipeline(store, { account: 'owner', project: P });
    const other = seedPipeline(store, { account: 'owner', project: P });
    const issue = store.issues.raise({ account: 'owner', kind: 'completion', root, title: 'spec merged', text: 'merged' });
    store.issues.resolve(issue);
    const before = store.issues.events(issue).length;

    assert.equal(repo.finishFf('owner', repo.addFf(req({ root })), 'diverged', 'cafe999'), true);
    const evs = store.issues.events(issue);
    assert.equal(evs.length, before + 1);
    assert.equal(evs.at(-1)!.kind, 'ff_done');
    assert.match(evs.at(-1)!.text, /diverged/);
    assert.match(evs.at(-1)!.text, /cafe999/);
    assert.equal(store.issues.get(issue)?.state, 'resolved');

    assert.equal(repo.finishFf('owner', repo.addFf(req({ root: other })), 'ff', 'beef123'), true);
    assert.equal(store.issues.open('owner').length, 0, 'no issue raised for a root without one');
  });
});
