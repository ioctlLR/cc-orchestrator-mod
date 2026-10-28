// git-repo: real git repos for the git tests (STEP-2-PLAN §3 2a). Everything here runs git with the
// test's own isolated environment (no system or global config, a fixed identity), never fleetd's
// runner, so a test's setup and its "control" runs (a planted hook does fire under plain git) do not
// depend on the code under test.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/** The environment the helpers run git under: no system or global config, a fixed identity. */
export function testGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: '/nonexistent-git-test-home',
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@test.invalid',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'author@test.invalid',
  };
}

export interface GitRun { status: number | null; stdout: string; stderr: string }

/** Runs `git <args>` in `cwd` under the test env (plus `extra`); never throws. */
export function gitTry(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): GitRun {
  const r = spawnSync('git', args, { cwd, env: { ...testGitEnv(), ...extra }, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * gitTry without blocking the event loop: for controls against a server in the test's own process
 * (a spawnSync'd git would wait on a server that cannot answer). Never rejects; killed after 30 s.
 */
export function gitAsync(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<GitRun> {
  return new Promise((resolve) => {
    const c = spawn('git', args, { cwd, env: { ...testGitEnv(), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    const killer = setTimeout(() => c.kill('SIGKILL'), 30_000);
    c.on('close', (status) => {
      clearTimeout(killer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** Runs `git <args>` in `cwd` under the test env; throws with stderr on a non-zero exit; returns trimmed stdout. */
export function sh(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const r = gitTry(cwd, args, extra);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} (in ${cwd}) exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Writes `files` (relative path → content) into `dir`, then `git add -A` and a commit; returns the new HEAD. */
export function commit(dir: string, files: Record<string, string>, message = 'change'): string {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '--allow-empty', '-m', message]);
  return sh(dir, ['rev-parse', 'HEAD']);
}

/**
 * scaf: a non-bare repo at `dir` (created) on `branch` (default main) with one commit of `files`.
 * `origin`, when given, is set as remote.origin.url (nothing is fetched). `objectFormat` sha256 makes a
 * sha256 repo (`extensions.objectformat=sha256`, `core.repositoryformatversion=1`).
 */
export function scaf(dir: string, o: { branch?: string; files?: Record<string, string>; origin?: string; objectFormat?: 'sha1' | 'sha256' } = {}): { dir: string; gitDir: string; head: string } {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, ['init', '-q', '-b', o.branch ?? 'main', ...(o.objectFormat ? [`--object-format=${o.objectFormat}`] : [])]);
  const head = commit(dir, o.files ?? { 'README.md': 'hello\n' }, 'first');
  if (o.origin !== undefined) sh(dir, ['remote', 'add', 'origin', o.origin]);
  return { dir, gitDir: path.join(dir, '.git'), head };
}

/** A bare repo at `dir` (created). */
export function bareRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, ['init', '-q', '--bare', '-b', 'main']);
  return dir;
}

/**
 * A bare clone at `clone` shaped like fleetd's (project-create.ts: `init --bare --template=`, no hooks
 * dir, `receive.denyNonFastforwards=true`), holding `branch` (default main) pushed from a fresh
 * checkout at `srcDir` with `files`. Built with plain git, so G98's check accepts it (2b, 2c).
 */
export function fleetClone(clone: string, srcDir: string, o: { branch?: string; files?: Record<string, string> } = {}): { clone: string; src: string; head: string } {
  const branch = o.branch ?? 'main';
  fs.mkdirSync(clone, { recursive: true });
  sh(clone, ['init', '-q', '--bare', '--template=', `--initial-branch=${branch}`]);
  sh(clone, ['config', 'receive.denyNonFastforwards', 'true']);
  const s = scaf(srcDir, { branch, files: o.files ?? { 'README.md': 'hello\n', 'src/a.txt': 'a\n' } });
  sh(s.dir, ['push', '-q', clone, branch]);
  return { clone, src: s.dir, head: s.head };
}

/** A shell script at `file` that appends `tag` to `marker` and exits `code`; returns `file`. */
export function markerScript(file: string, marker: string, tag: string, code = 0): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(file, `#!/bin/sh\necho ${q(tag)} >> ${q(marker)}\nexit ${code}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/** A credential helper at `file` that appends `tag` to `marker` and answers `username=<tag>`, `password=<tag>-secret`. */
export function credScript(file: string, marker: string, tag: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(file, `#!/bin/sh\necho ${q(tag)} >> ${q(marker)}\necho ${q(`username=${tag}`)}\necho ${q(`password=${tag}-secret`)}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/** Plants hook `name` in `<hooksDir>` writing `name` to `marker`. */
export function plantHook(hooksDir: string, name: string, marker: string): string {
  return markerScript(path.join(hooksDir, name), marker, name);
}

/** The marker's lines ([] when it was never written). */
export function markerLines(marker: string): string[] {
  try {
    return fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// ---- git through fleetd (2a rework, DESIGN §2b "Git through fleetd"): the helper shim, fleetd's
// hooks, a raw `git_stream` client and a process scan. Nothing here imports src/: run.test.ts uses
// this file and must not fail on a module it does not test.

/** This repo's fleetd/ dir. */
export const FLEETD_DIR = path.resolve(import.meta.dirname, '..', '..');

/** The helper's sh shim (seams "Helper"): `fleetd/bin/git-remote-fleet`, mode 755. */
export function helperPath(): string {
  return path.join(FLEETD_DIR, 'bin', 'git-remote-fleet');
}

/** fleetd's hooks dir (seams "Files"): `fleetd/assets/git-hooks`, holding `pre-receive` (755). */
export function hooksDir(): string {
  return path.join(FLEETD_DIR, 'assets', 'git-hooks');
}

function assertExecutable(file: string, what: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error(`${what} is missing: ${file} does not exist (2a rework seams, "Files")`);
  }
  if (!st.isFile() || (st.mode & 0o111) !== 0o111) {
    throw new Error(`${what} at ${file} is not an executable file (mode ${(st.mode & 0o7777).toString(8)}, want 755)`);
  }
}

/** Fails clearly while the shim or fleetd's pre-receive is missing (call in a `before`). */
export function assertGitThroughFleetd(): void {
  assertExecutable(helperPath(), 'the git-remote-fleet shim');
  assertExecutable(path.join(hooksDir(), 'pre-receive'), "fleetd's pre-receive hook");
}

/**
 * Extra env (for gitTry/gitAsync) that puts the shim's dir and node's dir first on PATH and sets
 * FLEET_SOCKET when `socket` is given: what the owner's shell has once the CLI is installed.
 */
export function helperEnv(socket: string | undefined, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: [path.dirname(helperPath()), path.dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(':'),
    ...(socket !== undefined ? { FLEET_SOCKET: socket } : {}),
    ...extra,
  };
}

export interface StreamReply {
  status: number;
  /** The response head (status line and headers), latin1. */
  head: string;
  /** A refusal's parsed JSON body (undefined when it is not JSON or on a 101). */
  json?: any;
  /** On a 101: the upgraded socket (paused) and any git bytes that came with the head. */
  socket?: net.Socket;
  rest?: Buffer;
}

/**
 * A raw `POST /v1/git_stream` with `Connection: Upgrade` (seams "git_stream"), as the helper sends it.
 * `raw` replaces the JSON body; `upgrade: null` sends no upgrade headers; `path` another path.
 * Resolves on a 101 (the socket kept open) or when the server closes the connection (status 0 when
 * it closed without answering).
 */
export function openStream(sock: string, body: unknown, o: { path?: string; upgrade?: string | null; raw?: string; timeoutMs?: number } = {}): Promise<StreamReply> {
  const text = o.raw ?? JSON.stringify(body);
  const lines = [`POST ${o.path ?? '/v1/git_stream'} HTTP/1.1`, 'Host: fleetd', 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(text)}`];
  if (o.upgrade !== null) lines.push('Connection: Upgrade', `Upgrade: ${o.upgrade ?? 'fleet-git'}`);
  return new Promise((resolve, reject) => {
    const s = net.connect(sock);
    let buf = Buffer.alloc(0);
    let status = 0;
    let head = '';
    const timer = setTimeout(() => { s.destroy(); reject(new Error(`git_stream: no answer within ${o.timeoutMs ?? 10_000} ms`)); }, o.timeoutMs ?? 10_000);
    s.on('connect', () => s.write(`${lines.join('\r\n')}\r\n\r\n${text}`));
    s.on('error', () => undefined);
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      if (head !== '') return;
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      head = buf.subarray(0, end).toString('latin1');
      status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
      buf = buf.subarray(end + 4);
      if (status === 101) {
        clearTimeout(timer);
        s.off('data', onData);
        s.pause();
        resolve({ status, head, socket: s, rest: buf });
      }
    };
    s.on('data', onData);
    s.on('close', () => {
      clearTimeout(timer);
      if (status === 101) return;
      let json: any;
      try { json = JSON.parse(buf.toString('utf8')); } catch { json = undefined; }
      resolve({ status, head, json });
    });
  });
}

/** Reads from an upgraded socket until git's advertisement ends (a trailing flush-pkt `0000`). */
export function readAdvertisement(s: net.Socket, rest: Buffer = Buffer.alloc(0), ms = 10_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = rest;
    const done = (): boolean => buf.length >= 4 && buf.subarray(-4).toString('latin1') === '0000';
    if (done()) { resolve(buf); return; }
    const timer = setTimeout(() => { s.off('data', on); reject(new Error(`no complete advertisement within ${ms} ms: ${JSON.stringify(buf.toString('latin1').slice(0, 200))}`)); }, ms);
    const on = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      if (!done()) return;
      clearTimeout(timer);
      s.off('data', on);
      s.pause();
      resolve(buf);
    };
    s.on('data', on);
    s.resume();
  });
}

export interface Proc { pid: number; ppid: number; pgid: number; state: string; cmd: string }

/** Every live (non-zombie) process on the host, from /proc. */
export function procs(): Proc[] {
  const out: Proc[] = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z' || state === 'X') continue;
      const cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').join(' ');
      out.push({ pid: Number(d), ppid: Number(ppid), pgid: Number(pgid), state: state!, cmd });
    } catch {
      // gone
    }
  }
  return out;
}

/** The upload-pack/receive-pack processes serving `clone` (their command line names it). */
export function servingGit(clone: string): Proc[] {
  return procs().filter((p) => /(upload|receive)-pack/.test(p.cmd) && p.cmd.includes(clone));
}

/** Polls `pred` every 50 ms for up to `ms`; resolves whether it came true. */
export async function until(pred: () => boolean, ms: number): Promise<boolean> {
  const t0 = Date.now();
  for (;;) {
    if (pred()) return true;
    if (Date.now() - t0 >= ms) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}
