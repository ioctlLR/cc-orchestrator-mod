// ArtifactRepo (STEP-2-PLAN.md §3 0e; §6 G47; DESIGN §8 Storage): the `artifacts` index, one row
// per artifact file a task holds. Columns are schema.sql.ts's: id, task, name, path, kind, bytes,
// sha256, created_at. The disk side (src/ports/artifacts.ts) is tested in test/ports/artifacts.test.ts.
//
// Seam (src/store/artifacts.ts, new, the implementer's):
//   export interface ArtifactRow { id: number; task: TaskId; name: string; path: string; kind: string;
//     bytes: number; sha256: string; created_at: number }
//   export class ArtifactRepo {
//     constructor(store: Store);
//     put(a: { task: TaskId; name: string; path: string; kind: string; bytes: number; sha256: string }): number;
//     get(task: TaskId, name: string): ArtifactRow | undefined;
//     forTask(task: TaskId): ArtifactRow[];
//   }
//
// Pinned rules (the plan is silent; the simplest that fits):
// - The repo is constructed directly (`new ArtifactRepo(store)`), not reached as `store.artifacts`:
//   0b edits src/store/ in parallel and this item does not touch store.ts. Wiring it onto Store
//   later is allowed and does not break these tests.
// - One row per (task, name): put on an existing (task, name) replaces bytes, sha256, path, kind
//   and created_at in place and returns the same id (a re-issued writeArtifact after a crash, §2.4
//   "writeArtifact overwrites", leaves one row). put runs in store.tx() as a SELECT of the
//   (task, name) row, then an UPDATE of it or an INSERT: schema v1 has no unique index on
//   (task, name), so an upsert statement cannot do it, and this item adds no migration.
// - created_at is store.clock.now() at the latest put (the file it names was replaced then).
// - `name` is stored as given ('cards[]' stays 'cards[]'); `path` is stored as given.
// - forTask lists that task's rows by name; get of an unknown (task, name) is undefined.
// - get and forTask return plain objects (mapped rows, as every repo does; the strict deepEqual
//   below compares prototypes, and a raw node:sqlite row has a null prototype).
// - artifacts.task has no FK, so task ids here are plain numbers.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import { ArtifactRepo } from '../../src/store/artifacts.ts';

let clock: FakeClock;
let store: Store;
let repo: ArtifactRepo;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  repo = new ArtifactRepo(store);
});
afterEach(() => store.close());

const A = { task: 7, name: 'brief', path: '/s/tasks/7/artifacts/brief.json', kind: 'json', bytes: 12, sha256: 'a'.repeat(64) };

describe('ArtifactRepo', () => {
  it('put then get returns the row with every column', () => {
    clock.advance(3);
    const id = repo.put(A);
    assert.deepEqual(repo.get(7, 'brief'), { id, ...A, created_at: T0 + 3 });
  });

  it('get of an unknown (task, name) is undefined', () => {
    repo.put(A);
    assert.equal(repo.get(7, 'other'), undefined);
    assert.equal(repo.get(8, 'brief'), undefined);
  });

  it('a second put on the same (task, name) replaces the row in place', () => {
    const id = repo.put(A);
    clock.advance(10);
    const again = repo.put({ ...A, bytes: 40, sha256: 'b'.repeat(64) });
    assert.equal(again, id);
    const rows = store.db.prepare('SELECT * FROM artifacts WHERE task = 7').all();
    assert.equal(rows.length, 1);
    assert.deepEqual(repo.get(7, 'brief'), { id, ...A, bytes: 40, sha256: 'b'.repeat(64), created_at: T0 + 10 });
  });

  it('the same name on another task is another row; forTask lists one task by name', () => {
    repo.put({ ...A, name: 'spec' });
    repo.put({ ...A, name: 'cards[]', path: '/s/tasks/7/artifacts/cards.json' });
    repo.put({ ...A, task: 8 });
    const names = repo.forTask(7).map((r) => r.name);
    assert.deepEqual(names, ['cards[]', 'spec']);
    assert.equal(repo.forTask(7).find((r) => r.name === 'cards[]')!.path, '/s/tasks/7/artifacts/cards.json');
    assert.deepEqual(repo.forTask(8).map((r) => r.name), ['brief']);
    assert.deepEqual(repo.forTask(9), []);
  });
});
