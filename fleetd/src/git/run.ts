// run: fleetd's git runner (STEP-2-PLAN §2.3, §3 2a; G43 as amended by G98; DESIGN §4 "Commits and
// snapshots": never relying on the worktree's .git file).
//
// Before every command, git() lists the config git would read for this git dir (`git config
// --show-origin --list -z`, under the same built env and `-c` set, which runs nothing) and refuses the
// command when any entry comes from somewhere other than the command line, `<state>/gitconfig` or the
// repo's common `config`, or when the repo's config holds a key fleetd does not write. Nothing is
// cached: the check runs on every call. The `-c` set below stays as depth behind it.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface GitEnv { gitDir: string; workTree?: string; env: Record<string, string> }

/**
 * Depth behind the config check: no hooks, no fsmonitor, file and https transports only, no submodules.
 * The exec-capable transports are named as well as covered by `protocol.allow`: a repo's
 * `protocol.<name>.allow=always` beats `protocol.allow=never` alone, while a `-c` beats both (2a impl
 * review 3: a `protocol.git.allow` plus `core.gitProxy` planted between the listing and the command).
 */
export const DEPTH_CONFIG: readonly string[] = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'protocol.allow=never',
  'protocol.git.allow=never',
  'protocol.ssh.allow=never',
  'protocol.ext.allow=never',
  'protocol.file.allow=always',
  'protocol.https.allow=always',
  'diff.ignoreSubmodules=all',
  'status.submoduleSummary=false',
  'fetch.recurseSubmodules=false',
  'submodule.recurse=false',
  // A branch name `worktree add` or `checkout` cannot find locally is DWIMed from a remote-tracking
  // ref with tracking set up, which writes `branch.<n>.*` (outside G98's allowlist): never tracking.
  'branch.autoSetupMerge=false',
  // G272 (ruled): the trees pinned at result-tool calls have no ref, so an auto-gc could prune them.
  // fleetd runs gc itself (6d's cleanup); git never does on its own.
  'gc.auto=0',
];

const DEPTH_ARGS: readonly string[] = DEPTH_CONFIG.flatMap((kv) => ['-c', kv]);

/** core.<key> fleetd's clones and git itself write, any value. */
const CORE_KEYS = new Set(['filemode', 'bare', 'logallrefupdates', 'ignorecase', 'symlinks', 'precomposeunicode']);
/**
 * Value-pinned keys (owner's ruling 2026-10-20 18:15), compared as git lists the stored value.
 * `core.sharedrepository` is not among them: it is refused at any value (REMOTE-HELPER decision 4,
 * ruled 2026-10-23), since fleetd's clones are `git init --bare` with no `--shared` (DESIGN §2b).
 */
const PINNED: Readonly<Record<string, readonly string[]>> = {
  'receive.denynonfastforwards': ['true'],
  'core.repositoryformatversion': ['0', '1'],
  'extensions.objectformat': ['sha1', 'sha256'],
};

/** Whether a key (as git lists it: section and name lowercased) with this value may sit in a repo's config. */
export function repoKeyAllowed(key: string, value: string | undefined): boolean {
  if (Object.hasOwn(PINNED, key)) return value !== undefined && PINNED[key]!.includes(value);
  const core = /^core\.([^.]+)$/.exec(key);
  if (core) return CORE_KEYS.has(core[1]!);
  const remote = /^remote\..+\.(url|fetch|pushurl)$/.exec(key);
  if (!remote) return false;
  if (remote[1] === 'fetch') return true;
  return value !== undefined && (value.startsWith('https://github.com/') || path.isAbsolute(value));
}

interface Raw { stdout: string; stderr: string; code: number | null; signal: NodeJS.Signals | null; bytes: Buffer }

/** The default limit on one git command (the listing and the command each get it). */
export const GIT_TIMEOUT_MS = 120_000;

/** Every git spawnCollect started that has not ended yet. */
const live = new Set<ChildProcess>();

/**
 * Sends `signal` to the process group of every live git. Each git runs in its own process group, so a
 * terminal's Ctrl-C reaches only the process that spawned it; a CLI passes the signal on with this.
 */
export function signalLiveGit(signal: NodeJS.Signals): void {
  for (const child of live) {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  }
}

/**
 * Spawns git with `stdio` piped, collects its output, and rejects (after SIGKILL) when it outlives
 * `timeoutMs`. Shared with fleetd's `git init` (project-create.ts) and the owner's git on its own
 * checkout (checkout.ts, the CLI's push), which have no GitEnv.
 */
export function spawnCollect(
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; input?: string; timeoutMs: number; label: string; bytesOnly?: boolean },
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      // Its own process group, so a timeout kills git's children too (upload-pack, index-pack, helpers).
      detached: true,
    });
    live.add(child);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      // Reject now: a grandchild (a helper, ssh) may keep the pipes open after git is killed.
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      child.stdout!.destroy();
      child.stderr!.destroy();
      reject(new Error(`git ${opts.label} timed out after ${opts.timeoutMs} ms and was killed`));
    }, opts.timeoutMs);
    child.stdout!.on('data', (d: Buffer) => out.push(d));
    child.stderr!.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      live.delete(child);
      if (!timedOut) reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      live.delete(child);
      if (timedOut) return;
      // Output too large to concatenate or decode (a string tops out near 512 MiB) rejects, never throws here.
      try {
        const bytes = Buffer.concat(out);
        const stdout = opts.bytesOnly === true ? '' : bytes.toString('utf8');
        resolve({ stdout, stderr: Buffer.concat(err).toString('utf8'), code, signal, bytes });
      } catch (e) {
        reject(new Error(`git ${opts.label}: its output could not be collected: ${e instanceof Error ? e.message : String(e)}`));
      }
    });
    if (opts.input !== undefined && child.stdin) {
      // git may exit before reading all of it (EPIPE): the exit code is what counts.
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    }
  });
}

function spawnGit(e: GitEnv, args: readonly string[], input: string | undefined, timeoutMs: number, bytesOnly = false): Promise<Raw> {
  const env: Record<string, string> = { ...e.env, GIT_DIR: e.gitDir };
  if (e.workTree !== undefined) {
    env.GIT_WORK_TREE = e.workTree;
  } else {
    // No work tree given: none at all, rather than git taking the cwd as one.
    delete env.GIT_WORK_TREE;
    env.GIT_IMPLICIT_WORK_TREE = '0';
  }
  return spawnCollect([...DEPTH_ARGS, ...args], {
    cwd: e.workTree ?? e.gitDir, env, ...(input !== undefined ? { input } : {}), timeoutMs, label: args.join(' '), bytesOnly,
  });
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The repo's common git dir: `<gitDir>/commondir` resolved against the git dir, else the git dir. */
function commonDir(gitDir: string): string {
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (rel !== '') return path.resolve(gitDir, rel);
  } catch {
    // not a linked worktree's git dir
  }
  return gitDir;
}

/** Refusal reasons for the config git would read under `e`; [] when it may run. Rejects when git refuses the listing. */
async function configProblems(e: GitEnv, timeoutMs: number): Promise<string[]> {
  const r = await spawnGit(e, ['config', '--show-origin', '--list', '-z'], undefined, timeoutMs);
  if (r.code !== 0) {
    throw new Error(`git: refusing to run in ${e.gitDir}: its config cannot be listed (exit ${r.code ?? r.signal}): ${r.stderr.trim()}`);
  }
  const cwd = e.workTree ?? e.gitDir;
  const stateConfig = e.env.GIT_CONFIG_GLOBAL === undefined ? undefined : realOr(e.env.GIT_CONFIG_GLOBAL);
  const repoConfig = realOr(path.join(commonDir(e.gitDir), 'config'));
  const fields = r.stdout.split('\0');
  const problems: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const origin = fields[i]!;
    const entry = fields[i + 1]!;
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? undefined : entry.slice(nl + 1);
    if (origin === 'command line:') continue;
    const file = origin.startsWith('file:') ? realOr(path.resolve(cwd, origin.slice('file:'.length))) : undefined;
    if (file !== undefined && file === stateConfig) continue;
    if (file !== undefined && file === repoConfig) {
      if (!repoKeyAllowed(key, value)) problems.push(`${key} (from ${origin}) is not a key fleetd writes`);
      continue;
    }
    problems.push(`${key} comes from ${origin}, which fleetd does not read`);
  }
  return problems;
}

/**
 * Runs `git <args>` on the given git dir (and work tree) under the env `e`, after the config check.
 * A code in `okCodes` (default [0]) resolves; any other exit, a refused config or a failed listing
 * rejects with an Error whose message carries git's stderr or the refused entries. Each of the
 * listing and the command is killed after `timeoutMs` (default GIT_TIMEOUT_MS), and the call rejects.
 * `bytes` is stdout as git wrote it (`stdout` is its UTF-8 decoding, lossy for other bytes). With `bytesOnly`,
 * stdout is not decoded (`stdout` is ''), for output that may be large or binary.
 */
export async function git(
  e: GitEnv, args: string[], o: { input?: string; okCodes?: number[]; timeoutMs?: number; bytesOnly?: boolean } = {},
): Promise<{ stdout: string; code: number; bytes: Buffer }> {
  const timeoutMs = o.timeoutMs ?? GIT_TIMEOUT_MS;
  const problems = await configProblems(e, timeoutMs);
  if (problems.length > 0) throw new Error(`git: refusing to run in ${e.gitDir}: ${problems.join('; ')}`);
  const r = await spawnGit(e, args, o.input, timeoutMs, o.bytesOnly === true);
  const okCodes = o.okCodes ?? [0];
  if (r.code === null || !okCodes.includes(r.code)) {
    const how = r.code === null ? `was killed by ${r.signal}` : `exited ${r.code}`;
    throw new Error(`git ${args.join(' ')} ${how}: ${r.stderr.trim()}`);
  }
  return { stdout: r.stdout, code: r.code, bytes: r.bytes };
}

export interface GitStreamResult { code: number | null; signal: NodeJS.Signals | null; stderr: string; bytes: number; truncated: boolean; timedOut: boolean }

/** How much of a streamed git's stderr is kept (its tail). */
const STREAM_STDERR_BYTES = 16 * 1024;

/**
 * `git <args>` after the same config check as git(), its stdout written to `sink` as it comes, with backpressure,
 * for output that may be huge: git() collects everything. After `maxBytes` the output is cut there and git's
 * process group killed (`truncated`); past `timeoutMs` it is killed (`timedOut`). Resolves as soon as either
 * happens, not when a grandchild lets the pipe go. A refused config rejects; the sink is never ended here, and a
 * sink that errors or closes kills git.
 */
export async function gitStream(
  e: GitEnv, args: string[], sink: NodeJS.WritableStream, o: { maxBytes: number; timeoutMs?: number },
): Promise<GitStreamResult> {
  const timeoutMs = o.timeoutMs ?? GIT_TIMEOUT_MS;
  const problems = await configProblems(e, timeoutMs);
  if (problems.length > 0) throw new Error(`git: refusing to run in ${e.gitDir}: ${problems.join('; ')}`);
  const env: Record<string, string> = { ...e.env, GIT_DIR: e.gitDir };
  if (e.workTree !== undefined) {
    env.GIT_WORK_TREE = e.workTree;
  } else {
    delete env.GIT_WORK_TREE;
    env.GIT_IMPLICIT_WORK_TREE = '0';
  }
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...DEPTH_ARGS, ...args], { cwd: e.workTree ?? e.gitDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    live.add(child);
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let stderr = '';
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sink.removeListener('close', sinkGone);
      sink.removeListener('error', sinkGone);
      sink.removeListener('drain', drained);
      resolve({ code, signal, stderr, bytes, truncated, timedOut });
    };
    const sinkGone = (): void => {
      kill();
      finish(null, null);
    };
    const drained = (): void => { child.stdout.resume(); };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      finish(null, null);
    }, timeoutMs);
    sink.on('close', sinkGone);
    sink.on('error', sinkGone);
    sink.on('drain', drained);
    child.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString('utf8')).slice(-STREAM_STDERR_BYTES); });
    child.stdout.on('data', (d: Buffer) => {
      if (settled) return;
      const room = o.maxBytes - bytes;
      const part = d.length > room ? d.subarray(0, room) : d;
      bytes += part.length;
      const more = part.length === 0 || sink.write(part);
      if (d.length > room || bytes >= o.maxBytes) {
        // Exactly at the cap with nothing past it still counts: the rest is unknown, and git is stopped.
        truncated = true;
        kill();
        finish(null, null);
      } else if (!more) {
        child.stdout.pause();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      live.delete(child);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code, signal) => {
      live.delete(child);
      finish(code, signal);
    });
  });
}
