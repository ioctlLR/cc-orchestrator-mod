// src/util/atomic-write.ts:
//
//   export function atomicWrite(path: string, data: string | Uint8Array, mode: number): void;
//
// Writes data to a temp file in path's own directory, sets exactly `mode` on the temp file
// (whatever the umask) before the rename, fsyncs, then renames it over path with
// fs.renameSync. On any failure it removes its temp file and rethrows; an existing file at
// path is left as it was. Synchronous.
//
// The tests spy on fs.renameSync (patched on the node:fs module object and pushed to the
// ESM named exports with module.syncBuiltinESMExports(), so `import { renameSync }` and
// `import fs` both see it). At the rename the spy checks that the source sits in the
// target's directory, already has `mode`, and already holds all of the data.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { atomicWrite } from '../../src/util/atomic-write.ts';
import { tmpDir } from '../helpers/tmp.ts';

const modeOf = (p: string): number => statSync(p).mode & 0o7777;
const entries = (dir: string): string[] => readdirSync(dir).sort();
const bytesOf = (d: string | Uint8Array): Buffer => (typeof d === 'string' ? Buffer.from(d, 'utf8') : Buffer.from(d));

function withUmask<T>(mask: number, fn: () => T): T {
  const prev = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(prev);
  }
}

interface RenameCall { from: string; to: string; mode: number; bytes: Buffer }

/**
 * Run atomicWrite(path, data, mode) with fs.renameSync spied. Every rename onto path is
 * recorded and checked; `fail` makes the spy throw instead of renaming (after the checks).
 * Returns the recorded calls and the error atomicWrite threw, if any.
 */
function writeSpied(
  path: string, data: string | Uint8Array, mode: number,
  opts: { umask?: number; fail?: Error } = {},
): { calls: RenameCall[]; error: unknown } {
  const calls: RenameCall[] = [];
  const real = fs.renameSync;
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
    const f = resolve(String(from));
    const t = resolve(String(to));
    if (t === resolve(path)) {
      calls.push({ from: f, to: t, mode: modeOf(f), bytes: readFileSync(f) });
      if (opts.fail) throw opts.fail;
    }
    real(from, to);
  };
  syncBuiltinESMExports();
  let error: unknown;
  try {
    if (opts.umask === undefined) atomicWrite(path, data, mode);
    else withUmask(opts.umask, () => atomicWrite(path, data, mode));
  } catch (e) {
    error = e;
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  return { calls, error };
}

function assertOneGoodRename(calls: RenameCall[], path: string, data: string | Uint8Array, mode: number): RenameCall {
  assert.equal(calls.length, 1, 'exactly one rename onto the target');
  const c = calls[0]!;
  assert.equal(dirname(c.from), dirname(resolve(path)), 'the temp file is in the target\'s directory');
  assert.notEqual(c.from, c.to);
  assert.equal(c.mode, mode, `the temp file already has mode ${mode.toString(8)} at the rename`);
  assert.deepEqual(c.bytes, bytesOf(data), 'the temp file already holds all of the data at the rename');
  return c;
}

describe('atomicWrite', () => {
  it('writes a string through a same-directory temp file and leaves only the target', () => {
    const dir = tmpDir();
    const p = join(dir, 'state.json');
    const { calls, error } = writeSpied(p, '{"a":1}\n', 0o600);
    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, '{"a":1}\n', 0o600);
    assert.equal(readFileSync(p, 'utf8'), '{"a":1}\n');
    assert.deepEqual(entries(dir), ['state.json']);
  });

  it('writes bytes unchanged', () => {
    const dir = tmpDir();
    const p = join(dir, 'blob');
    const bytes = new Uint8Array([0, 1, 2, 254, 255, 10, 0]);
    const { calls, error } = writeSpied(p, bytes, 0o600);
    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, bytes, 0o600);
    assert.deepEqual(new Uint8Array(readFileSync(p)), bytes);
    assert.deepEqual(entries(dir), ['blob']);
  });

  it('has mode 0600 before and after the rename under umask 0', () => {
    const dir = tmpDir();
    const p = join(dir, 'router.key');
    const { calls, error } = writeSpied(p, 'k', 0o600, { umask: 0o000 });
    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, 'k', 0o600);
    assert.equal(modeOf(p), 0o600);
  });

  it('has mode 0600 before and after the rename under umask 077', () => {
    const dir = tmpDir();
    const p = join(dir, 'router.key');
    const { calls, error } = writeSpied(p, 'k', 0o600, { umask: 0o077 });
    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, 'k', 0o600);
    assert.equal(modeOf(p), 0o600);
  });

  it('sets the given mode exactly even when the umask would strip it (0644 under 077)', () => {
    const dir = tmpDir();
    const p = join(dir, 'shared');
    const { calls, error } = writeSpied(p, 'x', 0o644, { umask: 0o077 });
    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, 'x', 0o644);
    assert.equal(modeOf(p), 0o644);
  });

  it('replaces an existing file by rename, not in place', () => {
    const dir = tmpDir();
    const p = join(dir, 'state.json');
    const oldLink = join(dir, 'old-link');
    writeFileSync(p, 'old');
    linkSync(p, oldLink);
    const oldIno = statSync(p).ino;

    const { calls, error } = writeSpied(p, 'new', 0o600);

    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, 'new', 0o600);
    assert.equal(readFileSync(p, 'utf8'), 'new');
    assert.equal(readFileSync(oldLink, 'utf8'), 'old', 'the old inode still holds the old bytes');
    assert.notEqual(statSync(p).ino, oldIno, 'the target is a new inode');
    assert.deepEqual(entries(dir), ['old-link', 'state.json']);
  });

  it('gives a replaced file the new mode, not the old one', () => {
    const dir = tmpDir();
    const p = join(dir, 'router.key');
    writeFileSync(p, 'old');
    chmodSync(p, 0o644);
    const { calls, error } = writeSpied(p, 'new', 0o600);
    assert.equal(error, undefined);
    assertOneGoodRename(calls, p, 'new', 0o600);
    assert.equal(modeOf(p), 0o600);
    assert.equal(readFileSync(p, 'utf8'), 'new');
  });

  it('removes its temp file and keeps the old content when the rename fails', () => {
    const dir = tmpDir();
    const p = join(dir, 'state.json');
    writeFileSync(p, 'old');
    const eio = Object.assign(new Error('EIO: simulated rename failure'), { code: 'EIO' });

    const { calls, error } = writeSpied(p, 'new', 0o600, { fail: eio });

    assert.equal(error, eio, 'the rename error is rethrown');
    const c = assertOneGoodRename(calls, p, 'new', 0o600);
    assert.ok(!existsSync(c.from), 'the temp file is gone');
    assert.equal(readFileSync(p, 'utf8'), 'old');
    assert.deepEqual(entries(dir), ['state.json']);
  });

  it('removes its temp file when the target is a directory (a real rename failure)', () => {
    const dir = tmpDir();
    const p = join(dir, 'target');
    mkdirSync(p);
    writeFileSync(join(p, 'inside'), 'keep');

    const { calls, error } = writeSpied(p, 'data', 0o600);

    assert.ok(error instanceof Error, 'atomicWrite throws');
    const c = assertOneGoodRename(calls, p, 'data', 0o600);
    assert.ok(!existsSync(c.from), 'the temp file is gone');
    assert.deepEqual(entries(dir), ['target'], 'only the pre-existing directory remains');
    assert.ok(statSync(p).isDirectory());
    assert.equal(readFileSync(join(p, 'inside'), 'utf8'), 'keep');
  });

  it('throws and leaves the directory unchanged when the directory is read-only', (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root ignores directory permissions');
      return;
    }
    const dir = tmpDir();
    const sub = join(dir, 'ro');
    mkdirSync(sub);
    writeFileSync(join(sub, 'state.json'), 'old');
    chmodSync(sub, 0o500);

    assert.throws(() => atomicWrite(join(sub, 'state.json'), 'new', 0o600), { code: 'EACCES' });

    chmodSync(sub, 0o700);
    assert.deepEqual(entries(sub), ['state.json']);
    assert.equal(readFileSync(join(sub, 'state.json'), 'utf8'), 'old');
  });

  it('closes the temp fd once, removes the temp file and rethrows when closeSync fails', () => {
    const dir = tmpDir();
    const p = join(dir, 'state.json');
    const boom = Object.assign(new Error('EIO: simulated close failure'), { code: 'EIO' });
    const closed: number[] = [];
    const real = fs.closeSync;
    fs.closeSync = (fd: number): void => {
      closed.push(fd);
      if (closed.length === 1) {
        real(fd);
        throw boom;
      }
      real(fd);
    };
    syncBuiltinESMExports();
    let error: unknown;
    try {
      atomicWrite(p, 'x', 0o600);
    } catch (e) {
      error = e;
    } finally {
      fs.closeSync = real;
      syncBuiltinESMExports();
    }
    assert.equal(error, boom);
    assert.equal(closed.length, 1, 'the failed fd is not closed a second time');
    assert.deepEqual(entries(dir), []);
  });

  it('fsyncs the directory after the rename', () => {
    const dir = tmpDir();
    const p = join(dir, 'router.key');
    const events: string[] = [];
    const realRename = fs.renameSync;
    const realFsync = fs.fsyncSync;
    fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
      realRename(from, to);
      events.push('rename');
    };
    fs.fsyncSync = (fd: number): void => {
      events.push(fs.fstatSync(fd).isDirectory() ? 'fsync-dir' : 'fsync-file');
      realFsync(fd);
    };
    syncBuiltinESMExports();
    try {
      atomicWrite(p, 'k', 0o600);
    } finally {
      fs.renameSync = realRename;
      fs.fsyncSync = realFsync;
      syncBuiltinESMExports();
    }
    assert.deepEqual(events, ['fsync-file', 'rename', 'fsync-dir']);
    assert.equal(readFileSync(p, 'utf8'), 'k');
  });

  it('throws when the parent directory does not exist', () => {
    const dir = tmpDir();
    assert.throws(() => atomicWrite(join(dir, 'missing', 'f'), 'x', 0o600), { code: 'ENOENT' });
    assert.deepEqual(entries(dir), []);
  });
});
