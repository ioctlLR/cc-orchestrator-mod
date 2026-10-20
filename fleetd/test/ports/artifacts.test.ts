// The artifact port on disk (STEP-2-PLAN.md §3 0e; §6 G47; DESIGN §8 Storage, §4 Templates "Nodes
// declare named artifacts"). It replaces step 1's in-memory map (StepOnePorts) and is FleetPorts'
// default `artifacts` sub-port (test/ports/fleet-ports.test.ts).
//
// Seam (src/ports/artifacts.ts, new, the implementer's):
//   export function artifactDir(p: Paths, task: TaskId): string;               // <p.tasks>/<task>/artifacts
//   export function artifactFile(p: Paths, task: TaskId, name: string): string; // <dir>/<base>.json; throws on a bad name or id
//   export class DiskArtifacts {
//     constructor(d: { store: Store; paths: Paths });
//     readArtifact(task: TaskRow, name: string): unknown;          // a query: synchronous, may run inside the engine's tx
//     ARTIFACT_MAX_BYTES = 16 MiB: a larger file reads as undefined; writeArtifact refuses a larger value
//     writeArtifact(task: TaskRow, name: string, value: unknown): void;  // an effect: synchronous
//   }
// The index rows go through src/store/artifacts.ts's ArtifactRepo (test/store/artifacts.test.ts);
// this file reads them with raw SQL so it depends only on the table.
//
// Rules from the plan: the file is <tasks>/<task>/artifacts/<name>.json, written atomically, with
// an `artifacts` row (bytes, sha256); readArtifact reads it back after a restart; names are
// [a-z0-9-]+(\[\])? and `cards[]` maps to cards.json; a path never leaves the task dir.
//
// Pinned rules (the plan is silent; the simplest that fits):
// - Both methods are synchronous (engine.ts calls readArtifact inside its decider view).
// - readArtifact's open never blocks (O_NONBLOCK): a FIFO a worker made reads as undefined.
// - The file holds JSON.stringify-able JSON (formatting is the implementer's). A value with no JSON
//   form (undefined, a function, a BigInt, a cycle) makes writeArtifact throw, and no file and no
//   row are written. null is a value and reads back as null.
// - The row: name as given ('cards[]'), path the file's absolute path (artifactFile), kind 'json',
//   bytes the file's size, sha256 the lowercase hex of the file's bytes, created_at the store
//   clock's now() at the write. One row per (task, name): a rewrite replaces the row (§2.4
//   "writeArtifact overwrites"; a re-issued effect leaves one row).
// - File first, then row: a write that fails before the rename leaves the old file and the old
//   row (or none) and no temp file. Missing directories are created.
// - Modes (DESIGN §2b: the owner reads fleet state through group `fleet`; only secrets stay 0600):
//   the artifact file is 0o640 and the artifacts directory 0o750, whatever the umask.
// - readArtifact reads the file only (no row needed: a worker's own writes into its rw-bound
//   artifact dir are indexed by whoever records its handoff, not here). It never throws: an
//   invalid name or task id, a missing file, a non-regular file, a symlink, or a file that is not
//   valid JSON all read as undefined (logged).
// - writeArtifact throws an Error naming the task and the name for an invalid name or a task id
//   that is not a positive safe integer (a template-validation bug; 0b records a thrown sync
//   effect as failed). Nothing is created for it.
// - Containment: <p.tasks> itself is trusted; every component below it (<task>, artifacts, the
//   file) must be a real directory or regular file, never a symlink. A symlinked <task> or
//   artifacts dir makes writeArtifact throw and readArtifact undefined; a symlink at <name>.json is
//   never written through (the target outside is unchanged) and reads as undefined.
// - `cards` and `cards[]` map to the same file. A template's `out` list never declares both for
//   one node, so this file does not test the pair on one task.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { removeTree } from '../helpers/tmp.ts';
import { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { ARTIFACT_MAX_BYTES, DiskArtifacts, artifactDir, artifactFile } from '../../src/ports/artifacts.ts';
import { execFileSync } from 'node:child_process';

const row = (id: number, root = 1): TaskRow => ({ id, root, node: 'a', state: 'done' }) as unknown as TaskRow;

function makePaths(base: string): Paths {
  return paths({ stateDir: path.join(base, 'state'), configDir: path.join(base, 'config'), socket: path.join(base, 'run', 'fleetd.sock') });
}

interface Row { id: number; task: number; name: string; path: string; kind: string; bytes: number; sha256: string; created_at: number }
function rows(store: Store, task?: number): Row[] {
  return (task === undefined
    ? store.db.prepare('SELECT * FROM artifacts ORDER BY id').all()
    : store.db.prepare('SELECT * FROM artifacts WHERE task = ? ORDER BY id').all(task)) as unknown as Row[];
}

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** Every non-directory entry under dir, relative, sorted. */
function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

let base: string;
let p: Paths;
let clock: FakeClock;
let store: Store;
let port: DiskArtifacts;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-artifacts-')); // tmpDir() in a hook would go when the hook ends
  p = makePaths(base);
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  port = new DiskArtifacts({ store, paths: p });
});
afterEach(() => {
  store.close();
  removeTree(base);
});

describe('artifactDir and artifactFile', () => {
  it('lay out <tasks>/<task>/artifacts/<name>.json; cards[] is cards.json', () => {
    assert.equal(artifactDir(p, 12), path.join(p.tasks, '12', 'artifacts'));
    assert.equal(artifactFile(p, 12, 'brief'), path.join(p.tasks, '12', 'artifacts', 'brief.json'));
    assert.equal(artifactFile(p, 12, 'cards[]'), path.join(p.tasks, '12', 'artifacts', 'cards.json'));
    assert.equal(artifactFile(p, 12, 'qa-runs[]'), path.join(p.tasks, '12', 'artifacts', 'qa-runs.json'));
    assert.equal(artifactFile(p, 12, 'step-2'), path.join(p.tasks, '12', 'artifacts', 'step-2.json'));
  });

  it('artifactFile throws on a bad name or task id; artifactDir on a bad task id', () => {
    for (const name of BAD_NAMES) assert.throws(() => artifactFile(p, 12, name), Error, JSON.stringify(name));
    for (const id of BAD_IDS) assert.throws(() => artifactFile(p, id, 'brief'), Error, String(id));
    for (const id of BAD_IDS) assert.throws(() => artifactDir(p, id), Error, String(id));
  });
});

const BAD_NAMES = ['', '.', '..', '../x', 'a/b', '/abs', 'A', 'Brief', 'a b', 'a.b', 'a.json', 'cards[', 'cards]',
  'cards[][]', '[]', 'a[]b', 'a\0b', 'a\nb', 'é', 'a_b'];
const BAD_IDS = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '3' as unknown as number, '../x' as unknown as number];

describe('DiskArtifacts: write and read', () => {
  it('writes <tasks>/<task>/artifacts/<name>.json (dirs created) and reads it back synchronously', () => {
    const value = { text: 'a brief', n: [1, 2, 3], nested: { ok: true } };
    assert.equal(port.writeArtifact(row(5), 'brief', value), undefined);
    const file = path.join(p.tasks, '5', 'artifacts', 'brief.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), value);
    const back = port.readArtifact(row(5), 'brief');
    assert.ok(!(back instanceof Promise), 'readArtifact is synchronous');
    assert.deepEqual(back, value);
  });

  it('indexes the write: one row with bytes, sha256, kind json, the absolute path and the clock', () => {
    clock.advance(42);
    port.writeArtifact(row(5), 'brief', { text: 'x' });
    const file = artifactFile(p, 5, 'brief');
    const bytes = fs.readFileSync(file);
    const rs = rows(store);
    assert.equal(rs.length, 1);
    const r = rs[0]!;
    assert.equal(r.task, 5);
    assert.equal(r.name, 'brief');
    assert.equal(r.path, file);
    assert.ok(path.isAbsolute(r.path));
    assert.equal(r.kind, 'json');
    assert.equal(r.bytes, bytes.length);
    assert.equal(r.bytes, fs.statSync(file).size);
    assert.equal(r.sha256, sha(bytes));
    assert.match(r.sha256, /^[0-9a-f]{64}$/);
    assert.equal(r.created_at, T0 + 42);
  });

  it('the file is mode 0640, its directory 0750, and no temp file is left beside it', () => {
    port.writeArtifact(row(5), 'brief', { text: 'x' });
    assert.equal(fs.statSync(artifactFile(p, 5, 'brief')).mode & 0o777, 0o640);
    assert.equal(fs.statSync(artifactDir(p, 5)).mode & 0o777, 0o750);
    assert.deepEqual(fs.readdirSync(artifactDir(p, 5)), ['brief.json']);
  });

  it('cards[] is written to cards.json, read back by its own name, and indexed as cards[]', () => {
    const items = [{ input: 'card one' }, { input: 'card two', deps: [0] }];
    port.writeArtifact(row(9), 'cards[]', items);
    assert.deepEqual(fs.readdirSync(artifactDir(p, 9)), ['cards.json']);
    assert.deepEqual(port.readArtifact(row(9), 'cards[]'), items);
    const rs = rows(store, 9);
    assert.equal(rs.length, 1);
    assert.equal(rs[0]!.name, 'cards[]');
    assert.equal(rs[0]!.path, path.join(artifactDir(p, 9), 'cards.json'));
  });

  it('a missing artifact reads as undefined: no task dir, another name, another task', () => {
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
    port.writeArtifact(row(5), 'brief', { text: 'x' });
    assert.equal(port.readArtifact(row(5), 'spec'), undefined);
    assert.equal(port.readArtifact(row(6), 'brief'), undefined);
  });

  it('null, numbers, strings, arrays and false round-trip', () => {
    const values: [string, unknown][] = [['n', null], ['num', 0], ['s', ''], ['arr', []], ['f', false], ['u', 'ünï ✓']];
    for (const [name, v] of values) port.writeArtifact(row(5), name, v);
    for (const [name, v] of values) assert.deepEqual(port.readArtifact(row(5), name), v, name);
    assert.equal(rows(store, 5).length, values.length);
  });

  it('a rewrite overwrites the file and replaces the row (one row per task and name)', () => {
    port.writeArtifact(row(5), 'brief', { v: 1 });
    clock.advance(5);
    port.writeArtifact(row(5), 'brief', { v: 2, longer: 'yes, longer than before' });
    assert.deepEqual(port.readArtifact(row(5), 'brief'), { v: 2, longer: 'yes, longer than before' });
    const rs = rows(store, 5);
    assert.equal(rs.length, 1);
    const bytes = fs.readFileSync(artifactFile(p, 5, 'brief'));
    assert.equal(rs[0]!.bytes, bytes.length);
    assert.equal(rs[0]!.sha256, sha(bytes));
    assert.equal(rs[0]!.created_at, T0 + 5);
    assert.deepEqual(fs.readdirSync(artifactDir(p, 5)), ['brief.json']);
  });

  it('a re-issued identical write leaves the same file bytes and one row', () => {
    port.writeArtifact(row(5), 'brief', { v: 1 });
    const first = rows(store, 5)[0]!;
    port.writeArtifact(row(5), 'brief', { v: 1 });
    const rs = rows(store, 5);
    assert.equal(rs.length, 1);
    assert.equal(rs[0]!.sha256, first.sha256);
    assert.equal(rs[0]!.bytes, first.bytes);
  });

  it('reads a file that has no row (a worker wrote it into its artifact dir)', () => {
    fs.mkdirSync(artifactDir(p, 5), { recursive: true });
    fs.writeFileSync(artifactFile(p, 5, 'tests'), JSON.stringify({ suite: ['a'] }));
    assert.deepEqual(port.readArtifact(row(5), 'tests'), { suite: ['a'] });
    assert.equal(rows(store).length, 0, 'reading indexes nothing');
  });

  it('a value with no JSON form throws, writing no file and no row', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const bad: [string, unknown][] = [['undef', undefined], ['fn', () => 1], ['big', 10n], ['cycle', cycle]];
    for (const [name, v] of bad) assert.throws(() => port.writeArtifact(row(5), name, v), Error, name);
    assert.deepEqual(files(base), []);
    assert.equal(rows(store).length, 0);
  });
});

describe('DiskArtifacts: restart', () => {
  it('a new store and port on the same state dir read the artifact and keep its row', () => {
    const dbFile = path.join(base, 'fleetd.sqlite');
    const s1 = Store.open(dbFile, clock);
    try {
      new DiskArtifacts({ store: s1, paths: p }).writeArtifact(row(5), 'spec', { title: 'kept' });
    } finally {
      s1.close();
    }
    const s2 = Store.open(dbFile, clock);
    try {
      const again = new DiskArtifacts({ store: s2, paths: makePaths(base) });
      assert.deepEqual(again.readArtifact(row(5), 'spec'), { title: 'kept' });
      const rs = rows(s2, 5);
      assert.equal(rs.length, 1);
      assert.equal(rs[0]!.name, 'spec');
      assert.equal(rs[0]!.sha256, sha(fs.readFileSync(artifactFile(p, 5, 'spec'))));
    } finally {
      s2.close();
    }
  });
});

describe('DiskArtifacts: atomic writes', () => {
  it('a write that fails leaves the old file, the old row and no temp file', (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root ignores directory permissions');
      return;
    }
    port.writeArtifact(row(5), 'brief', { v: 1 });
    const before = rows(store, 5)[0]!;
    const dir = artifactDir(p, 5);
    fs.chmodSync(dir, 0o500);
    try {
      clock.advance(9);
      assert.throws(() => port.writeArtifact(row(5), 'brief', { v: 2 }));
    } finally {
      fs.chmodSync(dir, 0o750);
    }
    assert.deepEqual(port.readArtifact(row(5), 'brief'), { v: 1 });
    assert.deepEqual(fs.readdirSync(dir), ['brief.json']);
    assert.deepEqual(rows(store, 5), [before]);
  });

  it('a first write that fails leaves no row', (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root ignores directory permissions');
      return;
    }
    const dir = artifactDir(p, 5);
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o500);
    try {
      assert.throws(() => port.writeArtifact(row(5), 'brief', { v: 1 }));
    } finally {
      fs.chmodSync(dir, 0o750);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(rows(store).length, 0);
  });
});

describe('DiskArtifacts: names and containment', () => {
  it('a bad name is refused by write (an Error naming task and name) and reads as undefined', () => {
    for (const name of BAD_NAMES) {
      assert.throws(() => port.writeArtifact(row(5), name, { v: 1 }), (e: unknown) => {
        assert.ok(e instanceof Error, JSON.stringify(name));
        assert.ok(e.message.includes('5'), `the message names the task: ${e.message}`);
        if (name !== '') assert.ok(e.message.includes(name) || e.message.includes(JSON.stringify(name)), `the message names the name: ${e.message}`);
        return true;
      });
      assert.equal(port.readArtifact(row(5), name), undefined, JSON.stringify(name));
    }
    assert.deepEqual(files(base), [], 'nothing was written anywhere');
    assert.ok(!fs.existsSync(p.tasks), 'no directory was created before validation');
    assert.equal(rows(store).length, 0);
  });

  it('a task id that is not a positive safe integer is refused by write and reads as undefined', () => {
    for (const id of BAD_IDS) {
      assert.throws(() => port.writeArtifact(row(id), 'brief', { v: 1 }), Error, String(id));
      assert.equal(port.readArtifact(row(id), 'brief'), undefined, String(id));
    }
    assert.deepEqual(files(base), []);
    assert.ok(!fs.existsSync(p.tasks), 'no directory was created before validation (\'../x\' must not make <state>/x/artifacts)');
    assert.ok(!fs.existsSync(path.join(base, 'state', 'x')));
    assert.equal(rows(store).length, 0);
  });

  it('a symlinked task dir is not followed', () => {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(outside, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'artifacts', 'brief.json'), JSON.stringify({ planted: true }));
    fs.mkdirSync(p.tasks, { recursive: true });
    fs.symlinkSync(outside, path.join(p.tasks, '5'));
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
    assert.throws(() => port.writeArtifact(row(5), 'spec', { v: 1 }));
    assert.deepEqual(files(outside), ['artifacts/brief.json']);
    assert.equal(rows(store).length, 0);
  });

  it('a symlinked artifacts dir is not followed', () => {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'brief.json'), JSON.stringify({ planted: true }));
    fs.mkdirSync(path.join(p.tasks, '5'), { recursive: true });
    fs.symlinkSync(outside, artifactDir(p, 5));
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
    assert.throws(() => port.writeArtifact(row(5), 'spec', { v: 1 }));
    assert.deepEqual(files(outside), ['brief.json']);
    assert.equal(rows(store).length, 0);
  });

  it('a symlink at <name>.json is never written through and reads as undefined', () => {
    const target = path.join(base, 'outside.json');
    fs.writeFileSync(target, JSON.stringify({ planted: true }));
    fs.mkdirSync(artifactDir(p, 5), { recursive: true });
    fs.symlinkSync(target, artifactFile(p, 5, 'brief'));
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
    try {
      port.writeArtifact(row(5), 'brief', { v: 2 });
    } catch {
      // refusing is allowed; writing through the link is not
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { planted: true });
    const rs = rows(store, 5);
    if (rs.length > 0) {
      // the write replaced the link with a regular file in the artifacts dir
      const file = artifactFile(p, 5, 'brief');
      assert.ok(fs.lstatSync(file).isFile());
      assert.deepEqual(port.readArtifact(row(5), 'brief'), { v: 2 });
      assert.equal(rs[0]!.sha256, sha(fs.readFileSync(file)));
    }
  });

  it('a non-regular file reads as undefined', () => {
    fs.mkdirSync(artifactFile(p, 5, 'brief'), { recursive: true }); // a directory named brief.json
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
  });

  it('a FIFO at <name>.json reads as undefined promptly (the open does not block)', (t) => {
    fs.mkdirSync(artifactDir(p, 5), { recursive: true });
    try {
      execFileSync('mkfifo', [artifactFile(p, 5, 'brief')]);
    } catch {
      t.skip('mkfifo unavailable');
      return;
    }
    const started = Date.now();
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
    assert.ok(Date.now() - started < 1000, 'the read returned without waiting for a writer');
  });

  it('a file over ARTIFACT_MAX_BYTES reads as undefined; one at the limit is read', () => {
    assert.equal(ARTIFACT_MAX_BYTES, 16 * 1024 * 1024);
    fs.mkdirSync(artifactDir(p, 5), { recursive: true });
    const big = artifactFile(p, 5, 'big');
    const fd = fs.openSync(big, 'w');
    try {
      fs.ftruncateSync(fd, ARTIFACT_MAX_BYTES + 1); // sparse: no 16 MiB written
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(port.readArtifact(row(5), 'big'), undefined);
    const edge = artifactFile(p, 5, 'edge');
    const text = JSON.stringify('x'.repeat(ARTIFACT_MAX_BYTES - 2));
    assert.equal(Buffer.byteLength(text), ARTIFACT_MAX_BYTES);
    fs.writeFileSync(edge, text);
    assert.equal((port.readArtifact(row(5), 'edge') as string).length, ARTIFACT_MAX_BYTES - 2);
  });

  it('a file that is not valid JSON reads as undefined', () => {
    fs.mkdirSync(artifactDir(p, 5), { recursive: true });
    fs.writeFileSync(artifactFile(p, 5, 'brief'), '{"half": ');
    assert.equal(port.readArtifact(row(5), 'brief'), undefined);
  });
});
