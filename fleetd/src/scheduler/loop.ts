// The scheduler loop (STEP-2-PLAN §3 8b; DESIGN §0 attempt, hold, lease; §3 "The attempt record carries the resolved
// endpoint"; §5 Ordering, Wait classes, Leases, Paused, Endpoint outage, Swap log; §9 /fleet pause|resume|stop; §11a
// local worker; G54, G58, G59, G73, G96, G180, G294, G380–G395). The seam and rules T, I, L are pinned in the header of
// test/scheduler/loop-tick.test.ts; H, SW, O, W in loop-holds.test.ts; P, A, X, S in loop-control.test.ts.
//
// One tick: promote; the steering choices (prepareClaim, so the plan groups a task under its chosen type's model);
// a refresh of the router view when there is a launch decision to make (ready local work or a held attempt), else
// the last view; 8a's plan(); its holds, releases and launches; its wait messages as issues; the open swaps'
// held/waiting attempts; then what the plan never sees: the Anthropic-typed launches and the script acts. Ticks never overlap; any kick during a tick makes exactly one more. A 'change' the tick's own
// refresh emits is not a kick (G382).
//
// A launch: claim → the attempts row (a replacement reuses its running row and handoff: 5a's replacementFor) →
// `started` before backend.launch, since a worker's events are taken only on a running task (G180, G381) → the
// LaunchSpec builder → the backend. A failure after the claim and before `started` requeues the task with no attempt
// used; a launch rejected as router or auth is an outage, any other rejection attempt-failed harness. A launch whose
// row ended while it was pending (a cancel) is stopped at once with the session-file handoff (G294: no model turn
// whose handoff nobody reads).
//
// pause holds every local job through the plan (8a P11) and every Anthropic agent here (D-P19(3), owner 2026-11-11,
// overturning G383's "go on under a pause"), and launches none; stop also stops each agent of either backend with a
// handoff and then requeues its task (G384), an Anthropic one always with a model turn. Script acts need no GPU and go
// on under a pause, but not under a stop (G383). The
// stop mode is 'model' only on a model the last router view shows resident, with no lease wait and no swap open
// (stop() answers at once and cannot wait for a refresh, G411). A judge-performed task runs on whichever backend
// config's `judge` type has (D-P19(2)); a `judge` type that lists no fleet_verdict leaves it ready with the reason.
//
// An Anthropic launch (4k; rules B1–B4 in test/scheduler/loop-anthropic.test.ts): the pipeline's account has a token
// (ClaudeBackend.hasToken, asked at each tick) → its down reason (G439, and a refused `claude` version, G442) waits
// the task → meter.canStart, asked once per launch it would start (G460: its ok counts a start) → ClaudeBackend; no
// token and --dev with a ScriptedBackend → that; else the task waits with the reason naming `fleet token set` (G440).
// A launch refused for its token ('no-token', 'token-file') is an outage; 'token-file' also puts the account down
// auth-style (G468). A canStart refusal with no clear time raises the engineer's `anthropic-cap:<account>` once,
// resolved when canStart says ok again (G460); an account with no Anthropic config raises none. A type declaring MCP
// servers waits `ready` with G457's reason and the engineer's `anthropic-mcp:<type>` once, before the down state,
// canStart and the claim. A token file that is present but refused waits with its refusal (no ScriptedBackend).
//
// What this loop keeps is in memory (holds sent, when a hold was first seen, the last wait message per pipeline, the
// last known maxParallel per model): a restart forgets it, and start() rebuilds the work itself (S: G59, G386).
// close() waits for the tick in flight and the hold, release and stop calls it started, never for a script act: an act
// that settles after close delivers nothing, and the next start() runs it again (G386). An act that settles with no
// event, throws or has its event refused is stalled, never left running with nothing to move it: run again after a
// backoff (STALL_MIN_MS doubling to STALL_MAX_MS) and at once on retryStalled(), which wire calls when a person acts.

import { engineerOf } from '../config/engineer.ts';
import { ClaudeLaunchError, mcpRefusal, type AnthropicDown } from '../anthropic/backend.ts';
import { scriptedListsNode } from '../backends/scripted.ts';
import type { AgentBackend, AttemptHandle, LaunchSpec } from '../backends/types.ts';
import type { AgentType, Backend, FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import { TERMINAL, type AccountName, type TaskId, type WaitClass } from '../domain.ts';
import { EsaLaunchError } from '../esa/backend.ts';
import type { LeasePool } from '../esa/leases.ts';
import { replaceAfterRestart, replacementFor, stopAttempt, type StopDeps } from '../esa/replace.ts';
import type { EndpointView, ModelView, RouterMonitor } from '../router/monitor.ts';
import type { SwapRow } from '../store/endpoints.ts';
import { LedgerRepo, type LedgerKind } from '../store/ledger.ts';
import type { PipelineRow } from '../store/pipelines.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { STEER_KEY, type EngineEvent, type TemplateEngine } from '../templates/engine.ts';
import { LIVE_STATES, isWorker } from '../templates/walk.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { plan as realPlan, type Decision, type ReadyItem, type RunningItem, type SchedInput, type Turn, type WaitMessage } from './plan.ts';
import { p95RequestMs, waitIssue } from './wait-messages.ts';
import { BootstrapPending, needsBootstrap, waitingOnAsk } from '../runners/bootstrap/index.ts';
import { BOOTSTRAP_TOOL } from '../runners/bootstrap/policy.ts';

/** The timer's floor tick: work that no event announces (a timer-only change) waits at most this long. */
export const SCHEDULER_TICK_MS = 5_000;

/** A stalled script act's first retry; each further one doubles, up to STALL_MAX_MS. */
export const STALL_MIN_MS = 60_000;
export const STALL_MAX_MS = 30 * 60_000;

/** G440: an Anthropic-typed task's state_reason while its account has no token (and no --dev ScriptedBackend). */
export const noTokenReason = (account: AccountName): string =>
  `no Anthropic token for account ${account}: run \`fleet token set ${account}\``;

/** D-P19(2): a judge-performed task's state_reason when config's type `judge` does not list fleet_verdict. */
export const JUDGE_NO_VERDICT = 'the agent type judge does not list fleet_verdict in its tools, so it cannot judge';

/** The agent type a task runs as: its own, or config's type `judge` for a judge (G395). */
const typeNameOf = (p: TaskRow['performer']): string | undefined =>
  p?.kind === 'agent' ? p.type : p?.kind === 'judge' ? 'judge' : undefined;

/** One `script:<name>` act (6c, 6d runners): the task's script event, or null when it has none to deliver (G241). */
export type ScriptAct = (task: TaskRow) => Promise<EngineEvent | null>;

export interface LaunchSpecInput {
  task: TaskRow; type: AgentType; account: AccountName; attemptId: number; attemptN: number; replacement: boolean;
  handoff?: string;
}

/** RouterMonitor and LeasePool satisfy it (Pick<…, 'on'> does not take a fake: their `on` returns `this`). */
export interface Listener {
  on(event: string, f: (...args: any[]) => void): unknown;
  off(event: string, f: (...args: any[]) => void): unknown;
}

export interface SchedulerDeps {
  store: Store;
  engine: Pick<TemplateEngine, 'promote' | 'prepareClaim' | 'claim' | 'handle'>;
  /** Its 'change' and 'swap' events kick a tick. */
  monitor: Pick<RouterMonitor, 'refresh' | 'view' | 'canLaunch'> & Listener;
  /** Its 'wanted', 'waiting', 'granted', 'released' and 'lost' events kick a tick. */
  leases: Pick<LeasePool, 'facts' | 'waiting'> & Listener;
  esa: AgentBackend;
  /** 9b's ScriptedBackend, given only under --dev (G54). */
  scripted?: AgentBackend;
  /** 4k (test/scheduler/loop-anthropic.test.ts): ClaudeBackend, for an account with a usable token. Its launch is
   *  read at each call (never bound here). */
  claude?: AgentBackend & { hasToken(account: AccountName): boolean };
  /** G422: each launched attempt (6b's ResyncWatcher watches it); a throw is logged, never the launch's failure. */
  onLaunched?: (spec: LaunchSpec, handle: AttemptHandle, kind: AgentBackend['kind']) => void;
  /** 4k: 4g's meter; canStart once per Claude launch, its refusal the task's state_reason (G438, G460). */
  meter?: { canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number } };
  /** 4k: G439's down reason for the account (AnthropicDowns.reason, and G442's version refusal first), undefined
   *  while its launches may go. */
  anthropicDown?: (account: AccountName) => string | undefined;
  /** 4k: puts the account down (AnthropicDowns.report): a launch refused for its token file ('token-file'). */
  reportDown?: (account: AccountName, why: AnthropicDown) => void;
  /** 4k: why the account's token file is present but refused (tokenStatus().refused: link, type, owner, mode),
   *  undefined when it is usable or absent. Asked only when hasToken says no. */
  tokenRefused?: (account: AccountName) => string | undefined;
  /** 9b: test (6c TestRun), integrate (6c), land, merge (6d), by script name. */
  scripts: Record<string, ScriptAct>;
  /** 9b: 2b's worktree, 7a's exchange dir, the first turn (and the card bootstrap before a card root's first attempt). */
  launchSpec: (i: LaunchSpecInput) => Promise<LaunchSpec>;
  config: () => FleetConfig;
  paths: Paths;
  clock: Clock;
  dev: boolean;
  /** Default 8a's plan(). */
  plan?: (i: SchedInput) => Decision;
}

export type SchedulerState = 'running' | 'paused' | 'stopped';

const LOCAL = 'llama-router';
const ANTHROPIC = 'anthropic';
const POOL_EVENTS = ['wanted', 'waiting', 'granted', 'released', 'lost'] as const;
const WAIT_RANK: Record<WaitMessage['kind'], number> = { held: 0, starting: 1, yield: 2 };

/** One handle this loop launched, until it ends. */
interface Tracked {
  readonly handle: AttemptHandle;
  readonly attempt: number;
  readonly task: TaskId;
  /** A llama-router job (the plan's), not an Anthropic one. */
  readonly local: boolean;
  /** Its launch, or its latest release (I2). */
  since: number;
  /** When this loop first saw it held; null while it is not (I2). */
  heldSeen: number | null;
  /** A hold went out and no release since (H1). */
  holdSent: boolean;
  /** A release went out and no hold since (H1). */
  releaseSent: boolean;
  /** A stop this loop asked for is in flight or done: out of the plan for good. */
  stopping: boolean;
}

/** A ready task and what performs it, sorted by who launches it. */
interface Work {
  local: ReadyItem[];
  anthropic: { task: TaskRow; type: AgentType & { backend: Backend } }[];
  acts: TaskRow[];
}

interface Launch {
  task: TaskRow; type: AgentType & { backend: Backend }; pipeline: PipelineRow;
  endpoint: string; model: string; backend: AgentBackend; local: boolean;
}

/** The root of the pipeline that spawned this one (a card's spec), if any. */
const parentRootOf = (store: Store, root: TaskId): TaskId | undefined => {
  const parent = store.pipelines.get(root)?.parent_task ?? null;
  return parent === null ? undefined : store.tasks.get(parent)?.root;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class Scheduler {
  readonly #d: SchedulerDeps;
  readonly #plan: (i: SchedInput) => Decision;
  readonly #ledger: LedgerRepo;
  #state: SchedulerState = 'running';
  #begun = false;
  #started = false;
  #closed = false;
  #timer: TimerHandle | undefined;
  readonly #offs: (() => void)[] = [];
  /** The tick loop in flight, if any; #again asks it for one more tick. */
  #loop: Promise<void> | undefined;
  #again = false;
  /** While the tick's own refresh() is pending: its 'change' is no kick (T2). */
  #refreshing = false;
  /** Hold, release, stop and requeue calls in flight (close() and idle() wait for them). */
  readonly #pending = new Set<Promise<unknown>>();
  /** Script acts in flight (idle() waits for them, close() does not). */
  readonly #acts = new Set<Promise<unknown>>();
  /** The tasks whose act is in flight: one run per task at a time. */
  readonly #actTasks = new Set<TaskId>();
  /** Acts that settled with nothing delivered, by task: run again at `due` (#runAct). In memory: a restart re-runs them (G386). */
  readonly #stalled = new Map<TaskId, { name: string; due: number; delay: number }>();
  readonly #tracked = new Map<number, Tracked>();
  #turn: Turn = null;
  /** I3: the last non-null maxParallel seen per model. */
  readonly #maxParallel = new Map<string, number>();
  /** W1: the last wait message raised per (account, top-level root), while the plans keep giving that pipeline one. */
  readonly #lastWait = new Map<string, string>();
  /** Why a task's last start (before `started`) failed: its state_reason while it waits to be launched again. */
  readonly #startFailures = new Map<TaskId, string>();

  constructor(d: SchedulerDeps) {
    this.#d = d;
    this.#plan = d.plan ?? realPlan;
    this.#ledger = new LedgerRepo(d.store);
  }

  /**
   * Rule S, after the engine's resumeEffects(): replacements for the rows running at the restart (G59), assigned worker
   * tasks requeued (G386), running script acts run again (G386), the first tick, then the timer. Resolves once the
   * first tick has settled.
   */
  async start(): Promise<void> {
    if (this.#begun) return;
    this.#begun = true;
    const { store, engine, paths } = this.#d;
    try {
      await replaceAfterRestart({ store, engine, paths });
    } catch (err) {
      log('error', 'scheduler: replacing the attempts running at the restart failed', { err: errText(err) });
    }
    for (const t of store.tasks.inState('assigned')) {
      if (!isWorker(t)) continue;
      await this.#deliver({ kind: 'outage', task: t.id }, 'requeueing a task claimed before the restart');
    }
    if (this.#closed) return;
    this.#listen();
    this.#started = true;
    for (const t of store.tasks.inState('running')) {
      if (t.performer?.kind !== 'script') continue;
      const act = this.#d.scripts[t.performer.name];
      if (act === undefined) {
        log('warn', 'scheduler: a script act running at the restart has no runner; its task stays running', { task: t.id, script: t.performer.name });
        continue;
      }
      this.#runAct(t, t.performer.name, act);
    }
    this.kick();
    await this.#loop;
    if (!this.#closed) this.#timer = this.#d.clock.setInterval(() => this.kick(), SCHEDULER_TICK_MS);
  }

  /** The timer and listeners off, no tick after it; live jobs are left as they are (9b's shutdown). */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== undefined) this.#d.clock.clearInterval(this.#timer);
    this.#timer = undefined;
    for (const off of this.#offs.splice(0)) off();
    await this.#loop;
    await Promise.allSettled([...this.#pending]);
  }

  /** A tick soon (T1): now when none runs, else exactly one more after the one in flight. */
  kick(): void {
    if (!this.#started || this.#closed) return;
    if (this.#loop !== undefined) {
      this.#again = true;
      return;
    }
    this.#loop = this.#ticks();
  }

  /** Resolves once no tick runs or is due and everything a tick started has settled (T1). */
  async idle(): Promise<void> {
    for (;;) {
      const waits = [...this.#pending, ...this.#acts];
      if (this.#loop !== undefined) waits.push(this.#loop);
      if (waits.length > 0) {
        await Promise.allSettled(waits);
        continue;
      }
      await new Promise<void>((r) => setImmediate(r));   // a callback queued as the last one settled
      if (this.#loop === undefined && this.#pending.size === 0 && this.#acts.size === 0) return;
    }
  }

  /** P1: every local job held without its lease, no local launch; a stopped loop stays stopped. */
  pause(): void {
    if (this.#state !== 'stopped') this.#state = 'paused';
    this.kick();
  }

  /** P1, P2: launches again; the plan releases the held jobs, and a stop's requeued tasks launch as replacements. */
  resume(): void {
    this.#state = 'running';
    this.kick();
  }

  /** P2, D-P19(3): stops every live agent, local or Anthropic, with a handoff, then requeues its task; answers how many
   *  it began stopping. */
  stop(): number {
    this.#state = 'stopped';
    let n = 0;
    for (const tr of this.#tracked.values()) {
      if (tr.stopping || tr.handle.state() === 'ended') continue;
      this.#fleetStop(tr);
      n++;
    }
    return n;
  }

  state(): SchedulerState {
    return this.#state;
  }

  // -------------------------------------------------------------------------------------------
  // Triggers

  #listen(): void {
    const kick = (): void => this.kick();
    const change = (): void => {
      if (!this.#refreshing) this.kick();
    };
    const swap = (row: SwapRow): void => {
      if (this.#closed) return;
      try {
        const now = this.#d.store.endpoints.swap(row.id) ?? row;
        this.#fillSwap(now, now.ended_at ?? this.#d.clock.now());
      } catch (err) {
        log('error', 'scheduler: filling an ended swap\'s held and waiting attempts failed', { swap: row.id, err: errText(err) });
      }
      this.kick();
    };
    const { monitor, leases } = this.#d;
    monitor.on('change', change);
    monitor.on('swap', swap);
    this.#offs.push(() => { monitor.off('change', change); monitor.off('swap', swap); });
    for (const e of POOL_EVENTS) {
      leases.on(e, kick);
      this.#offs.push(() => leases.off(e, kick));
    }
  }

  async #ticks(): Promise<void> {
    try {
      do {
        this.#again = false;
        try {
          await this.#tick();
        } catch (err) {
          log('error', 'scheduler: a tick failed', { err: errText(err) });
        }
      } while (this.#again && !this.#closed);
    } finally {
      this.#loop = undefined;
    }
  }

  // -------------------------------------------------------------------------------------------
  // The tick (T3)

  async #tick(): Promise<void> {
    const { store, engine, monitor } = this.#d;
    const cfg = this.#d.config();
    const now = this.#d.clock.now();
    try {
      engine.promote();
    } catch (err) {
      log('error', 'scheduler: promote failed', { err: errText(err) });
    }
    await this.#steer();
    const work = this.#work(cfg);
    const running = this.#running(now);
    let view: EndpointView;
    if (work.local.length > 0 || running.some((x) => x.state === 'held')) {
      this.#refreshing = true;
      try {
        view = await monitor.refresh();
      } catch (err) {
        log('warn', 'scheduler: refreshing the router view failed; planning on the last one', { err: errText(err) });
        view = monitor.view();
      } finally {
        this.#refreshing = false;
      }
    } else {
      view = monitor.view();
    }
    const models = this.#models(view);
    const facts = this.#d.leases.facts();
    const d = this.#plan({
      now, ready: work.local, running, models, wanted: facts.wanted, leaseHeldSince: facts.leaseHeldSince,
      paused: this.#state !== 'running', down: monitor.canLaunch() ? new Set() : new Set([LOCAL]), policy: cfg.policy,
      accounts: accountsOf(cfg), turn: this.#turn, maxTotal: maxTotalOf(cfg), loadMs: this.#loadMs(cfg, models),
      p95RequestMs: p95RequestMs(store, now),
    });
    this.#turn = d.turn;
    this.#holds(d.hold);
    this.#releases(d.release, now);
    this.#pauseAnthropic(now);
    await Promise.all(d.launch.map((id) => this.#launchLocal(id, cfg)));
    this.#raiseWaits(d.waitMessages, cfg);
    for (const row of store.endpoints.openSwaps(LOCAL)) this.#fillSwap(row, now);
    this.#resolveMcpIssues(cfg);
    await this.#launchAnthropic(work.anthropic);
    this.#startActs(work.acts);
    this.#retryDue(now);
  }

  /** T3: every ready task waiting on a steering choice has it made now, before the plan groups it (G390). */
  async #steer(): Promise<void> {
    for (const t of this.#d.store.tasks.ready()) {
      if (!isRecord(t.notes) || !Array.isArray(t.notes[STEER_KEY])) continue;
      try {
        await this.#d.engine.prepareClaim(t.id);
      } catch (err) {
        log('error', 'scheduler: a steering choice failed; the task cannot be claimed until it is made', { task: t.id, err: errText(err) });
      }
    }
  }

  /** I1: the ready tasks by who runs them; a task that nothing can run gets the reason in its state_reason. */
  #work(cfg: FleetConfig): Work {
    const { store } = this.#d;
    const out: Work = { local: [], anthropic: [], acts: [] };
    for (const t of store.tasks.ready()) {
      const p = t.performer;
      // G423, D-P14(3): nothing runs past its unmet dependencies. A script act (script:build) and a type that runs
      // code depend on the root's bootstrap, so wait out its ask; a read-only type does not (needsBootstrap).
      const waiting = store.asks.pendingFor(t.root, BOOTSTRAP_TOOL);
      if (p?.kind === 'script') {
        // A card's acts also wait out its spec's ask: integrate merges into the spec worktree (and requeues itself
        // while that bootstrap waits, so without this hold it would run again every tick).
        const parent = parentRootOf(store, t.root);
        const held = waiting ?? (parent === undefined ? undefined : store.asks.pendingFor(parent, BOOTSTRAP_TOOL));
        if (held !== undefined) this.#reason(t, `waits for approval of bootstrap ask ${held.id}`);
        else out.acts.push(t);
        continue;
      }
      const name = typeNameOf(p);
      if (name === undefined) continue;
      const type = cfg.agents.get(name);
      if (waiting !== undefined && (type === undefined || needsBootstrap(type))) {
        this.#reason(t, `waits for approval of bootstrap ask ${waiting.id}`);
        continue;
      }
      this.#startFailed(t.id, t);
      if (type === undefined) {
        this.#reason(t, `no agent type ${name} in the config`);
        continue;
      }
      if (p?.kind === 'judge' && !type.tools.includes('fleet_verdict')) {   // D-P19(2): on either backend
        this.#reason(t, JUDGE_NO_VERDICT);
        continue;
      }
      if (type.backend === 'claude') {
        out.anthropic.push({ task: t, type });
        continue;
      }
      const model = type.profile === undefined ? undefined : cfg.esaProfiles[type.profile]?.model;
      const account = store.pipelines.get(t.root)?.account;
      if (model === undefined || account === undefined) {
        log('error', 'scheduler: a ready local task has no model or no pipeline; skipped', { task: t.id, type: name, profile: type.profile });
        continue;
      }
      const since = store.tasks.events(t.id).filter((e) => e.to === 'ready').at(-1)?.at ?? t.updated_at;
      out.local.push({ task: t.id, root: t.root, model, account, priority: t.priority, since });
    }
    return out;
  }

  /** I2: this loop's live local handles on running rows of live tasks; a held one whose row or task ended is stopped (H2). */
  #running(now: number): RunningItem[] {
    const { store, leases } = this.#d;
    const out: RunningItem[] = [];
    for (const [id, tr] of this.#tracked) {
      let state = tr.handle.state();
      if (state === 'ended') {
        this.#tracked.delete(id);
        continue;
      }
      if (!tr.local || tr.stopping) continue;
      const row = store.attempts.get(id);
      const task = store.tasks.get(tr.task);
      if (row === undefined || task === undefined || row.state !== 'running' || TERMINAL.has(task.state)) {
        // A held job is never released once its attempt is over: it is stopped instead (§5). A running one is ending
        // on its own (a result) or through the engine's stop effect.
        if (state === 'held') this.#stopEnded(tr);
        continue;
      }
      let since = tr.since;
      if (state === 'held') {
        tr.heldSeen ??= now;
        since = tr.heldSeen;
      } else {
        tr.heldSeen = null;
        if (state === 'running' && leases.waiting(row.model) !== null) state = 'waiting';
      }
      const lastRequest = this.#ledger.lastStarted(id, 'request');
      out.push({
        attempt: id, task: tr.task, root: task.root, model: row.model, account: row.account, priority: task.priority,
        state, since, lastActive: lastRequest ?? row.started_at,
      });
    }
    return out;
  }

  /** I3: a model loading or not yet resident keeps the last maxParallel seen for it; a ready one with none stays null. */
  #models(view: EndpointView): ModelView[] {
    return Object.values(view.models).map((m) => {
      if (m.maxParallel !== null) {
        this.#maxParallel.set(m.id, m.maxParallel);
        return m;
      }
      const known = this.#maxParallel.get(m.id);
      return known !== undefined && (m.state === 'loading' || !m.resident) ? { ...m, maxParallel: known } : m;
    });
  }

  /** I4: load_ms_ewma of the configured and observed models that have one. */
  #loadMs(cfg: FleetConfig, models: ModelView[]): Record<string, number> {
    const out: Record<string, number> = {};
    const ids = new Set([...Object.keys(cfg.endpoints[LOCAL].models), ...models.map((m) => m.id)]);
    for (const id of ids) {
      const ms = this.#d.store.endpoints.modelStats(id)?.load_ms_ewma;
      if (typeof ms === 'number') out[id] = ms;
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Holds and releases (H1)

  /** A local handle the plan may act on: tracked, not being stopped. */
  #planned(attempt: number): Tracked | undefined {
    const tr = this.#tracked.get(attempt);
    return tr !== undefined && tr.local && !tr.stopping ? tr : undefined;
  }

  #holds(holds: Decision['hold']): void {
    for (const h of holds) {
      const tr = this.#planned(h.attempt);
      if (tr === undefined || tr.holdSent) continue;   // ESA says held only at its `held` event (B5)
      tr.holdSent = true;
      tr.releaseSent = false;
      this.#track(tr.handle.hold({ keepLease: h.keepLease }).catch((err: unknown) => {
        tr.holdSent = false;
        log('error', 'scheduler: holding a job failed', { attempt: tr.attempt, err: errText(err) });
      }));
    }
  }

  #releases(releases: number[], now: number): void {
    for (const a of releases) {
      const tr = this.#planned(a);
      if (tr === undefined || tr.releaseSent) continue;
      tr.releaseSent = true;
      tr.holdSent = false;
      tr.since = now;
      this.#track(tr.handle.release().catch((err: unknown) => {
        tr.releaseSent = false;
        log('error', 'scheduler: releasing a job failed', { attempt: tr.attempt, err: errText(err) });
      }));
    }
  }

  /**
   * D-P19(3): a pause holds every live Anthropic agent too (the plan holds the local ones), and resume releases what
   * this loop held. An agent being stopped is the stop's.
   */
  #pauseAnthropic(now: number): void {
    for (const tr of this.#tracked.values()) {
      if (tr.local || tr.stopping || tr.handle.state() === 'ended') continue;
      if (this.#state === 'paused' && !tr.holdSent) {
        tr.holdSent = true;
        tr.releaseSent = false;
        this.#track(tr.handle.hold({ keepLease: false }).catch((err: unknown) => {
          tr.holdSent = false;
          log('error', 'scheduler: holding an Anthropic agent for the pause failed', { attempt: tr.attempt, err: errText(err) });
        }));
      } else if (this.#state === 'running' && tr.holdSent && !tr.releaseSent) {
        tr.releaseSent = true;
        tr.holdSent = false;
        tr.since = now;
        this.#track(tr.handle.release().catch((err: unknown) => {
          tr.releaseSent = false;
          tr.holdSent = true;
          log('error', 'scheduler: releasing an Anthropic agent after the pause failed', { attempt: tr.attempt, err: errText(err) });
        }));
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Launches (L, A)

  async #launchLocal(id: TaskId, cfg: FleetConfig): Promise<void> {
    const t = this.#d.store.tasks.get(id);
    const name = typeNameOf(t?.performer ?? null);
    if (t === undefined || t.state !== 'ready' || name === undefined) return;   // L3: no longer ready
    const type = cfg.agents.get(name);
    const model = type?.profile === undefined ? undefined : cfg.esaProfiles[type.profile]?.model;
    const pipeline = this.#d.store.pipelines.get(t.root);
    if (type === undefined || model === undefined || pipeline === undefined) {
      log('error', 'scheduler: the plan launches a task with no local model or no pipeline; skipped', { task: id });
      return;
    }
    await this.#launch({ task: t, type, pipeline, endpoint: LOCAL, model, backend: this.#d.esa, local: true });
  }

  /** B6: under --dev, ScriptedBackend for a node its scripted file lists (or a present but bad file); else A, B1:
   *  ClaudeBackend for an account with a token, else ScriptedBackend under --dev, else the no-token reason;
   *  outside the plan; never while stopped (G383). */
  async #launchAnthropic(work: Work['anthropic']): Promise<void> {
    const { claude, store } = this.#d;
    const scripted = this.#d.dev ? this.#d.scripted : undefined;
    const launches: Promise<void>[] = [];
    for (const { task, type } of work) {
      let refused: string | undefined;
      const pipeline = store.pipelines.get(task.root);
      if (type.model === undefined || pipeline === undefined) {
        log('error', 'scheduler: an Anthropic-typed task has no model or no pipeline; skipped', { task: task.id, type: type.name });
        continue;
      }
      const account = pipeline.account;
      let backend: AgentBackend;
      if (scripted !== undefined && scriptedListsNode(this.#d.paths.configDir, type.name, task.node)) {
        // B6 (3a, G470, G501, G511): a scripted file for the node wins over every token-path check.
        if (this.#state !== 'running') continue;
        backend = scripted;
      } else if (claude !== undefined && this.#hasToken(claude, account)) {
        if (Array.isArray(type.mcp) && type.mcp.length > 0) {
          // G457: ClaudeBackend refuses it at every launch; it waits here instead, using no attempt.
          const why = mcpRefusal(type.name);
          this.#reason(task, why);
          this.#issueOnce(`anthropic-mcp:${type.name}`, 'anthropic-mcp', `agent type ${type.name} cannot run: it declares MCP servers`,
            `${why}. Its tasks wait \`ready\` until the type drops \`mcp\` or fleetd writes MCP config.`);
          continue;
        }
        const down = this.#down(account);
        if (down !== undefined) {
          this.#reason(task, down);
          continue;
        }
        if (this.#state !== 'running') continue;   // D-P19(3): no Anthropic launch under a pause either
        const can = this.#canStart(account);
        if (!can.ok) {
          this.#reason(task, can.reason);
          continue;
        }
        backend = claude;
      } else if (claude !== undefined && (refused = this.#tokenRefused(account)) !== undefined) {
        this.#reason(task, refused);   // a present file fleetd will not use: fixed by the person, never scripted
        continue;
      } else if (scripted !== undefined) {
        if (this.#state !== 'running') continue;
        backend = scripted;
      } else {
        this.#reason(task, noTokenReason(account));
        continue;
      }
      launches.push(this.#launch({ task, type, pipeline, endpoint: ANTHROPIC, model: type.model, backend, local: false }));
    }
    await Promise.all(launches);
  }

  #hasToken(claude: NonNullable<SchedulerDeps['claude']>, account: AccountName): boolean {
    try {
      return claude.hasToken(account);
    } catch (err) {
      log('error', 'scheduler: checking an account\'s token failed', { account, err: errText(err) });
      return false;
    }
  }

  #tokenRefused(account: AccountName): string | undefined {
    try {
      return this.#d.tokenRefused?.(account);
    } catch (err) {
      log('error', 'scheduler: checking an account\'s token file failed', { account, err: errText(err) });
      return undefined;
    }
  }

  #down(account: AccountName): string | undefined {
    try {
      return this.#d.anthropicDown?.(account);
    } catch (err) {
      log('error', 'scheduler: reading an account\'s down state failed; its launches wait', { account, err: errText(err) });
      return `Anthropic account ${account}: its down state could not be read`;
    }
  }

  /** G460: canStart once for a launch it would start; a refusal with no clear time is the engineer's cap issue (B4). */
  #canStart(account: AccountName): { ok: true } | { ok: false; reason: string } {
    const meter = this.#d.meter;
    if (meter === undefined) return { ok: true };
    let can: ReturnType<NonNullable<SchedulerDeps['meter']>['canStart']>;
    try {
      can = meter.canStart(account);
    } catch (err) {
      log('error', 'scheduler: the meter\'s canStart failed; the launch waits', { account, err: errText(err) });
      return { ok: false, reason: `Anthropic account ${account}: its usage could not be read` };
    }
    try {
      // An account with no Anthropic config is refused by the meter (fail closed): a config fix, not a cap.
      const configured = this.#d.config().accounts.get(account)?.anthropic != null;
      if (!can.ok && can.until === undefined && configured) this.#capIssue(account, can.reason);
      else if (can.ok) this.#capCleared(account);
    } catch (err) {
      log('error', 'scheduler: the hard-cap issue could not be updated', { account, err: errText(err) });
    }
    return can;
  }

  #capIssue(account: AccountName, reason: string): void {
    this.#issueOnce(capKey(account), 'anthropic-cap', `Anthropic account ${account} is at a hard cap with no clear time`,
      `${reason}. No new Anthropic agent starts for ${account} until a later rate event or a restart of fleetd (G460).`);
  }

  /** The engineer's issue under `key`, unless one is open already (raised once, not at every tick). */
  #issueOnce(key: string, kind: string, title: string, text: string): void {
    try {
      const engineer = engineerOf(this.#d.config());
      if (engineer === undefined) return;
      if (this.#d.store.issues.open(engineer).some((i) => i.standalone_key === key)) return;
      this.#d.store.issues.raise({ account: engineer, kind, standalone_key: key, title, text });
    } catch (err) {
      log('error', 'scheduler: raising an engineer issue failed', { key, err: errText(err) });
    }
  }

  /** G499: an open `anthropic-mcp:<type>` issue whose type no longer declares `mcp` (or is gone) resolves. */
  #resolveMcpIssues(cfg: FleetConfig): void {
    try {
      const engineer = engineerOf(cfg);
      if (engineer === undefined) return;
      for (const i of this.#d.store.issues.open(engineer)) {
        const key = i.standalone_key ?? '';
        if (!key.startsWith('anthropic-mcp:')) continue;
        const mcp = cfg.agents.get(key.slice('anthropic-mcp:'.length))?.mcp;
        if (!Array.isArray(mcp) || mcp.length === 0) this.#d.store.issues.resolve(i.id);
      }
    } catch (err) {
      log('error', 'scheduler: resolving anthropic-mcp issues failed', { err: errText(err) });
    }
  }

  #capCleared(account: AccountName): void {
    const engineer = engineerOf(this.#d.config());
    if (engineer === undefined) return;
    const key = capKey(account);
    for (const i of this.#d.store.issues.open(engineer)) if (i.standalone_key === key) this.#d.store.issues.resolve(i.id);
  }

  /** L1–L3. Never rejects. */
  async #launch(l: Launch): Promise<void> {
    const { store, engine } = this.#d;
    const id = l.task.id;
    let claim: { attempt: number; replacement: boolean };
    try {
      claim = engine.claim(id);
    } catch (err) {
      log('warn', 'scheduler: claim refused; nothing launched', { task: id, err: errText(err) });
      return;
    }
    let attemptId: number;
    let handoff: string | undefined;
    try {
      if (claim.replacement) {
        ({ attemptId, handoff } = replacementFor(store, id));
      } else {
        attemptId = store.attempts.start({
          task: id, endpoint: l.endpoint, model: l.model, account: l.pipeline.account,
          agent_type_def: l.type, template_def: l.pipeline.template_def,
        });
      }
      await engine.handle({ kind: 'started', task: id, attempt: claim.attempt });
    } catch (err) {
      log('error', 'scheduler: starting a claimed task failed; requeued with no attempt used', { task: id, err: errText(err) });
      this.#startFailures.set(id, `its last start failed: ${errText(err)}`);
      await this.#deliver({ kind: 'outage', task: id }, 'requeueing a task whose start failed');
      this.#startFailed(id);
      return;
    }
    this.#startFailures.delete(id);
    let handle: AttemptHandle;
    let spec: LaunchSpec;
    try {
      const row = store.tasks.get(id);
      if (row === undefined) throw new Error(`task ${id} is gone`);
      spec = await this.#d.launchSpec({
        task: row, type: l.type, account: l.pipeline.account, attemptId, attemptN: claim.attempt,
        replacement: claim.replacement, ...(handoff !== undefined ? { handoff } : {}),
      });
      handle = await l.backend.launch(spec);
    } catch (err) {
      // L2: no kick here; the failure's requeue waits for the next event or the timer.
      const tokenRefused = err instanceof ClaudeLaunchError && (err.code === 'no-token' || err.code === 'token-file');
      // G423: a bootstrap ask waiting on a person defers the launch like an outage (no attempt used); #work skips the root.
      const outage = tokenRefused || err instanceof BootstrapPending || (err instanceof EsaLaunchError && (err.class === 'router' || err.class === 'auth'));
      if (err instanceof ClaudeLaunchError && err.code === 'token-file') {
        // B2 (G468): a present file with bad content: the account down auth-style until the file changes, no relaunch.
        try {
          this.#d.reportDown?.(err.account, { kind: 'auth', reason: err.message });
        } catch (e) {
          log('error', 'scheduler: putting an account down failed', { account: err.account, err: errText(e) });
        }
      }
      log(outage ? 'warn' : 'error', outage ? 'scheduler: the launch met an outage; no attempt used' : 'scheduler: the launch failed; the attempt fails (harness)',
        { task: id, attempt: attemptId, err: errText(err) });
      const why = err instanceof BootstrapPending ? { reason: waitingOnAsk(err.ask) } : tokenRefused ? { reason: `account ${(err as ClaudeLaunchError).account} has no usable token` } : {};
      await this.#deliver(outage ? { kind: 'outage', task: id, ...why } : { kind: 'attempt-failed', task: id, failure: 'harness' }, 'ending a failed launch');
      if (!outage) {
        try { store.attempts.setError(attemptId, errText(err)); } catch (e) { log('warn', 'scheduler: recording a launch error failed', { attempt: attemptId, err: errText(e) }); }
      }
      return;
    }
    try {
      this.#d.onLaunched?.(spec, handle, l.backend.kind);
    } catch (err) {
      log('error', 'scheduler: onLaunched threw', { task: id, attempt: attemptId, err: errText(err) });
    }
    const tr: Tracked = {
      handle, attempt: attemptId, task: id, local: l.local, since: this.#d.clock.now(), heldSeen: null,
      holdSent: false, releaseSent: false, stopping: false,
    };
    this.#tracked.set(attemptId, tr);
    const row = store.attempts.get(attemptId);
    const task = store.tasks.get(id);
    if (row?.state !== 'running' || task === undefined || TERMINAL.has(task.state)) {
      this.#stopEnded(tr);   // L3: cancelled while the launch was pending
      return;
    }
    if (this.#state === 'stopped') this.#fleetStop(tr);   // a /fleet stop came while it launched
  }

  // -------------------------------------------------------------------------------------------
  // Stops (H2, L3, P2)

  #stopDeps(resident: (model: string) => boolean): StopDeps {
    return { store: this.#d.store, resident };
  }

  /**
   * R6 for /fleet stop: a model turn only on a model that is resident, has no lease wait and no swap open, so the
   * handoff turn neither waits on the GPU nor meets a load (G411: the last view's residency; stop() cannot refresh).
   */
  #resident(model: string): boolean {
    const { monitor, leases, store } = this.#d;
    return monitor.view().models[model]?.resident === true && leases.waiting(model) === null
      && store.endpoints.openSwaps(LOCAL).length === 0;
  }

  /** A job whose attempt is over: the session-file handoff, never a model turn (G294); nothing requeued. */
  #stopEnded(tr: Tracked): void {
    tr.stopping = true;
    this.#track(stopAttempt(this.#stopDeps(() => false), tr.handle).catch((err: unknown) => {
      tr.stopping = false;   // a held one is stopped again at the next tick (H2)
      log('error', 'scheduler: stopping a job whose attempt has ended failed', { attempt: tr.attempt, err: errText(err) });
    }));
  }

  /** P2: stop with a handoff ('model' on a resident model, R6), then requeue the task with no attempt used (G384). */
  #fleetStop(tr: Tracked): void {
    tr.stopping = true;
    this.#track((async () => {
      try {
        // An Anthropic agent writes its handoff with no GPU, so always a model turn (G444); a local one per R6.
        await stopAttempt(this.#stopDeps((m) => !tr.local || this.#resident(m)), tr.handle);
      } catch (err) {
        tr.stopping = false;   // the job may still be running: nothing requeued, and a later stop may try again
        log('error', 'scheduler: a /fleet stop of a job failed; its task is not requeued', { attempt: tr.attempt, err: errText(err) });
        return;
      }
      if (this.#closed) return;
      const row = this.#d.store.attempts.get(tr.attempt);
      const task = this.#d.store.tasks.get(tr.task);
      if (row?.state !== 'running' || task === undefined || !LIVE_STATES.has(task.state)) return;   // it ended meanwhile
      await this.#deliver({ kind: 'outage', task: tr.task }, 'requeueing a task after /fleet stop');
    })());
  }

  // -------------------------------------------------------------------------------------------
  // Script acts (X)

  /** X: claim → started → the act, for each ready script-performed task with a runner; never while stopped (G383). */
  #startActs(acts: TaskRow[]): void {
    for (const t of acts) {
      if (t.performer?.kind !== 'script') continue;
      const name = t.performer.name;
      const act = this.#d.scripts[name];
      if (act === undefined) {
        this.#reason(t, `no runner for script:${name}`);
        continue;
      }
      // Before the claim: an act that requeued its task (an outage) may not have settled yet, and a claim the guard in
      // #runAct then refused would leave the task assigned with no act.
      if (this.#state === 'stopped' || this.#actTasks.has(t.id)) continue;
      this.#claimAct(t, name, act);
    }
  }

  #claimAct(t: TaskRow, name: string, act: ScriptAct): void {
    const { engine, store } = this.#d;
    let attempt: number;
    try {
      attempt = engine.claim(t.id).attempt;
    } catch (err) {
      log('warn', 'scheduler: claim refused; the act does not run', { task: t.id, script: name, err: errText(err) });
      return;
    }
    // `started` is awaited inside the act's own promise: the tick does not wait on acts.
    this.#runAct(t, name, act, async () => {
      try {
        await engine.handle({ kind: 'started', task: t.id, attempt });
      } catch (err) {
        log('error', 'scheduler: starting a script act failed; requeued', { task: t.id, script: name, err: errText(err) });
        await this.#deliver({ kind: 'outage', task: t.id }, 'requeueing a script act whose start failed');
        return undefined;
      }
      return store.tasks.get(t.id);
    });
  }

  /**
   * Runs the act once, delivering its event. An act that settles with no event (an engineer's issue raised, G370), throws
   * (G387) or whose event the engine refuses leaves its task running and is stalled: run again after a backoff, and at
   * once on retryStalled() (a person answered, approved, resolved or edited config). A re-run is idempotent (G412).
   */
  #runAct(t: TaskRow, name: string, act: ScriptAct, before?: () => Promise<TaskRow | undefined>): void {
    if (this.#actTasks.has(t.id)) return;
    this.#actTasks.add(t.id);
    const p = (async () => {
      const row = before === undefined ? t : await before();
      if (row === undefined) return;
      let ev: EngineEvent | null;
      try {
        ev = await act(row);
      } catch (err) {
        this.#stall(t.id, name, `threw: ${errText(err)}`);
        return;
      }
      if (ev === null) {
        this.#stall(t.id, name, 'has no event to deliver');
        return;
      }
      if (this.#closed) {
        log('warn', `scheduler: script:${name} settled after close; not delivered (the next start runs it again)`, { task: t.id });
        return;
      }
      if (await this.#deliver(ev, `delivering script:${name}'s event`)) {
        this.#stalled.delete(t.id);
        this.kick();
      } else {
        this.#stall(t.id, name, 'its event was refused');
      }
    })();
    this.#acts.add(p);
    void p.finally(() => { this.#acts.delete(p); this.#actTasks.delete(t.id); });
  }

  // -------------------------------------------------------------------------------------------
  // Wait messages (W1) and the swap log (SW)

  /** One wait issue event per (account, top-level pipeline), and only when what it says changed. */
  #raiseWaits(messages: WaitMessage[], cfg: FleetConfig): void {
    const { store } = this.#d;
    const chosen = new Map<string, { m: WaitMessage; issue: ReturnType<typeof waitIssue> }>();
    for (const m of messages) {
      let issue: ReturnType<typeof waitIssue>;
      try {
        issue = waitIssue(m, { store, config: cfg });
      } catch (err) {
        log('error', 'scheduler: building a wait message failed', { account: m.account, root: m.root, err: errText(err) });
        continue;
      }
      const key = `${issue.account}\u0000${issue.root}`;
      const had = chosen.get(key);
      if (had === undefined || WAIT_RANK[m.kind] < WAIT_RANK[had.m.kind]) chosen.set(key, { m, issue });   // P12's order
    }
    // A pipeline the plan gives no message ends its episode: the same text raises again when contention returns.
    for (const key of this.#lastWait.keys()) if (!chosen.has(key)) this.#lastWait.delete(key);
    for (const [key, { m, issue }] of chosen) {
      // The rendered text, not `by` (G58 ruling): a 'yield' or 'starting' by moves with now; a held one shows HH:MM.
      const said = `${m.kind}\u0000${m.holder}\u0000${issue.text}`;
      if (this.#lastWait.get(key) === said) continue;
      try {
        store.issues.raise(issue);
        this.#lastWait.set(key, said);
      } catch (err) {
        log('error', 'scheduler: raising a wait issue failed', { account: issue.account, root: issue.root, err: errText(err) });
      }
    }
  }

  /** SW: the attempts held and waiting while the swap was open, ascending, from the ledger's spans. */
  #fillSwap(row: SwapRow, to: number): void {
    const ids = (kind: LedgerKind): number[] =>
      [...new Set(this.#ledger.overlapping(row.started_at, to, [kind]).map((x) => x.attempt))].sort((a, b) => a - b);
    try {
      this.#d.store.endpoints.setSwapAttempts(row.id, ids('hold'), ids('lease-wait'));
    } catch (err) {
      log('error', 'scheduler: filling a swap\'s held and waiting attempts failed', { swap: row.id, err: errText(err) });
    }
  }

  // -------------------------------------------------------------------------------------------
  // Helpers

  #track(p: Promise<unknown>): void {
    this.#pending.add(p);
    void p.finally(() => this.#pending.delete(p));
  }

  /** An engine event that must not fail the caller; true when it was taken. */
  #stall(task: TaskId, name: string, why: string): void {
    const prior = this.#stalled.get(task);
    const delay = prior === undefined ? STALL_MIN_MS : Math.min(prior.delay * 2, STALL_MAX_MS);
    this.#stalled.set(task, { name, due: this.#d.clock.now() + delay, delay });
    log('warn', `scheduler: script:${name} ${why}; its task stays running and the act runs again in ${Math.round(delay / 1000)} s`, { task });
  }

  /** The stalled acts that are due, while their task still runs the same script (a cancel ends the entry). */
  #retryDue(now: number): void {
    for (const [id, s] of this.#stalled) {
      const row = this.#d.store.tasks.get(id);
      const act = this.#d.scripts[s.name];
      if (row?.state !== 'running' || row.performer?.kind !== 'script' || row.performer.name !== s.name || act === undefined) {
        this.#stalled.delete(id);
        continue;
      }
      if (s.due <= now && this.#state !== 'stopped') this.#runAct(row, s.name, act);
    }
  }

  /** Every stalled act due now, then a tick: what it waited on may have changed. */
  retryStalled(): void {
    for (const s of this.#stalled.values()) s.due = 0;
    this.kick();
  }

  async #deliver(ev: EngineEvent, what: string): Promise<boolean> {
    try {
      await this.#d.engine.handle(ev);
      return true;
    } catch (err) {
      log('error', `scheduler: ${what} failed`, { event: ev.kind, err: errText(err) });
      return false;
    }
  }

  /** A task whose last start failed says so in its state_reason until a start succeeds (a transition clears it). */
  #startFailed(id: TaskId, t?: TaskRow): void {
    const why = this.#startFailures.get(id);
    if (why === undefined) return;
    const row = t ?? this.#d.store.tasks.get(id);
    // A task gone or ended keeps no entry (the map would otherwise grow by every task whose start failed).
    if (row === undefined || TERMINAL.has(row.state)) { this.#startFailures.delete(id); return; }
    this.#reason(row, why);
  }

  /** A ready task nothing can run says why in its state_reason (written only when it changes). */
  #reason(t: TaskRow, reason: string): void {
    if (t.state_reason === reason) return;
    try {
      this.#d.store.tasks.update(t.id, { state_reason: reason });
    } catch (err) {
      log('error', 'scheduler: writing a task\'s state_reason failed', { task: t.id, err: errText(err) });
    }
  }
}

const capKey = (account: AccountName): string => `anthropic-cap:${account}`;

function accountsOf(cfg: FleetConfig): Record<AccountName, WaitClass> {
  const out: Record<AccountName, WaitClass> = {};
  for (const [name, a] of cfg.accounts) out[name] = a.wait_class;
  return out;
}

function maxTotalOf(cfg: FleetConfig): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, m] of Object.entries(cfg.endpoints[LOCAL].models)) if (m.max_total !== undefined) out[id] = m.max_total;
  return out;
}
