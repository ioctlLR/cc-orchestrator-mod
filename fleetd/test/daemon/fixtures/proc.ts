// Test-only process helpers for test/daemon/*.test.ts: spawn fleetd's main or a
// lock fixture under tsx, wait for its socket or a JSON line, and kill every child.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FLEETD_DIR = fileURLToPath(new URL('../../../', import.meta.url));
export const MAIN = path.join(FLEETD_DIR, 'src', 'main.ts');
export const FIXTURES = fileURLToPath(new URL('./', import.meta.url));
export const HOLD_LOCK = path.join(FIXTURES, 'hold-lock.ts');

export const EXIT_LOCK_HELD = 75;
export const EXIT_USAGE = 2;

export interface Exit { code: number | null; signal: NodeJS.Signals | null }

export interface Proc {
  child: ChildProcess;
  pid: number;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<Exit>;
}

const live = new Set<Proc>();
const extraPids = new Set<number>();
const groups = new Set<number>();

export interface SpawnOpts {
  env?: NodeJS.ProcessEnv;
  /** Octal umask string for the child, e.g. '022' or '077'. Default '022'. */
  umask?: string;
}

function baseEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.ESA_ROUTER_API_KEY;
  return env;
}

/** Spawn `node --import tsx <script> ...args` with a fixed umask (sh exec keeps the pid). */
export function spawnTs(script: string, args: string[], opts: SpawnOpts = {}): Proc {
  const umask = opts.umask ?? '022';
  const env = { ...baseEnv(), ...(opts.env ?? {}) };
  const child = spawn(
    '/bin/sh',
    ['-c', `umask ${umask}; exec "$@"`, 'sh', process.execPath, '--import', 'tsx', script, ...args],
    { cwd: FLEETD_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  let err = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => { out += d; });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => { err += d; });
  const exited = new Promise<Exit>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  const proc: Proc = { child, pid: child.pid!, stdout: () => out, stderr: () => err, exited };
  live.add(proc);
  void exited.then(() => live.delete(proc));
  return proc;
}

export interface DaemonDirs { state: string; config: string; socket: string }

/** Lay out the three dirs the daemon tests pass, under one tmp root. */
export function daemonDirs(root: string, opts: { createState?: boolean } = {}): DaemonDirs {
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  fs.mkdirSync(config, { recursive: true });
  if (opts.createState) fs.mkdirSync(state, { recursive: true });
  const socket = path.join(root, 'run', 'fleetd.sock');
  return { state, config, socket };
}

export function daemonArgs(d: DaemonDirs, extra: string[] = []): string[] {
  return ['--state-dir', d.state, '--config-dir', d.config, '--socket', d.socket, ...extra];
}

export function startDaemon(d: DaemonDirs, opts: SpawnOpts & { extra?: string[] } = {}): Proc {
  return spawnTs(MAIN, daemonArgs(d, opts.extra), opts);
}

/** True when a client connects to the Unix socket at `p`. */
export function canConnect(p: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection(p);
    const done = (v: boolean) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(false), timeoutMs);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function jsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try { out.push(JSON.parse(s) as Record<string, unknown>); } catch { /* partial or not JSON */ }
  }
  return out;
}

/** True once the daemon has logged its "listening" line: a JSON line on stderr with msg "listening". */
export function hasListeningLine(proc: Proc): boolean {
  return jsonLines(proc.stderr()).some((l) => l.msg === 'listening');
}

/**
 * Poll (bounded) until `check` returns a value; reject if the process exits first (after one
 * last check on its final output) or time runs out.
 */
export async function pollUntil<T>(proc: Proc, what: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  let exited: Exit | undefined;
  void proc.exited.then((e) => { exited = e; });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wasExited = exited;
    const v = await check();
    if (v !== undefined) return v;
    if (wasExited) {
      throw new Error(`process exited (${JSON.stringify(wasExited)}) before ${what}\nstdout:\n${proc.stdout()}\nstderr:\n${proc.stderr()}`);
    }
    await sleep(25);
  }
  throw new Error(`no ${what} after ${timeoutMs} ms\nstdout:\n${proc.stdout()}\nstderr:\n${proc.stderr()}`);
}

/**
 * Ready = the daemon logged "listening" (the last startup step, after the socket chmod and,
 * by then, its signal handlers) and the socket accepts a connection.
 */
export async function waitForSocket(proc: Proc, p: string, timeoutMs = 8000): Promise<void> {
  await pollUntil(proc, `a "listening" log line and a connectable ${p}`, async () =>
    (hasListeningLine(proc) && await canConnect(p, 500)) ? true : undefined, timeoutMs);
}

/** Wait for the process to exit, bounded. */
export async function waitExit(proc: Proc, timeoutMs = 8000): Promise<Exit> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`process ${proc.pid} still running after ${timeoutMs} ms\nstdout:\n${proc.stdout()}\nstderr:\n${proc.stderr()}`)), timeoutMs);
  });
  try {
    return await Promise.race([proc.exited, timeout]);
  } finally {
    clearTimeout(t);
  }
}

/** Wait for the first stdout line that parses as JSON (the process's exit is awaited, not slept on). */
export function waitForJsonLine(proc: Proc, timeoutMs = 8000): Promise<Record<string, unknown>> {
  return pollUntil(proc, 'a JSON line on stdout', () => jsonLines(proc.stdout())[0], timeoutMs);
}

/** Remember a pid that is not one of our direct children (a grandchild), so killAll reaps it. */
export function trackPid(pid: number): void { extraPids.add(pid); }

/** Remember a process group (a detached child's pid) so killAll SIGKILLs the whole group. */
export function trackGroup(pgid: number): void { groups.add(pgid); }

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** SIGKILL every child still running and every tracked grandchild; await the children. */
export async function killAll(): Promise<void> {
  const waits: Promise<unknown>[] = [];
  for (const p of live) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      try { p.child.kill('SIGKILL'); } catch { /* gone */ }
    }
    waits.push(waitExit(p, 5000).catch(() => undefined));
  }
  for (const pid of extraPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  extraPids.clear();
  for (const g of groups) {
    try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ }
  }
  groups.clear();
  await Promise.all(waits);
}

/**
 * Leave a stale Unix socket file at `p`: a plain node child listens there and is
 * SIGKILLed, so the file stays with nobody behind it.
 */
export async function makeStaleSocket(p: string): Promise<void> {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o750 });
  fs.chmodSync(path.dirname(p), 0o750);
  const child = spawn(process.execPath, [
    '-e',
    "require('node:net').createServer().listen(process.argv[1], () => console.log('up'))",
    p,
  ], { stdio: ['ignore', 'pipe', 'inherit'], env: baseEnv() });
  const gone = new Promise((r) => child.once('close', r));
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stale-socket listener did not start')), 5000);
      child.stdout!.on('data', (d: Buffer) => {
        if (d.toString().includes('up')) { clearTimeout(t); resolve(); }
      });
      child.once('exit', () => { clearTimeout(t); reject(new Error('stale-socket listener exited early')); });
    });
  } finally {
    child.kill('SIGKILL');
    await gone;
  }
}

export function mode(p: string): number {
  return fs.statSync(p).mode & 0o777;
}

/** Exit status of `/usr/bin/flock --nonblock <lockPath> true`: 0 = free, 1 = held by someone. */
export function rawFlockProbe(lockPath: string): number | null {
  return spawnSync('/usr/bin/flock', ['--nonblock', lockPath, 'true'], { stdio: 'ignore' }).status;
}

/**
 * Hold `lockPath` with plain flock(1) (`/usr/bin/flock <lockPath> sleep 30`), no fleetd code
 * involved, in its own process group so killAll removes both flock and its sleep. Resolves once
 * a raw probe sees the lock held.
 */
export async function rawFlockHolder(lockPath: string, timeoutMs = 5000): Promise<ChildProcess> {
  const child = spawn('/usr/bin/flock', [lockPath, 'sleep', '30'], { detached: true, stdio: 'ignore' });
  trackGroup(child.pid!);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (rawFlockProbe(lockPath) === 1) return child;
    await sleep(25);
  }
  throw new Error(`raw flock holder on ${lockPath} never took the lock`);
}
