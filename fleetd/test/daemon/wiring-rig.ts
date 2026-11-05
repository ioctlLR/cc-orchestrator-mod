// Shared rig for sub-item 9b's wiring tests (test/daemon/wiring.test.ts, wiring-close.test.ts; the seam and the
// rules are pinned in wiring.test.ts's header). Not a test file.
//
// world(): in process, on temp dirs: the stack config (test/helpers/stack-config.ts) with project local/afward/scratch
// (EXIT_MERGE) and local/afward/nomerge (no merge.json), a RouterFake with Flash-Next resident, a fleetd-shaped
// bare clone of the scratch repo, then wireFleetd() with every component's start and stop wrapped to log
// `start:<name>`, `begin:<name>`, `end:<name>`. Nothing is started; a test calls w.d.start().
// fakeEsaLaunch(w): before the scheduler starts, the EsaBackend's launch and live are replaced, so a local task
// "launches" a StopHandle (no pi); every LaunchSpec is recorded. fakeClaudeLaunch(w): the same for 4k's ClaudeBackend.
// 4k: every world's --claude-bin is <root>/bin/claude, a symlink to a shim that prints `o.version` (default
// `2.1.318 (Claude Code)`, as the real 2.1.318 does) and records its arguments and environment (w.versionLog); its
// --mod-dir is the repo's mod/. `o.token` writes accounts/owner.token (FAKE_TOKEN, 0600; its mtime when given);
// `o.claudeSpawn` is WireDeps.claudeSpawn.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { SpawnFn } from '../../src/anthropic/backend.ts';
import type { AttemptHandle, LaunchSpec } from '../../src/backends/types.ts';
import type { Args } from '../../src/daemon/args.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { wireFleetd, type Fleetd, type FleetdParts } from '../../src/daemon/wire.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { Scheduler } from '../../src/scheduler/loop.ts';
import { Store } from '../../src/store/store.ts';
import { realClock, type Clock } from '../../src/util/clock.ts';
import type { haiku } from '../../src/anthropic/haiku.ts';
import { fleetClone, gitTry } from '../helpers/git-repo.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { EXIT_MERGE, FIX_MODEL, FLASH, IMPLEMENT_MODEL, SCRATCH_FILES, stackConfig } from '../helpers/stack-config.ts';
import { removeTree } from '../helpers/tmp.ts';
import { FAKE_TOKEN } from '../helpers/fake-claude.ts';

/** The repo's mod/ (--mod-dir's default, G442). */
export const MOD_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'mod');

export const KEY = 'local/afward/scratch';
export const NOMERGE = 'local/afward/nomerge';

delete process.env.ESA_ROUTER_API_KEY;   // as main.ts does: the key file, not the environment

export interface W {
  root: string; p: Paths; front: RouterFake; clone: string; d: Fleetd; log: string[];
  args: Args; versionLog: { args: string; env: string };
}

export interface WorldOpts {
  dev?: boolean; seed?: (store: Store, w: { p: Paths; clone: string }) => void;
  /** 4k: what the --claude-bin shim prints for --version (exit 0); null: --claude-bin names no file. */
  version?: string | null;
  /** 4k: write accounts/owner.token (FAKE_TOKEN, 0600), with this mtime (ms) when given. */
  token?: boolean | { mtimeMs: number };
  claudeSpawn?: SpawnFn;
  /** 3j: the daemon's clock (WireDeps.clock; default realClock). */
  clock?: Clock;
  /** 3j: WireDeps.haikuCall (tests only), in place of haiku() for every Haiku caller. */
  haikuCall?: typeof haiku;
}

/** <root>/bin/claude → <root>/bin/claude-shim: prints `out`, records "$@" and its environment. */
function versionShim(root: string, out: string | null): { bin: string; log: { args: string; env: string } } {
  const dir = path.join(root, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const log = { args: path.join(dir, 'version.args'), env: path.join(dir, 'version.env') };
  const bin = path.join(dir, 'claude');
  if (out === null) return { bin, log };
  const shim = path.join(dir, 'claude-shim');
  const q = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;
  fs.writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$@" > ${q(log.args)}\n/usr/bin/env > ${q(log.env)}\nprintf '%s\\n' ${q(out)}\n`);
  fs.chmodSync(shim, 0o755);
  fs.symlinkSync(shim, bin);
  return { bin, log };
}
const live: W[] = [];
const restores: (() => void)[] = [];

/** afterEach: prototypes restored, every world stopped and removed. */
export async function closeWorlds(): Promise<void> {
  for (const r of restores.splice(0)) r();
  for (const w of live.splice(0)) {
    await w.d.stop().catch(() => undefined);
    await w.front.stop();
    removeTree(w.root);
  }
}

/** Records `<label>` in `log` at each call of the prototype method, then runs it. Restored after each test. */
export function spy(log: string[], proto: object, method: string, label: string, before?: (self: any) => void): void {
  const o = proto as Record<string, (...a: unknown[]) => unknown>;
  const orig = o[method]!;
  o[method] = function (this: unknown, ...a: unknown[]) { log.push(label); before?.(this); return orig.apply(this, a); };
  restores.push(() => { o[method] = orig; });
}

/** Replaces the prototype method by one that records `<label>` and rejects. Restored after each test. */
export function stub(log: string[], proto: object, method: string, label: string): void {
  const o = proto as Record<string, (...a: unknown[]) => unknown>;
  const orig = o[method]!;
  o[method] = async function () { log.push(label); throw new Error(`${label} stubbed`); };
  restores.push(() => { o[method] = orig; });
}

export async function world(o: WorldOpts = {}): Promise<W> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fwire-')));
  const front = new RouterFake();
  const key = randomBytes(12).toString('hex');
  front.router.apiKey = key;
  front.router.models = [FLASH, IMPLEMENT_MODEL, FIX_MODEL].map((id) => ({ id, context_length: 131_072 }));
  front.router.resident = FLASH;
  await front.start();
  const args: Args = {
    stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock'),
    projects: path.join(root, 'state', 'projects'), dev: o.dev ?? true,
  };
  const shim = versionShim(root, o.version === undefined ? '2.1.318 (Claude Code)' : o.version);
  args.claudeBin = shim.bin;
  args.modDir = MOD_DIR;
  const p = paths(args);
  fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o750 });
  ensureGitconfig(p);
  const { clone, src } = fleetClone(path.join(p.projects, ...KEY.split('/')), path.join(root, 'src', 'scratch'), { files: SCRATCH_FILES });
  stackConfig(args.configDir, {
    routerUrl: front.url, key, pollMs: 300, flashOnly: true,
    projects: { [KEY]: { checkout: src, merge: { ...EXIT_MERGE } }, [NOMERGE]: { checkout: path.join(root, 'src', 'nomerge') } },
  });
  if (o.token) {
    const f = path.join(args.configDir, 'accounts', 'owner.token');
    fs.writeFileSync(f, `${FAKE_TOKEN}\n`, { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    if (typeof o.token === 'object') fs.utimesSync(f, o.token.mtimeMs / 1000, o.token.mtimeMs / 1000);
  }
  if (o.seed) {
    const store = Store.open(p.db, realClock);
    try { o.seed(store, { p, clone }); } finally { store.close(); }
  }
  const d = wireFleetd({
    args, paths: p, ...(o.claudeSpawn !== undefined ? { claudeSpawn: o.claudeSpawn } : {}),
    ...(o.clock !== undefined ? { clock: o.clock } : {}), ...(o.haikuCall !== undefined ? { haikuCall: o.haikuCall } : {}),
  } as Parameters<typeof wireFleetd>[0]);
  const log: string[] = [];
  for (const c of d.components) {
    const start = c.start;
    const stop = c.stop;
    c.start = async () => { log.push(`start:${c.name}`); await start(); };
    c.stop = async () => { log.push(`begin:${c.name}`); await stop(); log.push(`end:${c.name}`); };
  }
  const w: W = { root, p, front, clone, d, log, args, versionLog: shim.log };
  live.push(w);
  return w;
}

export function part<K extends keyof FleetdParts>(w: W, k: K): NonNullable<FleetdParts[K]> {
  const v = w.d.parts[k];
  assert.ok(v !== undefined && v !== null, `parts.${String(k)} is set once fleetd started`);
  return v as NonNullable<FleetdParts[K]>;
}

export async function until<T>(what: string, f: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const refs = (clone: string, ...pats: string[]): string[] =>
  gitTry(clone, ['for-each-ref', '--format=%(refname)', ...pats]).stdout.split('\n').filter((l) => l !== '');

/** A local job that records `handle.stop:<mode>` and `handle.cancel` in the world's log. */
export class StopHandle implements AttemptHandle {
  st: ReturnType<AttemptHandle['state']> = 'running';
  readonly attemptId: number;
  readonly log: string[];
  readonly jobId = 'j-wiring';
  constructor(attemptId: number, log: string[]) {
    this.attemptId = attemptId;
    this.log = log;
  }
  async hold(): Promise<void> {}
  async release(): Promise<void> {}
  async stop(o: { handoff: 'model' | 'file' }): Promise<{ handoff?: string }> {
    this.log.push(`handle.stop:${o.handoff}`);
    this.st = 'ended';
    return { handoff: 'the shutdown handoff' };
  }
  async reply(): Promise<void> {}
  async cancel(): Promise<void> { this.log.push('handle.cancel'); this.st = 'ended'; }
  state(): ReturnType<AttemptHandle['state']> { return this.st; }
}

export function fakeEsaLaunch(w: W): { launched: LaunchSpec[]; handles: StopHandle[] } {
  const launched: LaunchSpec[] = [];
  const handles: StopHandle[] = [];
  spy(w.log, Scheduler.prototype, 'start', 'scheduler.start', () => {
    const b = part(w, 'esaBackend');
    b.launch = async (spec: LaunchSpec) => { launched.push(spec); const h = new StopHandle(spec.attemptId, w.log); handles.push(h); return h; };
    b.live = () => handles.filter((h) => h.st !== 'ended');
  });
  return { launched, handles };
}

/** 4k: as fakeEsaLaunch, for the ClaudeBackend: an Anthropic task "launches" a StopHandle; every spec recorded. */
export function fakeClaudeLaunch(w: W): { launched: LaunchSpec[]; handles: StopHandle[] } {
  const launched: LaunchSpec[] = [];
  const handles: StopHandle[] = [];
  spy(w.log, Scheduler.prototype, 'start', 'scheduler.start(claude)', () => {
    const b = part(w, 'claude');
    b.launch = async (spec: LaunchSpec) => { launched.push(spec); const h = new StopHandle(spec.attemptId, w.log); handles.push(h); return h; };
    b.live = () => handles.filter((h) => h.st !== 'ended');
  });
  return { launched, handles };
}
