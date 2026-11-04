// The sandboxed spawn (4a; STEP-2-PLAN §2.8, §3 "4a"): bwrap with the secret payload on an inherited pipe.
//
// bwrap runs with env {} (its own /proc/<pid>/environ then holds nothing) and reads the payload (netLineSecret's
// `--setenv\0K\0V\0` list) to EOF from the fd its single `--args <fd>` names; bwrap closes that fd before it execs
// the command, so the command never inherits it (SPIKE §14 item 4). No error from here ever carries the payload.

import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import type { Writable } from 'node:stream';

/** The highest fd accepted for `--args`: Node opens a stdio slot for every fd below it. */
const MAX_FD = 255;

/** The fd of the single `--args <fd>` in argv; throws (naming no value) unless there is exactly one, an integer >= 3. */
function argsFd(argv: string[]): number {
  const at = argv.flatMap((v, i) => (v === '--args' ? [i] : []));
  if (at.length !== 1) throw new Error(`spawnSandboxed: argv must hold exactly one --args <fd>, found ${at.length}`);
  const v = argv[at[0]! + 1];
  if (v === undefined) throw new Error('spawnSandboxed: --args has no fd after it');
  if (!/^\d+$/.test(v) || Number(v) < 3 || Number(v) > MAX_FD) {
    throw new Error(`spawnSandboxed: --args needs an integer fd in 3..${MAX_FD}`);
  }
  return Number(v);
}

/**
 * Spawns bwrap (`o.bwrap`, default /usr/bin/bwrap; tests point it at a fake) with `argv`, env `{}`, and stdio[fd]
 * a pipe, fd being the single `--args <fd>` in argv; writes the payload and ends that pipe before returning. A
 * payload write error kills the child and is emitted as its 'error' (once, naming no secret). A spawn that fails
 * is left to Node's own single 'error' on the child.
 */
export function spawnSandboxed(argv: string[], payload: Buffer, o: { cwd: string; stdio: 'pipe'; bwrap?: string }): ChildProcess {
  const fd = argsFd(argv);
  const stdio: StdioOptions = ['pipe', 'pipe', 'pipe'];
  for (let i = 3; i < fd; i++) stdio.push('ignore');
  stdio.push('pipe');
  const child = spawn(o.bwrap ?? '/usr/bin/bwrap', argv, { cwd: o.cwd, env: {}, stdio });
  const pipe = child.stdio[fd] as Writable | null;
  if (!pipe) return child;
  if (child.pid === undefined) {
    // The spawn failed: Node emits that 'error' on the child itself; nothing reads the pipe.
    pipe.on('error', () => {});
    pipe.destroy();
    return child;
  }
  let failed = false;
  let written = false;
  // Once the payload is flushed, close fleetd's end: bwrap still reads what was sent, and a later read-side reset
  // on this duplex pipe (bwrap gone before reading) cannot be reported as a failed write after the child's exit.
  pipe.on('finish', () => {
    written = true;
    pipe.destroy();
  });
  pipe.on('error', (e: NodeJS.ErrnoException) => {
    if (failed || written) return;
    failed = true;
    child.kill('SIGKILL');
    // Only the code: the original message is Node's, but nothing of the payload may ever ride along.
    child.emit('error', new Error(`spawnSandboxed: writing the secret payload to fd ${fd} failed (${e.code ?? 'error'}); bwrap killed`));
  });
  pipe.end(payload);
  return child;
}
