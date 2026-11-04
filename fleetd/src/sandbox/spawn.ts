// The sandboxed spawn (4a; STEP-2-PLAN §2.8, §3 "4a"): bwrap with the secret payload on an inherited pipe.
// STUB (4a test-writer): not implemented yet.

import type { ChildProcess } from 'node:child_process';

/**
 * Spawns bwrap (`o.bwrap`, default /usr/bin/bwrap; tests point it at a fake) with `argv`, env `{}`, and stdio[fd]
 * a pipe, fd being the single `--args <fd>` in argv; writes the payload and ends that pipe before returning. A
 * payload write error kills the child and is emitted as its 'error'.
 */
export function spawnSandboxed(_argv: string[], _payload: Buffer, _o: { cwd: string; stdio: 'pipe'; bwrap?: string }): ChildProcess {
  throw new Error('spawnSandboxed: not implemented');
}
