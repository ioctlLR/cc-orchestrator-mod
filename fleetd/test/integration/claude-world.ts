// The world ClaudeBackend runs in for 4l's integration and live tests (STEP-2-PLAN §3 Item 4 → 4l). Not a test file.
// Used by test/integration/claude-backend.int.test.ts (the fake `claude` inside bwrap) and
// test/live/anthropic.live.test.ts (the real engine).
//
// What is real: the store, the TemplateEngine and the basic config tree (test/templates/harness-4d.ts `setup`), the
// PolicyGate (wrapped by claude-rig.ts's HoldGate, which records every check and can hold one), the EgressProxy (3a)
// on <state>/proxy, and ClaudeBackend with NO `spawn` override, so 4a's spawnSandboxed runs /usr/bin/bwrap on
// launch.ts's line. The meter is the caller's (SpyMeter, or 4g's AnthropicMeter for the live run).
// What the caller chooses: the claude binary and mod dir, how the token reaches <config>/accounts/owner.token
// (written, or `fleet token set` from stdin), the worktree (a hand-made layout, or a real git checkout), and the
// proxy's resolve and dial (a fake upstream, or the real network for api.anthropic.com:443 only).
// The clock is the harness's FakeClock with claude-rig.ts's pump (advance(0) every 2 ms): 0 ms timers fire at once
// and longer ones only when a test advances it. The fake ends on stdin EOF, so no longer timer matters to the int
// test; the live file adds a 1 s-per-second ticker while a real process ends (anthropic.live.test.ts `ticker`), so
// G435's and G444's timers and HAIKU_TIMEOUT_MS still fire if the engine lingers. The proxy's header timer fires
// only then, which a live run can afford.
// Every log line (the backend's `log` dep) and process.stderr is captured for the token sweep.

import { after } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { WorkerEvent } from '../../src/backends/types.ts';
import type { AgentType } from '../../src/config/types.ts';
import { ClaudeBackend, type AnthropicDown, type ClaudeMeter } from '../../src/anthropic/backend.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { AccountName, TaskId } from '../../src/domain.ts';
import { EgressProxy, type Refusal } from '../../src/egress/proxy.ts';
import { redact, secretForms } from '../../src/anthropic/redact.ts';
import type { LaunchSpec } from '../../src/backends/types.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { LogLevel } from '../../src/util/log.ts';
import { HoldGate, SpyMeter } from '../anthropic/claude-rig.ts';
import { BASIC_CONFIG } from '../helpers/config-tree.ts';
import { removeTree } from '../helpers/tmp.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { treeHashStub } from '../helpers/tree-hash.ts';
import { cardAt, latest, setup, type H } from '../templates/harness-4d.ts';

export interface LogLine { level: LogLevel; msg: string; fields?: Record<string, unknown> }

export interface ClaudeWorldOpts {
  /** The temp root's prefix (short: the egress socket path must stay under 107 bytes). */
  prefix: string;
  /** Puts the account's token at <configDir>/accounts/owner.token (a test writes it, or runs `fleet token set`). */
  installToken: (configDir: string) => void | Promise<void>;
  /** The claude binary and mod dir; called with the root once it exists (a fake lays its files there). */
  line: (root: string) => { claudeBin: string; modDir: string };
  /** Default: a hand-made worktree (src/a.ts) and a linked-worktree git dir whose commondir is ../.. (no real git). */
  worktree?: (root: string) => { worktree: string; gitDir: string };
  resolve?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => net.Socket;
  meter?: (h: H) => ClaudeMeter;
  /** Edits the temp config dir before anything reads it (a live run's test prompt). */
  config?: (configDir: string) => void;
}

export interface ClaudeWorld {
  h: H; root: string; p: Paths; claudeBin: string; modDir: string;
  dirs: { worktree: string; gitDir: string; artifacts: string; exchange: string };
  egress: EgressProxy; gate: HoldGate; meter: ClaudeMeter; backend: ClaudeBackend;
  worker: WorkerEvent[]; handled: EngineEvent[]; downs: { account: AccountName; why: AnthropicDown }[];
  logs: LogLine[]; stderr: string[]; refusals: Refusal[];
}

export async function claudeWorld(o: ClaudeWorldOpts): Promise<ClaudeWorld> {
  const h = setup();
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', o.prefix)));
  after(() => removeTree(root));
  const artifacts = path.join(root, 'state', 'tasks', 'artifacts');
  const exchange = path.join(root, 'state', 'tasks', 'exchange');
  for (const d of [artifacts, exchange]) fs.mkdirSync(d, { recursive: true });
  const wt = (o.worktree ?? ((r: string) => {
    const worktree = path.join(r, 'wt');
    const gitDir = path.join(r, 'clone', 'worktrees', 'wt');
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(worktree, 'src', 'a.ts'), 'one\ntwo\nthree\n');
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    return { worktree, gitDir };
  }))(root);
  const configDir = path.join(root, 'config');
  fs.cpSync(BASIC_CONFIG, configDir, { recursive: true });
  o.config?.(configDir);
  await o.installToken(configDir);
  const p = paths({ stateDir: path.join(root, 'state'), configDir, socket: path.join(root, 'run', 'fleetd.sock') });
  fs.mkdirSync(p.socketDir, { recursive: true });
  const { claudeBin, modDir } = o.line(root);
  let home = os.homedir();
  try { home = fs.realpathSync(home); } catch { /* lexical */ }

  const refusals: Refusal[] = [];
  const egress = new EgressProxy({
    runDir: p.egressRun, clock: h.clock, log: (r) => { refusals.push(r); },
    ...(o.resolve !== undefined ? { resolve: o.resolve } : {}), ...(o.dial !== undefined ? { dial: o.dial } : {}),
  });
  const handled: EngineEvent[] = [];
  const handle = h.engine.handle.bind(h.engine);
  h.engine.handle = async (ev: EngineEvent): Promise<void> => { handled.push(structuredClone(ev)); await handle(ev); };
  const gate = new HoldGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: createCitationValidator(),
    tree: async () => fsTreeView(wt.worktree, 'rev1'),
  });
  const meter = o.meter?.(h) ?? new SpyMeter();
  const worker: WorkerEvent[] = [];
  const downs: ClaudeWorld['downs'] = [];
  const logs: LogLine[] = [];
  const backend = new ClaudeBackend({
    gate, engine: h.engine, store: h.store, config: () => h.cfg, paths: p, clock: h.clock, egress, meter,
    emit: (e) => { worker.push(e); }, ...treeHashStub(), claudeBin, modDir, home,
    down: (account, why) => { downs.push({ account, why: { ...why } }); },
    log: (level, msg, fields) => { logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
    // no `spawn`: 4a's spawnSandboxed runs /usr/bin/bwrap
  });

  const pump = setInterval(() => { try { h.clock.advance(0); } catch { /* surfaces in the test */ } }, 2);
  after(() => clearInterval(pump));
  const stderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]): boolean => {
    stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  };
  after(() => { (process.stderr as { write: unknown }).write = write; });
  after(() => { try { h.store.close(); } catch { /* closed */ } });

  return {
    h, root, p, claudeBin, modDir, dirs: { ...wt, artifacts, exchange },
    egress, gate, meter, backend, worker, handled, downs, logs, stderr, refusals,
  };
}

/** A basic-tree card held at judge-tests, and the LaunchSpec of its running attempt (type `judge`, or `over.type`). */
export async function judgeSpec(w: ClaudeWorld, firstTurn: string, type?: (t: AgentType) => AgentType): Promise<{ cardRoot: TaskId; spec: LaunchSpec }> {
  const cardRoot = await cardAt(w.h, 'judge-tests');
  const task = latest(w.h.store, cardRoot, 'judge-tests');
  const att = w.h.store.attempts.byTask(task.id).at(-1);
  if (!att || att.state !== 'running') throw new Error('claude-world: judge-tests has no running attempt row');
  const base = w.h.cfg.agents.get('judge') as AgentType | undefined;
  if (!base) throw new Error('claude-world: the basic tree has no judge type');
  return {
    cardRoot,
    spec: {
      task, attemptId: att.id, attemptN: att.n, type: type ? type(base) : base, account: 'owner', worktree: w.dirs.worktree,
      gitDir: w.dirs.gitDir, artifactDir: w.dirs.artifacts, exchangeDir: w.dirs.exchange, firstTurn, replacement: false,
    },
  };
}

// ---- the sweep's readers ----

/** Every /proc/<pid>/<file> this user can read, as [pid, bytes]. */
export function procFiles(file: 'cmdline' | 'environ'): [string, Buffer][] {
  const out: [string, Buffer][] = [];
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try { out.push([pid, fs.readFileSync(`/proc/${pid}/${file}`)]); } catch { /* gone, or not ours */ }
  }
  return out;
}

/** Every regular file under `dir`. */
export function filesUnder(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(f, out);
    else if (e.isFile()) out.push(f);
  }
  return out;
}

/** Every row of every table, as one text. */
export function storeDump(h: H): string {
  const tables = h.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map((t) => JSON.stringify(h.store.db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
}

/** The bwrap processes on the host whose cmdline names `needle` (the line's claude binary). */
export function bwrapsNaming(needle: string): [string, Buffer][] {
  return procFiles('cmdline').filter(([, b]) => b.toString('latin1').startsWith('/usr/bin/bwrap\0') && b.includes(Buffer.from(needle)));
}

/**
 * Runs `body`; a failure is rethrown as a fresh Error whose message and stack have every form of the secret cut
 * (redact.ts), and nothing else of it (an AssertionError's actual/expected and a cause can hold fleetd's full output,
 * which the reporter would print). `secret()` is read at failure time: the token may be installed during the body.
 */
export async function redactingFailures(secret: () => string | undefined, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    const s = secret();
    if (s === undefined || s === '') throw e;
    const forms = secretForms(s);
    const msg = redact(e instanceof Error ? e.message : String(e), forms);
    const out = new Error(msg);
    out.stack = redact(e instanceof Error && e.stack !== undefined ? e.stack : msg, forms);
    throw out;
  }
}
