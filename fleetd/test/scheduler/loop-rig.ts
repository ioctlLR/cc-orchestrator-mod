// Shared rig for sub-item 8b's tests (test/scheduler/loop-{tick,holds,control}.test.ts; the seam and the rules
// are pinned in loop-tick.test.ts's header). Not a test file.
//
// Real: Store (in memory, FakeClock at T0), TemplateEngine over the basic config tree (FakePorts), 8a's plan()
// unless a test passes a canned one, 5a's replaceAfterRestart and stopAttempt (the loop imports them itself).
// Fake: the ESA backend, the dev ScriptedBackend and 4k's ClaudeBackend (FakeBackend, FakeClaudeBackend: records
// every LaunchSpec, its handles record every call; the claude one answers hasToken from a set), 4k's meter
// (FakeMeter: canStart recorded) and down reasons (a map), the router monitor (FakeMonitor: an EventEmitter with view/refresh/canLaunch), the lease pool
// (FakeLeasePool: facts(), waiting(model), the pool's events), the launch-spec builder (records its input and
// answers a spec carrying it through), the script acts (per test).
//
// Models (basic esa-profiles.json): implementer → profile implement → IMPLEMENT; fixer → fix → FIX;
// reviewer/test-writer → flash → FLASH. Anthropic types: fact-gatherer, judge (model opus).

import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeaseEvent, Wanted } from 'external-subagents/core';

import { loadConfig } from '../../src/config/load.ts';
import type { AgentType, FleetConfig, TemplateDef } from '../../src/config/types.ts';
import type { Paths } from '../../src/daemon/paths.ts';
import type { AccountName, TaskId } from '../../src/domain.ts';
import type { AgentBackend, AttemptHandle, LaunchSpec } from '../../src/backends/types.ts';
import type { AnthropicDown } from '../../src/anthropic/backend.ts';
import type { LeaseFacts, LeaseWaiting } from '../../src/esa/leases.ts';
import type { EndpointHealth, EndpointView, ModelView } from '../../src/router/monitor.ts';
import type { Decision, SchedInput } from '../../src/scheduler/plan.ts';
import { plan as realPlan } from '../../src/scheduler/plan.ts';
import type { SwapRow } from '../../src/store/endpoints.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { TemplateEngine } from '../../src/templates/engine.ts';
import { Scheduler, type LaunchSpecInput, type SchedulerDeps, type ScriptAct } from '../../src/scheduler/loop.ts';
import { FakeClock } from '../helpers/clock.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { FakePorts } from '../helpers/fake-ports.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { removeTree } from '../helpers/tmp.ts';
import { view } from './helpers.ts';

export { T0 };
export const IMPLEMENT = 'Qwen3.6-35B-A3B';
export const FLASH = 'Qwen3.8-Flash-Next';
export const FIX = 'Qwen3.8-27B';
export const PROJECT = 'local/afward/scratch';   // basic tree: account owner
export const SAM_PROJECT = 'local/sam/notes';     // added by setup: account second

/** Fixture templates added to the basic tree (not validated, as harness-4d's STEP_T). */
export const ACT_ONLY: TemplateDef = {
  name: 'act-only', input: 'brief', workspace: 'git',
  nodes: [{ id: 'run', function: 'act', by: 'script:noop', in: ['brief'] }],
};
export const ACT_OTHER: TemplateDef = {
  name: 'act-other', input: 'brief', workspace: 'git',
  nodes: [{ id: 'run', function: 'act', by: 'script:other', in: ['brief'] }],
};
export const JUDGE_ONLY: TemplateDef = {
  name: 'judge-only', input: 'brief', workspace: 'git',
  nodes: [{ id: 'judge', function: 'produce', by: 'judge', in: ['brief'] }],
};

// ---------------------------------------------------------------------------------------------
// Backends

export class FakeHandle implements AttemptHandle {
  readonly attemptId: number;
  readonly jobId: string;
  st: ReturnType<AttemptHandle['state']> = 'running';
  /** hold:<keepLease>, release, stop:<mode>, reply, cancel — in call order. */
  readonly calls: string[] = [];
  /** hold() makes state() 'held' at once (ESA says held only at its `held` event: B5; tests set this false). */
  autoHold = true;
  stopHandoff: string;
  stopError: Error | undefined;

  constructor(attemptId: number) {
    this.attemptId = attemptId;
    this.jobId = `job-${attemptId}`;
    this.stopHandoff = `handoff of attempt ${attemptId}`;
  }

  async hold(o: { keepLease: boolean }): Promise<void> {
    this.calls.push(`hold:${o.keepLease}`);
    if (this.autoHold) this.st = 'held';
  }
  async release(): Promise<void> {
    this.calls.push('release');
    if (this.st === 'held') this.st = 'running';
  }
  async stop(o: { handoff: 'model' | 'file' }): Promise<{ handoff?: string }> {
    this.calls.push(`stop:${o.handoff}`);
    if (this.stopError) throw this.stopError;
    this.st = 'ended';
    return { handoff: this.stopHandoff };
  }
  async reply(_text: string): Promise<void> { this.calls.push('reply'); }
  async cancel(): Promise<void> { this.calls.push('cancel'); this.st = 'ended'; }
  state(): ReturnType<AttemptHandle['state']> { return this.st; }
  count(prefix: string): number { return this.calls.filter((c) => c.startsWith(prefix)).length; }
}

export class FakeBackend implements AgentBackend {
  readonly kind: 'esa' | 'scripted' | 'claude';
  readonly specs: LaunchSpec[] = [];
  readonly handles: FakeHandle[] = [];
  /** The launched task's state at the moment launch() was called. */
  readonly stateAtLaunch: string[] = [];
  /** When set, launch() waits for it (a slow delegate). */
  gate: Promise<void> | undefined;
  /** When set, launch() rejects with it (after recording the spec). */
  fail: Error | undefined;
  readonly #store: Store;

  constructor(kind: 'esa' | 'scripted' | 'claude', store: Store) {
    this.kind = kind;
    this.#store = store;
  }

  async launch(spec: LaunchSpec): Promise<AttemptHandle> {
    this.specs.push(spec);
    this.stateAtLaunch.push(this.#store.tasks.get(spec.task.id)?.state ?? 'missing');
    if (this.gate) await this.gate;
    if (this.fail) throw this.fail;
    const h = new FakeHandle(spec.attemptId);
    this.handles.push(h);
    return h;
  }

  live(): AttemptHandle[] { return this.handles.filter((h) => h.st !== 'ended'); }
  /** The latest handle of attempts row `attemptId`. */
  handle(attemptId: number): FakeHandle {
    const h = this.handles.filter((x) => x.attemptId === attemptId).at(-1);
    if (!h) throw new Error(`no handle for attempt ${attemptId}`);
    return h;
  }
}

/** 4k: ClaudeBackend's stand-in: a FakeBackend whose hasToken answers from `tokens` (and records each ask). */
export class FakeClaudeBackend extends FakeBackend {
  readonly tokens: Set<AccountName>;
  readonly tokenAsks: AccountName[] = [];
  constructor(store: Store, tokens: Iterable<AccountName>) {
    super('claude', store);
    this.tokens = new Set(tokens);
  }
  hasToken(account: AccountName): boolean {
    this.tokenAsks.push(account);
    return this.tokens.has(account);
  }
}

/** 4k: the meter's canStart, recorded; `answer` per account (default ok). */
export class FakeMeter {
  readonly calls: AccountName[] = [];
  answer: (account: AccountName) => { ok: true } | { ok: false; reason: string; until?: number } = () => ({ ok: true });
  canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number } {
    this.calls.push(account);
    return this.answer(account);
  }
}

// ---------------------------------------------------------------------------------------------
// Monitor and lease pool

export const model = (id: string, o: Partial<ModelView> = {}): ModelView => view(id, o);

export function endpointView(models: ModelView[], health: EndpointHealth = { state: 'up' }): EndpointView {
  return {
    endpoint: 'llama-router', health, since: T0 - 60_000, gpus: { '0': 'ready' },
    models: Object.fromEntries(models.map((m) => [m.id, m])), observedAt: T0,
  };
}

export class FakeMonitor extends EventEmitter<{ change: [EndpointView]; health: [EndpointHealth]; swap: [SwapRow] }> {
  current: EndpointView = endpointView([model(IMPLEMENT)]);
  refreshes = 0;
  /** refresh() emits 'change' synchronously before it resolves, as RouterMonitor's polls do. */
  emitOnRefresh = true;

  view(): EndpointView { return structuredClone(this.current); }
  async refresh(): Promise<EndpointView> {
    this.refreshes++;
    // A runaway tick loop (each refresh's 'change' kicking another tick) ends here instead of hanging the run.
    if (this.refreshes > 500) throw new Error('FakeMonitor: refresh called over 500 times: a tick loop is running away');
    if (this.emitOnRefresh) this.emit('change', this.view());
    return this.view();
  }
  canLaunch(): boolean { return this.current.health.state === 'up'; }
  down(): void { this.current = { ...this.current, health: { state: 'down', reason: 'unreachable', message: 'connect ECONNREFUSED' } }; }
  up(): void { this.current = { ...this.current, health: { state: 'up' } }; }
  models(...ms: ModelView[]): void { this.current = { ...this.current, models: Object.fromEntries(ms.map((m) => [m.id, m])) }; }
}

export class FakeLeasePool extends EventEmitter<{
  wanted: [string, Wanted[]]; waiting: [string, LeaseEvent]; lost: [string]; granted: [string]; released: [string];
}> {
  f: LeaseFacts = { wanted: {}, leaseHeldSince: {} };
  waits: Record<string, LeaseWaiting | null> = {};
  facts(): LeaseFacts { return structuredClone(this.f); }
  waiting(m: string): LeaseWaiting | null { return this.waits[m] ?? null; }
  heldSince(m: string): number | null { return this.f.leaseHeldSince[m] ?? null; }
  wantedOf(m: string): Wanted[] { return this.f.wanted[m] ?? []; }
}

// ---------------------------------------------------------------------------------------------
// Plans

export const EMPTY: Omit<Decision, 'turn'> = { launch: [], hold: [], release: [], waitMessages: [] };

/** Each call takes the next canned decision; once they run out, `then` (default: empty decisions). The turn
 *  passes through unless a decision gives one. */
export function canned(list: Partial<Decision>[], then?: (i: SchedInput) => Decision): (i: SchedInput) => Decision {
  return (i) => {
    const next = list.shift();
    if (next === undefined && then) return then(i);
    return { ...EMPTY, turn: i.turn, ...(next ?? {}) };
  };
}

/** A planner that launches every ready local task it is given and does nothing else (ignores paused). */
export const launchReady = (i: SchedInput): Decision => ({ ...EMPTY, turn: i.turn, launch: i.ready.map((x) => x.task) });

/** A planner a test can swap mid-run: setup({ plan: p.fn }), then p.use(...). */
export function switchable(first: (i: SchedInput) => Decision) {
  let cur = first;
  return { fn: (i: SchedInput): Decision => cur(i), use(next: (i: SchedInput) => Decision): void { cur = next; } };
}

// ---------------------------------------------------------------------------------------------
// The rig

export interface Rig {
  clock: FakeClock; store: Store; cfg: FleetConfig; ports: FakePorts; engine: TemplateEngine;
  esa: FakeBackend; scripted: FakeBackend | undefined; monitor: FakeMonitor; leases: FakeLeasePool;
  /** 4k: given with SetupOpts.claude (and the meter and the down reasons with it). */
  claude: FakeClaudeBackend | undefined; meter: FakeMeter; downs: Map<AccountName, string>;
  /** Every reportDown(account, why) the loop made, in order; each also sets `downs` (as AnthropicDowns would). */
  reported: { account: AccountName; why: AnthropicDown }[];
  /** 3b: the loop's `tokenRefused` (a present token file fleetd refuses), per account; given with SetupOpts.claude. */
  refused: Map<AccountName, string>;
  /** Every SchedInput the loop planned with (structuredClone at the call). */
  inputs: SchedInput[];
  /** Every Decision the plan returned. */
  decisions: Decision[];
  /** Every launchSpec() input, in order. */
  specInputs: LaunchSpecInput[];
  /** Order of interest: 'plan', 'refresh', 'chooseType', 'launchSpec' (appended as they happen). */
  order: string[];
  scripts: Record<string, ScriptAct>;
  paths: Paths;
  /** When set, the launch-spec builder throws it (after recording its input). */
  specError: Error | undefined;
  s: Scheduler;
  /** A fresh Scheduler over the same store and engine (a restarted fleetd: new backends, nothing live). */
  restart(o?: SetupOpts): Promise<Rig>;
  close(): Promise<void>;
}

export interface SetupOpts {
  dev?: boolean;
  /** Give the loop a ScriptedBackend (G54; main.ts builds one only under --dev). */
  scripted?: boolean;
  scripts?: Record<string, ScriptAct>;
  /** The planner; default 8a's plan(). The loop's input and the decision are recorded either way. */
  plan?: (i: SchedInput) => Decision;
  /** 4k: give the loop a FakeClaudeBackend whose accounts with a token are `tokens`, the FakeMeter and the down
   *  reasons (rig.downs, rig.reported, rig.refused) as `claude`, `meter`, `anthropicDown`, `reportDown` and
   *  `tokenRefused`. Absent: none of them (8b's tests). */
  claude?: { tokens: AccountName[] };
  /** G422: the scheduler's onLaunched; default none. */
  onLaunched?: SchedulerDeps['onLaunched'];
}

const rigs: Rig[] = [];

export async function closeRigs(): Promise<void> {
  for (const r of rigs.splice(0)) await r.close();
}

export function setup(o: SetupOpts = {}): Rig {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  if (cfg.errors.length > 0) throw new Error(`basic config: ${JSON.stringify(cfg.errors)}`);
  cfg.projects.set(SAM_PROJECT, { key: SAM_PROJECT, account: 'second' });
  for (const t of [ACT_ONLY, ACT_OTHER, JUDGE_ONLY]) cfg.templates.set(t.name, structuredClone(t));
  const ports = new FakePorts({ store });
  const order: string[] = [];
  const chooseType = ports.chooseType.bind(ports);
  ports.chooseType = (c: string[], t: TaskRow) => { order.push('chooseType'); return chooseType(c, t); };
  const engine = new TemplateEngine({ store, config: () => cfg, ports, clock, steering: () => false });
  const tmp = mkdtempSync(join(tmpdir(), 'fleetd-8b-'));
  const paths = { stateDir: tmp, esaState: join(tmp, 'esa'), tasks: join(tmp, 'tasks'), configDir: join(tmp, 'config') } as unknown as Paths;
  return build({ clock, store, cfg, ports, engine, paths, order, tmp }, o);
}

interface Base {
  clock: FakeClock; store: Store; cfg: FleetConfig; ports: FakePorts; engine: TemplateEngine; paths: Paths;
  order: string[]; tmp: string;
}

function build(b: Base, o: SetupOpts): Rig {
  const esa = new FakeBackend('esa', b.store);
  const scripted = o.scripted ? new FakeBackend('scripted', b.store) : undefined;
  const claude = o.claude ? new FakeClaudeBackend(b.store, o.claude.tokens) : undefined;
  const meter = new FakeMeter();
  const downs = new Map<AccountName, string>();
  const reported: { account: AccountName; why: AnthropicDown }[] = [];
  const refused = new Map<AccountName, string>();
  const reportDown = (account: AccountName, why: AnthropicDown): void => {
    reported.push({ account, why: structuredClone(why) });
    downs.set(account, `Anthropic account ${account} is down: ${'reason' in why ? why.reason : 'rate limited'}`);
  };
  const monitor = new FakeMonitor();
  const leases = new FakeLeasePool();
  const inputs: SchedInput[] = [];
  const decisions: Decision[] = [];
  const specInputs: LaunchSpecInput[] = [];
  const inner = o.plan ?? realPlan;
  const plan = (i: SchedInput): Decision => {
    b.order.push('plan');
    inputs.push(structuredClone(i));
    const d = inner(i);
    decisions.push(structuredClone(d));
    return d;
  };
  const refresh = monitor.refresh.bind(monitor);
  monitor.refresh = () => { b.order.push('refresh'); return refresh(); };
  const launchSpec = async (i: LaunchSpecInput): Promise<LaunchSpec> => {
    b.order.push('launchSpec');
    specInputs.push(structuredClone(i));
    if (r.specError) throw r.specError;
    return {
      task: i.task, attemptId: i.attemptId, attemptN: i.attemptN, type: i.type, account: i.account,
      worktree: `/wt/${i.task.root}`, gitDir: `/git/${i.task.root}`, artifactDir: `/art/${i.task.id}`,
      exchangeDir: `/ex/${i.task.id}`, firstTurn: `first turn of task ${i.task.id}`,
      ...(i.handoff !== undefined ? { handoff: i.handoff } : {}), replacement: i.replacement,
    };
  };
  const scripts = o.scripts ?? {};
  const s = new Scheduler({
    store: b.store, engine: b.engine, monitor, leases, esa, ...(scripted ? { scripted } : {}), scripts, launchSpec,
    ...(claude ? { claude, meter, anthropicDown: (a: AccountName) => downs.get(a), reportDown, tokenRefused: (a: AccountName) => refused.get(a) } : {}),
    config: () => b.cfg, paths: b.paths, clock: b.clock, dev: o.dev ?? false, plan,
    ...(o.onLaunched !== undefined ? { onLaunched: o.onLaunched } : {}),
  });
  let closed = false;
  const r: Rig = {
    ...b, esa, scripted, claude, meter, downs, reported, refused, monitor, leases, inputs, decisions, specInputs, scripts, s, specError: undefined,
    restart: async (o2 = {}) => {
      await s.close();
      const next = build(b, o2);
      closed = true;   // the store is the next rig's now
      return next;
    },
    close: async () => {
      await s.close();
      if (closed) return;
      closed = true;
      b.store.close();
      removeTree(b.tmp);
    },
  };
  rigs.push(r);
  return r;
}

// ---------------------------------------------------------------------------------------------
// Work

/** A direct task of an agent type (engine.assign({ task })): returns the node task's id. */
export function direct(r: Rig, type: string, o: { account?: AccountName; priority?: number } = {}): TaskId {
  const account = o.account ?? 'owner';
  const root = r.engine.assign({
    account, project: account === 'owner' ? PROJECT : SAM_PROJECT, task: type, input: `do ${type}`,
    created_by: 'chat', ...(o.priority !== undefined ? { priority: o.priority } : {}),
  });
  return nodeOf(r, root);
}

/** A pipeline of a fixture or basic template: its first node's id. */
export function pipelineOf(r: Rig, template: string, account: AccountName = 'owner'): TaskId {
  const root = r.engine.assign({ account, project: account === 'owner' ? PROJECT : SAM_PROJECT, template, input: 'brief', created_by: 'chat' });
  return nodeOf(r, root);
}

function nodeOf(r: Rig, root: TaskId): TaskId {
  const t = r.store.tasks.byRoot(root).find((x) => x.id !== root);
  if (!t) throw new Error(`pipeline ${root} has no node`);
  return t.id;
}

export const task = (r: Rig, id: TaskId): TaskRow => {
  const t = r.store.tasks.get(id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};

/** The task's attempts row that is running (asserting there is one). */
export function runningRow(r: Rig, id: TaskId) {
  const a = r.store.attempts.byTask(id).find((x) => x.state === 'running');
  if (!a) throw new Error(`task ${id} has no running attempt`);
  return a;
}

/** Tick and wait until the loop is idle. */
export async function tick(r: Rig): Promise<void> {
  r.s.kick();
  await r.s.idle();
}

export const typeOf = (r: Rig, name: string): AgentType => {
  const t = r.cfg.agents.get(name);
  if (!t) throw new Error(`no agent type ${name}`);
  return t;
};
