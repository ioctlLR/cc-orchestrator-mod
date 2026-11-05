// Shared rig for sub-item 4h's unit tests (test/anthropic/{launch,backend,backend-endings,backend-stop}.test.ts). Not
// a test file (the runner's glob is `*.test.ts`). The rules are in the headers of the test files.
//
// What is real and what is fake:
//   - real: the store, the TemplateEngine (test/templates/harness-4d.ts `setup`, FakePorts, the basic config tree),
//     the PolicyGate (wrapped by HoldGate, which records each check and recordResult; `holdNext` keeps the next
//     matching check from the real gate and answers it allow only when the test releases it, so no gate row is
//     written for it and its signal's abort settles nothing: production's gate.aborted row on a stop is not seen), the citation validator over an fs TreeView of the rig's worktree, 4f's token file
//     (accounts/owner.token, 0600, in a copy of the basic config tree), netLineSecret's argv (4a), 4b's reader and
//     4e's host (through the backend).
//   - fake: `claude` (4c's fake-claude.mjs, run by fakeClaudeSpawn with no bwrap; one scenario per spawn, in
//     order), the EgressProxy (FakeEgress: records open/close, its socket a plain file so netLine's existence check
//     holds), the meter (SpyMeter: records record/rate/cost, pacingMs settable), `down` (recorded).
//   - the clock: the harness's FakeClock, shared by the store, the engine and the backend. A pump advances it by 0
//     every few real ms, so a 0 ms timer (an unpaced hook answer, a turn with no delay) fires at once while every
//     timer > 0 (pacing, G435's and G444's timings, initialize's 30 s) fires only when a test advances the clock.
//   - logs: the backend's `log` dep is recorded; process.stderr.write is captured too (util/log.ts's default).
//
// tokenSweep(r) is run at the end of every backend test: the fake token (in any of its secretForms) appears in no captured log line, no
// WorkerEvent, no engine event, no store row, no file under the state dir, and in no argv the fake saw
// (argvHasToken, cmdlineHasToken); the fake saw it in CLAUDE_CODE_OAUTH_TOKEN (token.matches).

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttemptHandle, LaunchSpec, WorkerEvent } from '../../src/backends/types.ts';
import type { AgentType } from '../../src/config/types.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { AccountName, TaskId } from '../../src/domain.ts';
import type { EgressBox } from '../../src/egress/proxy.ts';
import { ClaudeBackend, type AnthropicDown, type ClaudeMeter, type SpawnFn } from '../../src/anthropic/backend.ts';
import type { LogLevel } from '../../src/util/log.ts';
import type { RateLimit, Usage } from '../../src/anthropic/frames.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { PolicyGate, type AttemptRef, type CallResult, type CheckResult } from '../../src/policy/gate.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { ToolCall } from '../../src/policy/evaluate.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { BASIC_CONFIG } from '../helpers/config-tree.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { treeHashStub } from '../helpers/tree-hash.ts';
import { cardAt, latest, setup, type H } from '../templates/harness-4d.ts';
import {
  FAKE_TOKEN, LINE_ARGS, LINE_ENV, fakeClaudeSpawn, readReport, sha256, writeScenario, type Report, type Scenario,
} from '../helpers/fake-claude.ts';

export { FAKE_TOKEN };
export const FILE = 'src/a.ts';
export const REV = 'rev1';
export const P = (name: string): string => `mcp__fleet__${name}`;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits (real time) until `pred` holds; fails naming `what` after `ms`. */
export async function waitFor(pred: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

// ---- the fake egress ----------------------------------------------------------------------------------------

export class FakeEgress {
  readonly opened: { id: string; allow: string[]; socket: string }[] = [];
  readonly closed: string[] = [];
  /** When set, the next open() rejects with it (ClaudeLaunchError 'line'). */
  openError: Error | undefined;
  readonly #dir: string;
  constructor(dir: string) {
    this.#dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }
  async open(id: string, allow: string[]): Promise<EgressBox> {
    if (this.openError !== undefined) { const e = this.openError; this.openError = undefined; throw e; }
    const socket = path.join(this.#dir, `${id}.sock`);
    fs.writeFileSync(socket, '');
    this.opened.push({ id, allow: [...allow], socket });
    return { socket, close: async () => { this.closed.push(id); return []; } };
  }
}

// ---- the spy meter --------------------------------------------------------------------------------------------

export class SpyMeter implements ClaudeMeter {
  readonly records: { account: AccountName; u: Usage }[] = [];
  readonly rates: { account: AccountName; r: RateLimit }[] = [];
  readonly costs: { account: AccountName; usd: number }[] = [];
  pacing = 0;
  record(account: AccountName, u: Usage): void { this.records.push({ account, u: { ...u } }); }
  rate(account: AccountName, r: RateLimit): void { this.rates.push({ account, r: structuredClone(r) }); }
  pacingMs(): number { return this.pacing; }
  cost(account: AccountName, usd: number): void { this.costs.push({ account, usd }); }
}

// ---- the gate -----------------------------------------------------------------------------------------------

interface Held { ref: AttemptRef; call: ToolCall; release: () => void }

/** PolicyGate with every check and recordResult recorded; `holdNext(pred)` holds the next matching check's answer. */
export class HoldGate extends PolicyGate {
  readonly checks: { ref: AttemptRef; call: ToolCall; callId: string | undefined; signal: AbortSignal; result?: CheckResult }[] = [];
  readonly results: { ref: AttemptRef; r: CallResult }[] = [];
  readonly held: Held[] = [];
  #holdIf: ((c: ToolCall) => boolean) | undefined;

  holdNext(pred: (c: ToolCall) => boolean): void { this.#holdIf = pred; }

  override check(ref: AttemptRef, call: ToolCall, opts: { signal: AbortSignal; callId?: string }): Promise<CheckResult> {
    const rec: (typeof this.checks)[number] = { ref, call: { tool: call.tool, input: call.input }, callId: opts.callId, signal: opts.signal };
    this.checks.push(rec);
    const pred = this.#holdIf;
    if (pred !== undefined && pred(call)) {
      this.#holdIf = undefined;
      // Held: never passed to the real gate (so no gate row is written for it), and the signal's abort does not
      // settle it. release() answers allow, however late: after a stop it is the "late allow" the host must drop.
      return new Promise<CheckResult>((resolve) => {
        const release = (): void => { rec.result = { allow: true }; resolve({ allow: true }); };
        this.held.push({ ref, call, release });
      });
    }
    const p = super.check(ref, call, opts);
    void p.then((r) => { rec.result = r; });
    return p;
  }

  override recordResult(ref: AttemptRef, r: CallResult): void {
    this.results.push({ ref, r: { ...r } });
    super.recordResult(ref, r);
  }
}

const pumpOf = new WeakMap<object, ReturnType<typeof setInterval>>();
const treeOf = new WeakMap<object, { promise: Promise<void> | undefined }>();

/** Blocks the gate's tree dep (awaited only for an allowed result tool, G270) until the returned release(). */
export function blockTree(r: { h: object }): () => void {
  const w = treeOf.get(r.h);
  if (!w) throw new Error('rig: no tree gate');
  let release!: () => void;
  const p = new Promise<void>((res) => { release = res; });
  w.promise = p;
  return () => { if (w.promise === p) w.promise = undefined; release(); };
}
const tickOf = new WeakMap<object, () => void>();

// ---- the rig ------------------------------------------------------------------------------------------------

export interface Spawned { argv: string[]; payloadKeys: string[]; cwd: string; scenario: Scenario; reportPath: string; child: ChildProcess }

export interface LogLine { level: LogLevel; msg: string; fields?: Record<string, unknown> }

export interface Rig {
  h: H; p: Paths; gate: HoldGate; egress: FakeEgress; meter: SpyMeter; backend: ClaudeBackend;
  worker: WorkerEvent[]; handled: EngineEvent[]; downs: { account: AccountName; why: AnthropicDown }[];
  logs: LogLine[]; stderr: string[]; spawned: Spawned[];
  /** Scenarios for the next spawns, in order (each spawn takes the first); empty → `fallback`. */
  scenarios: Scenario[];
  fallback: Scenario;
  /** Replaces the fake for the next spawn (e.g. a child that exits at once). */
  spawnOverride: SpawnFn | undefined;
  dirs: { root: string; worktree: string; artifacts: string; exchange: string; gitDir: string; common: string; scratch: string };
  claudeBin: string; modDir: string; home: string;
  close(): Promise<void>;
}

/** §11a's expectations every scenario carries (the fake exits 2 on a line that misses them). */
export function lineExpect(): NonNullable<Scenario['expect']> {
  return {
    args: LINE_ARGS,
    forbid: ['--bare', '--dangerously-skip-permissions', '--resume', '--debug-file'],
    env: LINE_ENV,
  };
}

export function scenario(s: Scenario): Scenario {
  return { tokenSha256: sha256(FAKE_TOKEN), expect: lineExpect(), ...s };
}

/** A rig with no launch yet. `token: false` writes no token file; `mode` its mode (default 0600). */
export function rig(o: { token?: false; mode?: number; debugFiles?: boolean } = {}): Rig {
  const h = setup();
  const root = fs.realpathSync(tmpDir('fleetd-claude-backend-'));
  const dirs = {
    root,
    worktree: path.join(root, 'wt'),
    artifacts: path.join(root, 'state', 'tasks', 'artifacts'),
    exchange: path.join(root, 'state', 'tasks', 'exchange'),
    common: path.join(root, 'clone'),
    gitDir: path.join(root, 'clone', 'worktrees', 'wt'),
    scratch: path.join(root, 'scratch'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(dirs.worktree, 'src'));
  fs.writeFileSync(path.join(dirs.worktree, FILE), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(dirs.gitDir, 'commondir'), '../..\n');
  const configDir = path.join(root, 'config');
  fs.cpSync(BASIC_CONFIG, configDir, { recursive: true });
  if (o.token !== false) {
    const tf = path.join(configDir, 'accounts', 'owner.token');
    fs.writeFileSync(tf, `${FAKE_TOKEN}\n`, { mode: 0o600 });
    fs.chmodSync(tf, o.mode ?? 0o600);
  }
  const p = paths({ stateDir: path.join(root, 'state'), configDir, socket: path.join(root, 'run', 'fleetd.sock') });
  fs.mkdirSync(p.socketDir, { recursive: true });
  const claudeBin = path.join(root, 'bin', 'claude');
  fs.mkdirSync(path.dirname(claudeBin), { recursive: true });
  fs.writeFileSync(claudeBin, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  const modDir = path.join(root, 'mod');
  fs.mkdirSync(path.join(modDir, '.claude-plugin'), { recursive: true });
  let home = os.homedir();
  try { home = fs.realpathSync(home); } catch { /* lexical */ }

  const treeWait: { promise: Promise<void> | undefined } = { promise: undefined };
  treeOf.set(h, treeWait);
  const handled: EngineEvent[] = [];
  const handle = h.engine.handle.bind(h.engine);
  h.engine.handle = async (ev: EngineEvent): Promise<void> => {
    handled.push(structuredClone(ev));
    await handle(ev);
  };
  const gate = new HoldGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: createCitationValidator(),
    tree: async () => {
      // blockTree(r): the gate's tree dep waits until the test releases it (a result tool's check in flight)
      while (treeWait.promise !== undefined) await treeWait.promise;
      return fsTreeView(dirs.worktree, REV);
    },
  });
  const egress = new FakeEgress(path.join(root, 'state', 'proxy', 'egress'));
  const meter = new SpyMeter();
  const worker: WorkerEvent[] = [];
  const downs: Rig['downs'] = [];
  const logs: LogLine[] = [];
  const stderr: string[] = [];
  const spawned: Spawned[] = [];

  const r = {
    h, p, gate, egress, meter, worker, handled, downs, logs, stderr, spawned, scenarios: [] as Scenario[],
    fallback: scenario({}), spawnOverride: undefined as SpawnFn | undefined, dirs, claudeBin, modDir, home,
  } as Omit<Rig, 'backend' | 'close'> as Rig;

  let n = 0;
  const spawn: SpawnFn = (argv, payload, so) => {
    const over = r.spawnOverride;
    if (over !== undefined) { r.spawnOverride = undefined; return over(argv, payload, so); }
    const sc = r.scenarios.shift() ?? r.fallback;
    const files = writeScenario(dirs.scratch, sc, `fake-${++n}`);
    const child = fakeClaudeSpawn(files.scenarioPath)(argv, payload, so);
    const keys = payload.toString('utf8').split('\0').filter((_x, i) => i % 3 === 1);
    spawned.push({ argv: [...argv], payloadKeys: keys, cwd: so.cwd, scenario: sc, reportPath: files.reportPath, child });
    return child;
  };

  r.backend = new ClaudeBackend({
    gate, engine: h.engine, store: h.store, config: () => h.cfg, paths: p, clock: h.clock, egress, meter,
    emit: (e: WorkerEvent) => { worker.push(e); },
    ...treeHashStub(), claudeBin, modDir,
    down: (account, why) => { downs.push({ account, why: { ...why } }); },
    spawn, home, ...(o.debugFiles === true ? { debugFiles: true } : {}),
    log: (level, msg, fields) => { logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
  });

  // The clock pump (paused while a test advances the clock) and the stderr capture.
  const tick = (): void => { try { h.clock.advance(0); } catch { /* a failing timer surfaces in its test */ } };
  pumpOf.set(r, setInterval(tick, 2));
  tickOf.set(r, tick);
  const write = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]): boolean => {
    stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  };

  r.close = async () => {
    clearInterval(pumpOf.get(r));
    pumpOf.delete(r);
    tickOf.delete(r);
    (process.stderr as { write: unknown }).write = write;
    for (const s of spawned) {
      if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGKILL');
    }
    await sleep(5);
    try { h.store.close(); } catch { /* closed */ }
  };
  return r;
}

/** The last spawn's report (waits for the fake to have written one). */
export function report(r: Rig, i = -1): Report {
  const s = r.spawned.at(i);
  assert.ok(s, 'a spawn happened');
  return readReport(s.reportPath);
}

/** Waits until the given spawn's report satisfies `pred`. */
export async function waitReport(r: Rig, pred: (rep: Report) => boolean, what: string, i = -1, ms = 8000): Promise<Report> {
  let last: Report | undefined;
  await waitFor(() => {
    const s = r.spawned.at(i);
    if (!s) return false;
    try { last = readReport(s.reportPath); } catch { return false; }
    return pred(last);
  }, what, ms);
  return last!;
}

/** Waits until the spawned child has exited; returns its code and signal. */
export async function exited(r: Rig, i = -1, ms = 8000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const s = r.spawned.at(i);
  assert.ok(s, 'a spawn happened');
  await waitFor(() => s.child.exitCode !== null || s.child.signalCode !== null, 'the child to exit', ms);
  return { code: s.child.exitCode, signal: s.child.signalCode };
}

export const ended = (h: AttemptHandle): boolean => h.state() === 'ended';

export interface Launched { cardRoot: TaskId; task: TaskRow; spec: LaunchSpec; handle: AttemptHandle }

/** The LaunchSpec of a fresh card's running `node` task (judge-tests: judge, check; facts: fact-gatherer, produce). */
export async function specAt(r: Rig, node: 'judge-tests' | 'facts', over: Partial<LaunchSpec> = {}): Promise<{ cardRoot: TaskId; spec: LaunchSpec }> {
  const cardRoot = await cardAt(r.h, node);
  // The basic tree's facts node declares `fact-sheet` as an output, so the real gate (G26) requires citations on its
  // result tools; these scenarios send `citations: []` to exercise the backend, not citation rules (gate.test.ts
  // pins those), so the rig's facts task declares none. S1b/S1c cite on purpose and still pass.
  if (node === 'facts') r.h.store.tasks.update(latest(r.h.store, cardRoot, node).id, { out_artifacts: [] });
  const task = latest(r.h.store, cardRoot, node);
  const att = r.h.store.attempts.byTask(task.id).at(-1);
  if (!att || att.state !== 'running') throw new Error(`rig: the ${node} task has no running attempt row`);
  const typeName = node === 'facts' ? 'fact-gatherer' : 'judge';
  const type = r.h.cfg.agents.get(typeName) as AgentType | undefined;
  if (!type) throw new Error(`rig: no ${typeName} type`);
  const spec: LaunchSpec = {
    task, attemptId: att.id, attemptN: att.n, type, account: 'owner', worktree: r.dirs.worktree, gitDir: r.dirs.gitDir,
    artifactDir: r.dirs.artifacts, exchangeDir: r.dirs.exchange, firstTurn: `Do the ${node} work for the card.`,
    replacement: false, ...over,
  };
  return { cardRoot, spec };
}

/** specAt, then launch with the given scenarios queued. `handled` is cleared just before the launch. */
export async function launchAt(r: Rig, node: 'judge-tests' | 'facts', scenarios: Scenario[], over: Partial<LaunchSpec> = {}): Promise<Launched> {
  const { cardRoot, spec } = await specAt(r, node, over);
  r.scenarios.push(...scenarios);
  r.handled.splice(0);
  const handle = await r.backend.launch(spec);
  return { cardRoot, task: spec.task, spec, handle };
}

/** Engine events of a kind, for the launched task. */
export const events = (r: Rig, kind: EngineEvent['kind']): EngineEvent[] => r.handled.filter((e) => e.kind === kind);

/** Every string reachable in the store's tables, as one text. */
export function storeDump(r: Rig): string {
  const db = r.h.store.db;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
}

function scanFiles(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) scanFiles(f, out);
    else if (e.isFile()) out.push(f);
  }
  return out;
}

/** The token sweep (see the header). `spawnedExpected: false` skips the fake-report checks. */
export function tokenSweep(r: Rig, o: { spawnedExpected?: boolean } = {}): void {
  const forms = secretForms(FAKE_TOKEN);
  const has = (s: string): boolean => forms.some((f) => s.includes(f));
  for (const l of r.logs) {
    let text: string;
    try { text = `${l.msg} ${JSON.stringify(l.fields ?? {})}`; } catch { text = l.msg; }
    assert.ok(!has(text), `a log line carries the token: ${l.msg}`);
  }
  assert.ok(!r.stderr.some(has), 'stderr carries the token');
  for (const e of r.worker) {
    let text = '';
    try { text = JSON.stringify(e); } catch { text = ''; }
    assert.ok(!has(text), `a WorkerEvent carries the token (${e.type})`);
  }
  assert.ok(!has(JSON.stringify(r.handled)), 'an engine event carries the token');
  assert.ok(!has(storeDump(r)), 'a store row carries the token');
  for (const f of scanFiles(r.p.stateDir)) {
    assert.ok(!has(fs.readFileSync(f, 'latin1')), `a file under the state dir carries the token: ${f}`);
  }
  if (o.spawnedExpected !== false) {
    assert.ok(r.spawned.length > 0, 'the fake was spawned');
    for (const s of r.spawned) {
      assert.ok(!s.argv.some(has), 'the token is on the bwrap argv');
      let rep: Report;
      try { rep = readReport(s.reportPath); } catch { continue; }
      assert.equal(rep.argvHasToken, false, 'the token is on claude\'s argv');
      assert.equal(rep.cmdlineHasToken, false, 'the token is in /proc/self/cmdline');
      assert.equal(rep.token.matches, true, 'the fake saw the token in CLAUDE_CODE_OAUTH_TOKEN');
    }
  }
}

/** A tool_calls row of the attempt with this rule. */
export const rowsWithRule = (r: Rig, attempt: number, rule: string) =>
  r.h.store.attempts.toolCalls(attempt).filter((c) => c.rule === rule);

/** The clock, advanced by `ms` with awaiting callbacks, then a little real time for the fake to react. */
export async function advance(r: Rig, ms: number, settleMs = 60): Promise<void> {
  clearInterval(pumpOf.get(r));
  try {
    await r.h.clock.advanceAsync(ms);
  } finally {
    const tick = tickOf.get(r);
    if (tick !== undefined) pumpOf.set(r, setInterval(tick, 2));
  }
  await sleep(settleMs);
}
