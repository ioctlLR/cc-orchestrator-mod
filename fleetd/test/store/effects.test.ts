// Sub-item 0b, store half: the `effects` table (the outbox) and EffectRepo, and schema
// migration 2 (STEP-2-PLAN.md §2.4, §3 Item 0 "0b", §6 G45; DESIGN.md §8 Storage). The engine
// half is test/templates/outbox.test.ts.
//
// Seam (written by the implementer):
//
//   src/store/schema.sql.ts   SCHEMA_V1 unchanged; the version 2 DDL beside it (its export name
//                             is not pinned): CREATE TABLE effects exactly as §2.4, and
//                             issue_events gains `effect INTEGER`, UNIQUE (NULLs allowed, many),
//                             on a fresh db and on one upgraded from version 1 alike (ALTER TABLE
//                             ADD COLUMN cannot carry UNIQUE, so the upgrade needs a unique index).
//   src/store/migrate.ts      SCHEMA_VERSION = 2; migrate() takes a fresh db to 2 and a version 1
//                             db to 2 keeping its rows (plan §3 0b: "version 2", not an in-place
//                             edit of SCHEMA_V1).
//   src/store/effects.ts      export type EffectState = 'pending' | 'done' | 'failed'
//                             export interface EffectRow { id: number; root: TaskId | null;
//                               task: TaskId | null; op: EffectOp; state: EffectState; tries: number;
//                               error: string | null; created_at: number; settled_at: number | null }
//                             export class EffectRepo {
//                               add(op: EffectOp, task?: TaskId, root?: TaskId): number;   // §2.4
//                               pending(): EffectRow[];                                    // §2.4
//                               settle(id: number, state: 'done' | 'failed', error?: string): void; // §2.4
//                               get(id: number): EffectRow | undefined;                   // added (pinned here)
//                             }
//   src/store/store.ts        Store gains `readonly effects: EffectRepo`.
//
// Pinned (the plan is silent; the simplest rules that fit it and the store's repository rules
// in src/store/store.ts):
// - add() writes state 'pending', tries 0, error null, created_at = store.clock.now(),
//   settled_at null; `task` / `root` null when not given. The op is stored verbatim as JSON
//   (G45) and get()/pending() return it deepEqual to what was added, nested `then` plans included.
// - add() inside an outer store.tx joins it: rolled back with it.
// - pending(): the rows in state 'pending', in id order (resumeEffects re-issues in id order).
// - settle(): sets state, settled_at = now, error = the given error or null. Throws on an unknown
//   id, and on a row that is not pending (a once-only action; the row is left unchanged).
// - `tries` (owner's ruling) counts how many times the row was issued: the live run plus each
//   resume. add() writes 0; the engine counts each issue before the port call
//   (test/templates/outbox.test.ts). The repo method it uses for that is not pinned here.
// - No foreign keys on effects are pinned (the tests use real task ids anyway).
// - issue_events.effect is written by IssueRepo.raise(i, effect?), which dedupes on it in one tx
//   (tested in test/ports/fleet-ports.test.ts); here only the column and its uniqueness are pinned.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { migrate, SCHEMA_VERSION } from '../../src/store/migrate.ts';
import { SCHEMA_V1 } from '../../src/store/schema.sql.ts';
import { Store } from '../../src/store/store.ts';
import type { EffectRow } from '../../src/store/effects.ts';
import type { EffectOp } from '../../src/templates/plan.ts';

type Row = Record<string, unknown>;

const CHECK_FAILED = /CHECK constraint failed/;
const UNIQUE_FAILED = /UNIQUE constraint failed/;
const NOT_A_TYPE_ERROR = (e: unknown): boolean => e instanceof Error && !(e instanceof TypeError);

const columns = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r['name']));

const userVersion = (db: DatabaseSync): number =>
  Number((db.prepare('PRAGMA user_version').get() as Row)['user_version']);

const ISSUE_OP: EffectOp = { op: 'raise-issue', issue: { account: 'owner', kind: 'note', root: 7, title: 't', text: 'x' } };
const GATE_OP = (task: number, root: number): EffectOp => ({
  op: 'commit-gate', task,
  then: [{ op: 'advance', from: task }, { op: 'raise-issue', issue: { account: 'owner', kind: 'gate', root, title: 'g', text: 'y' } }],
});

function setup(): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(T0);
  return { store: memoryStore(clock), clock };
}

describe('schema version 2: effects and issue_events.effect (0b)', () => {
  it('a fresh database is at version 2 with the effects table of §2.4', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      assert.ok(SCHEMA_VERSION >= 2, 'version 2 or later');
      assert.equal(userVersion(db), SCHEMA_VERSION);
      assert.deepEqual(columns(db, 'effects').sort(),
        ['created_at', 'error', 'id', 'op', 'root', 'settled_at', 'state', 'task', 'tries'].sort());
      assert.ok(columns(db, 'issue_events').includes('effect'), 'issue_events.effect');
    } finally {
      db.close();
    }
  });

  it('a version 1 database migrates to 2 and keeps its rows', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec(SCHEMA_V1);
      db.exec('PRAGMA user_version = 1;');
      db.prepare("INSERT INTO issues (account, kind, root, title, state, created_at, updated_at) VALUES ('owner', 'k', 1, 't', 'open', 1, 1)").run();
      db.prepare("INSERT INTO issue_events (issue, at, kind, text) VALUES (1, 1, 'k', 'before v2')").run();
      assert.ok(!columns(db, 'issue_events').includes('effect'));

      migrate(db);
      assert.equal(userVersion(db), SCHEMA_VERSION);
      assert.ok(columns(db, 'effects').length > 0, 'effects exists');
      const ev = db.prepare('SELECT * FROM issue_events').all() as Row[];
      assert.equal(ev.length, 1);
      assert.equal(ev[0]?.['text'], 'before v2');
      assert.equal(ev[0]?.['effect'], null);

      // Unique on the upgrade path too (ADD COLUMN cannot carry UNIQUE: a unique index does).
      const ins = db.prepare("INSERT INTO issue_events (issue, at, kind, text, effect) VALUES (1, 2, 'k', 't', ?)");
      ins.run(null);
      ins.run(null);
      ins.run(5);
      assert.throws(() => ins.run(5), UNIQUE_FAILED);

      assert.doesNotThrow(() => migrate(db), 'migrating again is a no-op');
      assert.equal(userVersion(db), SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it('issue_events.effect is unique; NULLs are not', () => {
    const { store } = setup();
    const ins = store.db.prepare("INSERT INTO issue_events (issue, at, kind, text, effect) VALUES (1, 1, 'k', 't', ?)");
    ins.run(null);
    ins.run(null);
    ins.run(5);
    assert.throws(() => ins.run(5), UNIQUE_FAILED);
  });

  it('effects.state is CHECKed', () => {
    const { store } = setup();
    assert.throws(() => store.db.prepare("INSERT INTO effects (op, state, created_at) VALUES ('{}', 'bogus', 1)").run(), CHECK_FAILED);
    for (const s of ['pending', 'done', 'failed']) {
      assert.doesNotThrow(() => store.db.prepare('INSERT INTO effects (op, state, created_at) VALUES (?, ?, 1)').run('{}', s));
    }
  });

  it('a file store reopened keeps pending effects (the point of the outbox)', () => {
    const file = join(tmpDir(), 'fleet.db');
    const clock = new FakeClock(T0);
    const a = Store.open(file, clock);
    const id = a.effects.add(ISSUE_OP);
    a.close();
    const b = Store.open(file, clock);
    try {
      assert.deepEqual(b.effects.pending().map((r) => r.id), [id]);
      assert.deepEqual(b.effects.get(id)?.op, ISSUE_OP);
    } finally {
      b.close();
    }
  });
});

describe('EffectRepo (0b)', () => {
  it('add writes a pending row and returns its id; the op round-trips verbatim', () => {
    const { store } = setup();
    const id = store.effects.add(ISSUE_OP);
    assert.equal(typeof id, 'number');
    const r = store.effects.get(id) as EffectRow;
    assert.deepEqual(r, {
      id, root: null, task: null, op: ISSUE_OP, state: 'pending', tries: 0, error: null, created_at: T0, settled_at: null,
    });
    const raw = store.db.prepare('SELECT op FROM effects WHERE id = ?').get(id) as Row;
    assert.deepEqual(JSON.parse(String(raw['op'])), ISSUE_OP, 'stored as the op\'s JSON');
  });

  it('add records task and root; a nested follow-up plan round-trips', () => {
    const { store } = setup();
    const root = seedPipeline(store);
    const task = seedTask(store, root, { seq: 1 });
    const op = GATE_OP(task, root);
    const id = store.effects.add(op, task, root);
    const r = store.effects.get(id) as EffectRow;
    assert.equal(r.task, task);
    assert.equal(r.root, root);
    assert.deepEqual(r.op, op);
  });

  it('get of an unknown id is undefined', () => {
    const { store } = setup();
    assert.equal(store.effects.get(999), undefined);
  });

  it('ids increase; pending() lists only pending rows, in id order', () => {
    const { store, clock } = setup();
    const root = seedPipeline(store);
    const t1 = seedTask(store, root, { seq: 1 });
    const t2 = seedTask(store, root, { seq: 2 });
    const a = store.effects.add(ISSUE_OP);
    clock.advance(10);
    const b = store.effects.add({ op: 'poll-external', task: t1 }, t1, root);
    const c = store.effects.add({ op: 'stop', task: t2, why: 'cancel' }, t2, root);
    assert.ok(a < b && b < c);
    assert.deepEqual(store.effects.pending().map((r) => r.id), [a, b, c]);
    assert.equal(store.effects.get(b)?.created_at, T0 + 10);
    store.effects.settle(b, 'done');
    assert.deepEqual(store.effects.pending().map((r) => r.id), [a, c]);
    store.effects.settle(a, 'failed', 'boom');
    assert.deepEqual(store.effects.pending().map((r) => r.id), [c]);
  });

  it('settle done: state, settled_at now, no error', () => {
    const { store, clock } = setup();
    const id = store.effects.add(ISSUE_OP);
    clock.advance(500);
    store.effects.settle(id, 'done');
    const r = store.effects.get(id) as EffectRow;
    assert.equal(r.state, 'done');
    assert.equal(r.settled_at, T0 + 500);
    assert.equal(r.error, null);
    assert.equal(r.created_at, T0);
  });

  it('settle failed keeps the error', () => {
    const { store, clock } = setup();
    const id = store.effects.add(ISSUE_OP);
    clock.advance(7);
    store.effects.settle(id, 'failed', 'git refused');
    const r = store.effects.get(id) as EffectRow;
    assert.equal(r.state, 'failed');
    assert.equal(r.error, 'git refused');
    assert.equal(r.settled_at, T0 + 7);
  });

  it('settle throws on an unknown id', () => {
    const { store } = setup();
    assert.throws(() => store.effects.settle(42, 'done'), /42/);
  });

  it('settle is once-only: a second settle throws and changes nothing', () => {
    const { store, clock } = setup();
    const id = store.effects.add(ISSUE_OP);
    store.effects.settle(id, 'failed', 'first');
    clock.advance(1000);
    assert.throws(() => store.effects.settle(id, 'done'), NOT_A_TYPE_ERROR);
    assert.throws(() => store.effects.settle(id, 'failed', 'second'), NOT_A_TYPE_ERROR);
    const r = store.effects.get(id) as EffectRow;
    assert.equal(r.state, 'failed');
    assert.equal(r.error, 'first');
    assert.equal(r.settled_at, T0);
  });

  it('add joins an outer transaction and rolls back with it', () => {
    const { store } = setup();
    assert.throws(() => store.tx(() => {
      store.effects.add(ISSUE_OP);
      throw new Error('rolled back');
    }), /rolled back/);
    assert.deepEqual(store.effects.pending(), []);
    const n = Number((store.db.prepare('SELECT COUNT(*) AS n FROM effects').get() as Row)['n']);
    assert.equal(n, 0);
  });
});
