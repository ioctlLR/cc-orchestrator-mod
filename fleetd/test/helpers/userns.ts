// A second uid without root, for tests that need a peer that is not this process's uid
// (STEP-1-PLAN §0, §6 "Testing a refused peer"). The chain is
//   unshare --user --map-root-user --map-auto setpriv --reuid=1 --regid=1 --clear-groups /usr/bin/node -e <script>
// Inside the user namespace the client runs as inner uid/gid 1, which `--map-auto` maps to the
// first id of the caller's /etc/subuid range (100000 on the owner's host). `unshare`, `setpriv`
// and `node` all exec in place, so the spawned ChildProcess's pid is the node client's pid.
//
// The owner's home is 0750, so the client cannot read the repo: pass it an inline script, run it
// from `/`, and put any socket it uses in a world-searchable directory.

import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** The uid and gid the client runs as inside its user namespace. */
export const SECOND_UID_INNER = 1;

const NODE = '/usr/bin/node';

function chain(script: string): [string, string[]] {
  return [
    'unshare',
    [
      '--user', '--map-root-user', '--map-auto',
      'setpriv', `--reuid=${SECOND_UID_INNER}`, `--regid=${SECOND_UID_INNER}`, '--clear-groups',
      NODE, '-e', script,
    ],
  ];
}

function baseEnv(env?: Record<string, string>): Record<string, string> {
  return { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...env };
}

let probed: { reason: string | undefined } | undefined;

/**
 * Why a second uid is unavailable on this host, or `undefined` when it is available.
 * Pass the result straight to `test(name, { skip: secondUidSkipReason() })`.
 * Probes once (synchronously) and caches.
 */
export function secondUidSkipReason(): string | undefined {
  if (probed) return probed.reason;
  let reason: string | undefined;
  if (process.platform !== 'linux') {
    reason = `second uid needs Linux user namespaces (platform is ${process.platform})`;
  } else {
    const [cmd, args] = chain('process.stdout.write(String(process.getuid()) + " " + String(process.getgid()))');
    const r = spawnSync(cmd, args, { cwd: '/', env: baseEnv(), encoding: 'utf8', timeout: 10_000 });
    const want = `${SECOND_UID_INNER} ${SECOND_UID_INNER}`;
    if (r.error) {
      reason = `cannot map a second uid: ${r.error.message}`;
    } else if (r.status !== 0) {
      const err = (r.stderr || '').trim().split('\n')[0] || `exit ${r.status ?? r.signal}`;
      reason = `cannot map a second uid (unshare --map-auto / setpriv failed: ${err})`;
    } else if (r.stdout.trim() !== want) {
      reason = `cannot map a second uid: probe ran as "${r.stdout.trim()}", expected "${want}"`;
    }
  }
  probed = { reason };
  return reason;
}

/** True when `runAsSecondUid` works on this host (unshare --map-auto, setpriv, /etc/subuid). */
export function canMapSecondUid(): boolean {
  return secondUidSkipReason() === undefined;
}

/**
 * Spawn `/usr/bin/node -e <script>` as inner uid/gid 1 of a fresh user namespace (an outer uid
 * from the subuid range). Returns the ChildProcess at once (synchronously); the caller waits for
 * it (see `collect`). `child.pid` is the node client's pid. Runs with cwd `/`, no shell, stdin
 * ignored, stdout/stderr piped, and an env of PATH and LANG plus `env`.
 */
export function runAsSecondUid(script: string, env?: Record<string, string>): ChildProcess {
  const [cmd, args] = chain(script);
  return spawn(cmd, args, { cwd: '/', env: baseEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
}

function outerId(pid: number, file: 'uid_map' | 'gid_map', inner: number): number {
  const text = readFileSync(`/proc/${pid}/${file}`, 'utf8');
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/).map(Number);
    const [start, outer, count] = f;
    if (f.length !== 3 || start === undefined || outer === undefined || count === undefined) continue;
    if (inner >= start && inner < start + count) return outer + (inner - start);
  }
  throw new Error(`/proc/${pid}/${file} has no range for inner id ${inner}:\n${text}`);
}

/**
 * The uid, as seen from this process's namespace, of inner uid `innerUid` (default 1) of `pid`'s
 * user namespace, from `/proc/<pid>/uid_map`. Read it only once the process is known to be past
 * namespace setup (e.g. after it has connected): before `unshare` writes the map, the pid's
 * uid_map is the identity map of the parent namespace.
 */
export function outerUid(pid: number, innerUid: number = SECOND_UID_INNER): number {
  return outerId(pid, 'uid_map', innerUid);
}

/** As `outerUid`, for gids, from `/proc/<pid>/gid_map`. */
export function outerGid(pid: number, innerGid: number = SECOND_UID_INNER): number {
  return outerId(pid, 'gid_map', innerGid);
}

/** Wait for a child to close; resolves with its exit status and collected output. */
export function collect(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr?.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
