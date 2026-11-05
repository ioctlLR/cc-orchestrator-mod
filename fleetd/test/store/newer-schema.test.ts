// Item 7b: the store refuses a database newer than this fleetd (STEP-7-PLAN §3 7b, §2.1; §0 "The store only
// migrates up"; G538: an older release refuses a newer store instead of running on it; G539: the unit's
// RestartPreventExitStatus=2 75 78, so 78 does not restart in a loop).
//
// The change, in full (two files, nothing else):
//
// 1. src/store/migrate.ts adds and exports
//      export class NewerSchemaError extends Error {
//        readonly found: number;       // the database's PRAGMA user_version
//        readonly supported: number;   // SCHEMA_VERSION
//        constructor(found: number, supported: number)   // name 'NewerSchemaError'
//      }
//    migrate(db) reads user_version FIRST, before its two `db.exec` pragmas (foreign_keys, journal_mode = WAL),
//    and when it is > SCHEMA_VERSION throws new NewerSchemaError(found, SCHEMA_VERSION). Nothing is written:
//    the file stays byte-identical (for a rollback-journal or cleanly closed WAL store; a WAL left by a killed
//    fleetd is folded in when the connection closes, changing bytes but not content) and its journal mode is
//    not switched to WAL. Equal and lower versions behave
//    exactly as today. Store.open already closes the db and rethrows whatever migrate throws.
//
// 2. src/main.ts: the store component's start (Store.open(p.db), src/daemon/wire.ts) rejects `fleetd.start()`
//    with that same error (Lifecycle rejects with the failing start's error). In main's `catch` around
//    `await starting`, when `error instanceof NewerSchemaError`, write to stderr the line
//      fleetd: the store at <p.db> is schema <found>; this fleetd supports <supported>: deploy a newer release
//    and return 78 (EX_CONFIG; add `const EXIT_NEWER_STORE = 78;` beside EXIT_LOCK_HELD). Every other startup
//    error still logs "startup failed" and returns 1.
//
// The main test spawns src/main.ts under tmp dirs with an empty config dir, as test/daemon/lifecycle.test.ts
// does; the store file is <state>/fleetd.sqlite (src/daemon/paths.ts).

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

import * as migrateModule from '../../src/store/migrate.ts';
import { migrate, SCHEMA_VERSION } from '../../src/store/migrate.ts';
import { Store } from '../../src/store/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { startDaemon, waitExit, killAll, daemonDirs } from '../daemon/fixtures/proc.ts';

// Read through the namespace so each test fails on its own rule while the export is missing.
type NewerSchemaErrorCtor = new (found: number, supported: number) => Error & { found: number; supported: number };
const NewerSchemaError = (migrateModule as Record<string, unknown>)['NewerSchemaError'] as NewerSchemaErrorCtor | undefined;

const EXIT_NEWER_STORE = 78;

afterEach(killAll);
after(killAll);

/** A file database at `user_version`, in rollback-journal mode, holding one row. */
function makeDb(file: string, userVersion: number): void {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE marker (x TEXT); INSERT INTO marker VALUES (\'from a newer fleetd\');');
  db.exec(`PRAGMA user_version = ${userVersion};`);
  db.close();
}

function journalMode(file: string): string {
  const db = new DatabaseSync(file);
  try {
    return String((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode);
  } finally {
    db.close();
  }
}

function assertNewer(err: unknown): boolean {
  assert.ok(NewerSchemaError, 'src/store/migrate.ts exports NewerSchemaError');
  assert.ok(err instanceof NewerSchemaError, `a NewerSchemaError, got ${String(err)}`);
  assert.ok(err instanceof Error);
  assert.equal(err.found, SCHEMA_VERSION + 1);
  assert.equal(err.supported, SCHEMA_VERSION);
  return true;
}

describe('migrate: a database newer than SCHEMA_VERSION (7b)', () => {
  it('control: migrate switches a rollback-journal file database to WAL (what the guard must prevent)', () => {
    const file = path.join(tmpDir(), 'older.sqlite');
    makeDb(file, 0);
    assert.equal(journalMode(file), 'delete');
    const db = new DatabaseSync(file);
    migrate(db);
    db.close();
    assert.equal(journalMode(file), 'wal');
  });

  it('throws NewerSchemaError { found, supported } and leaves the file byte-identical, still not WAL', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'newer.sqlite');
    makeDb(file, SCHEMA_VERSION + 1);
    const before = fs.readFileSync(file);

    const db = new DatabaseSync(file);
    try {
      assert.throws(() => migrate(db), assertNewer);
    } finally {
      db.close();
    }

    assert.ok(fs.readFileSync(file).equals(before), 'the file is byte-identical');
    assert.equal(journalMode(file), 'delete', 'no WAL switch');
    assert.equal(fs.existsSync(`${file}-wal`), false, 'no -wal file');
  });

  it('Store.open passes the same error through', () => {
    const file = path.join(tmpDir(), 'newer.sqlite');
    makeDb(file, SCHEMA_VERSION + 1);
    assert.throws(() => Store.open(file), assertNewer);
  });

  it('a database at SCHEMA_VERSION opens as now (no throw)', () => {
    const file = path.join(tmpDir(), 'current.sqlite');
    Store.open(file).db.close();
    const db = new DatabaseSync(file);
    try {
      assert.doesNotThrow(() => migrate(db));
      assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});

describe('fleetd main: a newer store (7b)', () => {
  it('exits 78 with the deploy-a-newer-release line and leaves the store byte-identical', { timeout: 20_000 }, async () => {
    const d = daemonDirs(tmpDir(), { createState: true });
    const db = path.join(d.state, 'fleetd.sqlite');
    makeDb(db, SCHEMA_VERSION + 1);
    const before = fs.readFileSync(db);

    const p = startDaemon(d);
    const e = await waitExit(p, 15_000);

    assert.equal(e.code, EXIT_NEWER_STORE, `exit code\nstderr:\n${p.stderr()}`);
    assert.ok(
      p.stderr().includes(
        `the store at ${db} is schema ${SCHEMA_VERSION + 1}; this fleetd supports ${SCHEMA_VERSION}: deploy a newer release`,
      ),
      `stderr names the store, both versions and the remedy\nstderr:\n${p.stderr()}`,
    );
    assert.ok(fs.readFileSync(db).equals(before), 'the store is byte-identical');
    assert.equal(fs.existsSync(d.socket), false, 'never listened');
  });

  it('control: any other startup error still exits 1, so systemd restarts it (G539 RestartPreventExitStatus)', { timeout: 20_000 }, async () => {
    const d = daemonDirs(tmpDir(), { createState: true });
    fs.writeFileSync(path.join(d.state, 'fleetd.sqlite'), 'not a database, and long enough to have a header'.repeat(10));
    const p = startDaemon(d);
    const e = await waitExit(p, 15_000);
    assert.equal(e.code, 1, `exit code\nstderr:\n${p.stderr()}`);
    assert.ok(!p.stderr().includes('deploy a newer release'), p.stderr());
  });
});
