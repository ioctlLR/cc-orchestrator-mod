// Test fixture: take fleetd's daemon lock on argv[2] and report one JSON line.
//   node --import tsx hold-lock.ts <lockPath> [--hold] [--grandchild]
// Without --hold it exits at once: 0 when it got the lock, 75 when the lock is held,
// 1 on an error. With --hold it stays alive holding the lock until killed. With
// --grandchild (after acquiring) it spawns a detached `sleep 30` with no stdio and
// reports its pid, so a test can check that the grandchild does not inherit the lock fd.

import { spawn } from 'node:child_process';
import { acquireDaemonLock } from '../../../src/daemon/lock.ts';

const [lockPath, ...flags] = process.argv.slice(2);
if (!lockPath) {
  console.error('usage: hold-lock.ts <lockPath> [--hold] [--grandchild]');
  process.exit(1);
}
const hold = flags.includes('--hold');
const grandchild = flags.includes('--grandchild');

let r: ReturnType<typeof acquireDaemonLock>;
try {
  r = acquireDaemonLock(lockPath);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e) }));
  process.exit(1);
}

if (!r.ok) {
  console.log(JSON.stringify({ ok: false, held: true, pid: process.pid }));
  process.exit(75);
}

let grandchildPid: number | undefined;
if (grandchild) {
  const c = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  c.unref();
  grandchildPid = c.pid;
}

console.log(JSON.stringify({ ok: true, pid: process.pid, grandchildPid }));

if (hold) {
  setInterval(() => {}, 1 << 30);
} else {
  process.exit(0);
}
