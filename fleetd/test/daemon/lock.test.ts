// Item 1b: the daemon lock (STEP-1-PLAN §1 "Daemon lock with no dependency", DESIGN §11a).
//
// Seam: acquireDaemonLock(path) in src/daemon/lock.ts -> { ok: true } | { ok: false; held: true }.
// It opens the lock file with fs.openSync (libuv sets O_CLOEXEC) and locks that open file
// description with `/usr/bin/flock --exclusive --nonblock 3`; the fd stays open for the
// process's life, and the pid is written into the file after locking. There is no release:
// the kernel drops the lock when the holder exits. Each test uses its own lock path, and the
// test process itself acquires at most once (a second open+flock in one process would conflict).
//
// Other processes take the lock through fixtures/hold-lock.ts (exit 0 = got it, 75 = held).

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { acquireDaemonLock } from '../../src/daemon/lock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import {
  spawnTs, HOLD_LOCK, MAIN, waitExit, waitForJsonLine, killAll, trackPid, isAlive,
  daemonDirs, daemonArgs, EXIT_LOCK_HELD, rawFlockProbe, rawFlockHolder,
} from './fixtures/proc.ts';

afterEach(killAll);
after(killAll);

async function probe(lockPath: string) {
  const p = spawnTs(HOLD_LOCK, [lockPath]);
  const e = await waitExit(p);
  return { exit: e, out: p.stdout(), err: p.stderr() };
}

async function holder(lockPath: string, extra: string[] = []) {
  const p = spawnTs(HOLD_LOCK, [lockPath, '--hold', ...extra]);
  const line = await waitForJsonLine(p);
  assert.equal(line.ok, true, `holder did not get the lock: ${JSON.stringify(line)}\n${p.stderr()}`);
  return { proc: p, line };
}

describe('acquireDaemonLock', () => {
  it('the first acquire succeeds, creates the file and records the pid; another process then sees it held', { timeout: 10_000 }, async () => {
    const lockPath = path.join(tmpDir(), 'fleetd.lock');
    const r = acquireDaemonLock(lockPath);
    assert.deepEqual(r, { ok: true });
    assert.ok(fs.existsSync(lockPath));
    assert.equal(fs.readFileSync(lockPath, 'utf8').trim(), String(process.pid));
    // flock(1) has exited by now (spawnSync returned): the lock must outlive it.
    const p = await probe(lockPath);
    assert.equal(p.exit.code, EXIT_LOCK_HELD, `probe should see the lock held\n${p.out}\n${p.err}`);
    assert.match(p.out, /"held":true/);
    // A real flock(2) lock, not a pid file: plain flock(1) on the same file is refused.
    assert.equal(rawFlockProbe(lockPath), 1, 'flock(1) --nonblock got the lock: no flock(2) lock is held');
  });

  it('a lock held by plain flock(1) (no fleetd code) makes acquireDaemonLock report held', { timeout: 10_000 }, async () => {
    const lockPath = path.join(tmpDir(), 'fleetd.lock');
    fs.writeFileSync(lockPath, '');
    await rawFlockHolder(lockPath);
    const p = await probe(lockPath);
    assert.equal(p.exit.code, EXIT_LOCK_HELD, `acquireDaemonLock ignored a flock(2) lock\n${p.out}\n${p.err}`);
    assert.match(p.out, /"held":true/);
  });

  it('a holder fixture\'s lock is a flock(2) lock that plain flock(1) sees', { timeout: 10_000 }, async () => {
    const lockPath = path.join(tmpDir(), 'fleetd.lock');
    await holder(lockPath);
    assert.equal(rawFlockProbe(lockPath), 1);
  });

  it('the lock survives the flock(1) child exiting: a held lock stays held over time', { timeout: 10_000 }, async () => {
    const lockPath = path.join(tmpDir(), 'fleetd.lock');
    const h = await holder(lockPath);
    const first = await probe(lockPath);
    assert.equal(first.exit.code, EXIT_LOCK_HELD, first.err);
    await new Promise((r) => setTimeout(r, 300));
    const second = await probe(lockPath);
    assert.equal(second.exit.code, EXIT_LOCK_HELD, second.err);
    assert.equal(h.proc.child.exitCode, null, 'holder still running');
  });

  for (const by of ['the lock fixture', 'plain flock(1)'] as const) {
  it(`a second fleetd on the same state dir prints "already running" and exits 75 (lock held by ${by})`, { timeout: 10_000 }, async () => {
    const d = daemonDirs(tmpDir(), { createState: true });
    const lockPath = path.join(d.state, 'fleetd.lock');
    if (by === 'plain flock(1)') { fs.writeFileSync(lockPath, ''); await rawFlockHolder(lockPath); }
    else await holder(lockPath);
    const p = spawnTs(MAIN, daemonArgs(d));
    const e = await waitExit(p);
    assert.equal(e.code, EXIT_LOCK_HELD, `stdout:\n${p.stdout()}\nstderr:\n${p.stderr()}`);
    assert.ok(
      p.stderr().includes(`fleetd already running (lock ${lockPath})`),
      `stderr:\n${p.stderr()}`,
    );
    assert.equal(fs.existsSync(d.socket), false, 'a refused start must not create a socket');
    assert.equal(fs.existsSync(path.dirname(d.socket)), false, 'a refused start must not create the socket dir');
  });
  }

  it('after the holder is SIGKILLed, a new process acquires', { timeout: 10_000 }, async () => {
    const lockPath = path.join(tmpDir(), 'fleetd.lock');
    const h = await holder(lockPath);
    h.proc.child.kill('SIGKILL');
    const e = await waitExit(h.proc);
    assert.equal(e.signal, 'SIGKILL');
    const p = await probe(lockPath);
    assert.equal(p.exit.code, 0, `probe should acquire\n${p.out}\n${p.err}`);
  });

  it('a grandchild that outlives a killed holder does not keep the lock (O_CLOEXEC)', { timeout: 10_000 }, async () => {
    const lockPath = path.join(tmpDir(), 'fleetd.lock');
    const h = await holder(lockPath, ['--grandchild']);
    const gpid = h.line.grandchildPid;
    assert.equal(typeof gpid, 'number', `no grandchild pid: ${JSON.stringify(h.line)}`);
    trackPid(gpid as number);
    h.proc.child.kill('SIGKILL');
    await waitExit(h.proc);
    assert.ok(isAlive(gpid as number), 'the grandchild must still be running for this test to mean anything');
    const p = await probe(lockPath);
    assert.equal(p.exit.code, 0, `the grandchild kept the lock fd\n${p.out}\n${p.err}`);
    try { process.kill(gpid as number, 'SIGKILL'); } catch { /* gone */ }
  });
});
