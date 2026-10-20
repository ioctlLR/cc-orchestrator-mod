// Store.open and Store.tx (STEP-1-PLAN.md §2.3, §3 3b first bullet).
//
// Pinned (the plan is silent):
// - tx returns fn's value; a throw rolls back and is rethrown unchanged.
// - A nested tx is a no-op wrapper (no savepoint): its writes belong to the outer transaction,
//   so they commit or roll back with it.
// - Store.open with no clock uses realClock; `store.clock` is the clock in use.
// Rows here are written with raw SQL through `store.db` (meta table) so these tests depend on
// no repo.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';

import { Store } from '../../src/store/store.ts';
import { SCHEMA_VERSION } from '../../src/store/migrate.ts';
import { realClock } from '../../src/util/clock.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';

function put(store: Store, key: string): void {
  store.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, 'v');
}

function keys(store: Store): string[] {
  return (store.db.prepare('SELECT key FROM meta ORDER BY key').all() as { key: string }[]).map((r) => r.key);
}

describe('Store.open', () => {
  it('opens a migrated in-memory store', () => {
    const store = memoryStore();
    try {
      const row = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
      assert.equal(row.user_version, SCHEMA_VERSION);
      const fk = store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      assert.equal(fk.foreign_keys, 1);
    } finally {
      store.close();
    }
  });

  it('opens a file store in WAL mode, and reopening it keeps its rows', () => {
    const file = path.join(tmpDir(), 'fleetd.sqlite');
    const a = Store.open(file);
    put(a, 'kept');
    const mode = a.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(mode.journal_mode, 'wal');
    a.close();

    const b = Store.open(file);
    try {
      assert.deepEqual(keys(b), ['kept']);
    } finally {
      b.close();
    }
  });

  it('uses the real clock when none is given, and the given clock otherwise', () => {
    const plain = memoryStore();
    const fake = new FakeClock(T0);
    const faked = memoryStore(fake);
    try {
      assert.equal(plain.clock, realClock);
      assert.equal(faked.clock, fake);
    } finally {
      plain.close();
      faked.close();
    }
  });
});

describe('Store.tx', () => {
  it('commits on return and returns the value', () => {
    const store = memoryStore();
    try {
      const v = store.tx(() => { put(store, 'a'); return 42; });
      assert.equal(v, 42);
      assert.deepEqual(keys(store), ['a']);
    } finally {
      store.close();
    }
  });

  it('rolls back on throw and rethrows the same error', () => {
    const store = memoryStore();
    try {
      const boom = new Error('boom');
      assert.throws(() => store.tx(() => { put(store, 'a'); throw boom; }), (e) => e === boom);
      assert.deepEqual(keys(store), []);
      // The store is usable afterwards (no transaction left open).
      store.tx(() => put(store, 'b'));
      assert.deepEqual(keys(store), ['b']);
    } finally {
      store.close();
    }
  });

  it('a failed COMMIT (deferred FK) rolls back, rethrows, and the next tx works', () => {
    const store = memoryStore();
    try {
      store.db.exec(`CREATE TABLE p (id INTEGER PRIMARY KEY);
        CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);`);
      assert.throws(() => store.tx(() => {
        put(store, 'a');
        store.db.exec('INSERT INTO c (id, p) VALUES (1, 99)');
      }), /FOREIGN KEY constraint failed/);
      assert.deepEqual(keys(store), []);
      assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM c').get() as { n: number }).n, 0);
      store.tx(() => put(store, 'b'));
      assert.deepEqual(keys(store), ['b']);
    } finally {
      store.close();
    }
  });

  it('a nested tx joins the outer one: both commit together', () => {
    const store = memoryStore();
    try {
      store.tx(() => {
        put(store, 'outer');
        const inner = store.tx(() => { put(store, 'inner'); return 'x'; });
        assert.equal(inner, 'x');
      });
      assert.deepEqual(keys(store), ['inner', 'outer']);
    } finally {
      store.close();
    }
  });

  it('a nested tx joins the outer one: an outer throw after the inner returned rolls back both', () => {
    const store = memoryStore();
    try {
      assert.throws(() => store.tx(() => {
        put(store, 'outer');
        store.tx(() => put(store, 'inner'));
        throw new Error('late');
      }), /late/);
      assert.deepEqual(keys(store), []);
    } finally {
      store.close();
    }
  });

  it('a nested tx is not a savepoint: its writes stay when the outer fn catches its throw', () => {
    const store = memoryStore();
    try {
      store.tx(() => {
        put(store, 'outer');
        try {
          store.tx(() => { put(store, 'inner'); throw new Error('inner'); });
        } catch { /* swallowed by the outer fn */ }
      });
      assert.deepEqual(keys(store), ['inner', 'outer']);
    } finally {
      store.close();
    }
  });
});
