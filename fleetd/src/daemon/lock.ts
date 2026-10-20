// lock: fleetd's daemon lock with no native dependency (STEP-1-PLAN §1 "Daemon lock", DESIGN §11a).
// The lock file is opened with fs.openSync (libuv sets O_CLOEXEC, so no child inherits the fd),
// and `/usr/bin/flock --exclusive --nonblock 3` locks that open file description from a child:
// a flock(2) lock belongs to the description, so it outlives flock(1) and lasts until this
// process's fd closes, at exit. There is no release; the kernel drops the lock on exit.

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export type LockResult = { ok: true } | { ok: false; held: true };

const FLOCK = '/usr/bin/flock';

// Held for the process's life: closing it would release the lock.
let lockFd: number | undefined;

export function acquireDaemonLock(lockPath: string): LockResult {
  const fd = fs.openSync(lockPath, 'a', 0o640);
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync(FLOCK, ['--exclusive', '--nonblock', '3'], {
      stdio: ['ignore', 'ignore', 'pipe', fd],
      encoding: 'utf8',
    });
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
  if (r.status === 0) {
    lockFd = fd;
    // For humans only. O_APPEND: truncate first so the pid replaces a dead holder's.
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, `${process.pid}\n`);
    return { ok: true };
  }
  fs.closeSync(fd);
  if (r.status === 1) return { ok: false, held: true };
  const why = r.error ? r.error.message : `status ${String(r.status)} signal ${String(r.signal)}`;
  throw new Error(`flock on ${lockPath} failed: ${why}${r.stderr ? `: ${String(r.stderr).trim()}` : ''}`);
}

/** The held lock's fd, or undefined before a successful acquire. */
export function daemonLockFd(): number | undefined {
  return lockFd;
}
