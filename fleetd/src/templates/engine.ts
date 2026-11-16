// The template engine (STEP-1-PLAN.md §2.4, §3 4c, 4d; DESIGN §4 Templates, States, Routing,
// Merge, Integrate, Revisions, Escalation, §3 Accounts, §5 lever 3, §10 fleet_assign; G4, G5,
// G15, G19, G20, G21, G22, G25, G29, G34, G35). The rules are pinned in the headers of
// test/templates/engine.test.ts (4c) and test/templates/{routing,ladder,delta}.test.ts (4d).
//
// Shape (§2.4 "Plans and effects"): every public mutator runs one store.tx. Inside it, deciders
// (plain.ts, routing.ts, ladder.ts, delta.ts) turn an event into a Plan over a read-only View
// and #apply carries out its ops in order, writing each effect op to the outbox (an `effects` row,
// pending) in that transaction. After the commit, onAttemptEnded is called for every attempts row
// the transaction ended, then the effects are issued in order; an async effect's follow-up plan is
// applied in a transaction of its own when it resolves, and its failure escalates at fleetd
// (ruling 3). A throw inside the transaction rolls it back with its effect rows; an effect that
// fails after the commit is settled 'failed' and the commit stands. handle() and assign()
// never promote; promote() is the only queued → ready path, enters engine-run nodes (user,
// external, spawn, join, the user rung) itself and settles dep-failed tasks, to a fixpoint.
// assign() and promote() are synchronous and refuse async effects.
//
// The outbox (STEP-2-PLAN §2.4, §3 0b, G45; rules pinned in test/templates/outbox.test.ts): each
// issue first counts itself (tries + 1, durable, outside any transaction), then calls the port
// with the row id as its trailing `key`, the task row re-read by id. A sync effect is settled
// 'done' after the port returns, 'failed' when it throws, and never retried. An async effect is
// settled 'done' in the transaction that applies its follow-up (a follow-up that throws leaves it
// pending), 'failed' with its escalation in one transaction when it rejects (no escalation for a
// pipeline no longer open). resumeEffects() re-issues every pending row at start, in id order,
// with its same key; a row issued EFFECT_MAX_TRIES times already is settled 'failed' and escalated
// instead.
//
// Steering's chooseType (§5 lever 3, G25) is awaited outside the transaction: a transaction that
// meets a choice it has no answer for throws NeedsChoice and rolls back; the engine awaits the
// answer and runs the same transaction again with it (the store is unchanged, so the run repeats).

import type { FleetConfig, NodeDef, TemplateDef } from '../config/types.ts';
import { noCompletion } from '../policy/classify.ts';
import { TERMINAL, type AccountName, type AttemptFailure, type CitationGroup, type Decision, type Outcome,
  type ProjectKey, type RoundName, type Rung, type TaskId, type TaskState } from '../domain.ts';
import type { PipelineRow, Rounds } from '../store/pipelines.ts';
import type { EffectRow } from '../store/effects.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { latestDoneDeclaring, parseSpawnItems, resolveInputs } from './artifacts.ts';
import { CARRY_KEY, REQUIREMENTS_KEPT, planDelta, planDismissDefects, planRevision } from './delta.ts';
import { ESCALATION_NODE, QUESTION_NODE, cappedRung, supersedeTask, isRungNode, landingRung, planAnswer, planQuestion, planRungEntry,
  planRungEvent } from './ladder.ts';
import { planCancel, planEntry, type EntryFacts, type NodeCtx, type TemplateNodeCtx } from './plain.ts';
import { ASYNC_EFFECT_OPS, isEffectOp, NotRoutedYet, rungPerformer, type AppendFields, type EffectOp, type LadderRecord,
  type Op, type Plan, type SpawnOpItem, type View } from './plan.ts';
import type { Ports } from './ports.ts';
import { planAttemptFailed, planDepFailed, planJoinRelease, planNodeEvent, planOutage, planParked, planRetry,
  planWorkerEscalate, revisionHolds, revisionOpen, revisionPhase, steerDecision } from './routing.ts';
import { claim as claimTask, promote as promoteQueued } from './states.ts';
import { isEngineRun, isLiveWorker, nodeDef, performerOf, successor } from './walk.ts';

/** G21, D-P7: a reviser's notes say whether the spec stands (clarification), changes with the person's requirements and done
 *  criteria kept (spec-change), or the requirements or done criteria change (reqs-change: the person re-approves). */
export type VerdictNotes = string | { kind: 'clarification' | 'spec-change' | 'reqs-change'; text: string };

export type EngineEvent =
  | { kind: 'started'; task: TaskId; attempt: number }                                   // assigned → running
  | { kind: 'handoff'; task: TaskId; outcome: Outcome; review?: 'accept' | 'changes'; summary: string; citations: CitationGroup[] }
  | { kind: 'verdict'; task: TaskId; decision: Decision; target?: string; notes: VerdictNotes; revised?: CitationGroup[];
      carry_snapshot?: boolean; rollback_to?: string; user_only?: boolean; citations: CitationGroup[];
      /** dismiss-defects only: the labels of the kept defects dismissed (delta.ts planDismissDefects); absent = all. */
      defects?: string[] }
  | { kind: 'escalate'; task: TaskId; to?: 'fable' | 'user'; reason: string; citations: CitationGroup[] }   // fleet_escalate
  | { kind: 'question'; task: TaskId; question: string; citations: CitationGroup[] }                        // fleet_ask
  | { kind: 'answer'; question: number; answer: unknown; by: Rung }
  | { kind: 'parked'; task: TaskId; ask: number } | { kind: 'unparked'; task: TaskId; ask: number }
  | { kind: 'attempt-failed'; task: TaskId; failure: AttemptFailure; handoff?: unknown }
  | { kind: 'outage'; task: TaskId; reason?: string }                                    // no attempt used (§4 Escalation); reason defaults to an endpoint outage
  | { kind: 'script'; task: TaskId; ok: boolean; report?: string; conflict?: { groups: CitationGroup[] };
      /** merge's target-taken (G241): the spec branch changed after QA, so land and QA run again. */
      reland?: boolean }
  | { kind: 'user-check'; task: TaskId; decision: 'accept' | 'send-back' | 'dismiss-defects'; notes?: string; by: AccountName; defects?: string[] }
  | { kind: 'external'; task: TaskId; status: 'success' | 'failure' }
  | { kind: 'delta'; root: TaskId; delta: CardDelta; from?: TaskId /* the writer, whose card files are copied (3h) */ }
  | { kind: 'cancel'; task: TaskId } | { kind: 'retry'; task: TaskId; by?: AccountName };

/** §4 Revisions: the card writer's delta. `added[].deps` are existing card roots, `after` earlier added items. */
export interface CardDelta {
  kept: TaskId[]; revised: { root: TaskId; card: CitationGroup[] }[]; cancelled: TaskId[];
  added: { card: CitationGroup[]; deps?: TaskId[]; after?: number[] }[];
}

export interface AssignRequest {
  account: AccountName; project: ProjectKey | null; template?: string; task?: string /* agent type */;
  input: unknown; deps?: TaskId[]; priority?: number; judge?: 'project' | 'general'; max_attempts?: number;
  rounds?: Partial<Record<RoundName, number>>; active_ms?: number; created_by: string;
  /** 4b: the session id of the chat that assigned it (create_task); it gets the pipeline's digests first while live. */
  created_session?: string;
}

export interface EngineDeps {
  store: Store; config: () => FleetConfig; ports: Ports; clock: Clock;
  /** §5 lever 3: whether new starts of the account's pipelines are steered to local equivalents. */
  steering: (account: AccountName) => boolean;
  /** Called with the attempts row id, after the commit, wherever the engine ends an attempt row
   *  (the daemon wires it to PolicyGate.attemptEnded). */
  onAttemptEnded?: (attempt: number) => void;
}

/** An async effect's follow-up decided inside its own transaction; a throw there fails the effect. */
type FollowUp = (v: View) => Plan;

/** One transaction's working set: its config snapshot, effect rows (ids, queue order), ended attempt rows and steering answers. */
interface Tx { cfg: FleetConfig; fx: number[]; ended: number[]; allowAsync: boolean; choices: Map<string, string> }

/** How many times resumeEffects lets a pending effect be issued before it settles it 'failed' and escalates (ruling 4). */
export const EFFECT_MAX_TRIES = 3;

/** The per-pipeline task defaults, carried on the root container (max_attempts, budget, priority). */
interface TaskDefaults { max_attempts: number; budget_active_ms: number | null; priority: number }

/** A steering choice the transaction has no answer for yet (see the header). */
class NeedsChoice extends Error {
  readonly key: string;
  readonly candidates: string[];
  readonly row: TaskRow;
  readonly account: AccountName;
  constructor(key: string, candidates: string[], row: TaskRow, account: AccountName) {
    super(`steering: chooseType needed for ${key}`);
    this.key = key;
    this.candidates = candidates;
    this.row = row;
    this.account = account;
  }
}
const MAX_CHOICES = 8;

/** Where the ahead-of-time merge approval lives: a key of the root container's `notes` (G15). */
const AHEAD_KEY = 'merge_approved_ahead';

/** The node and template names of a direct `assign({ task: <type> })` (not pinned). */
const TASK_TEMPLATE = '@task';
const TASK_NODE = 'task';
const TASK_INPUT = 'input';

const CREATED_BY_FLEETD = 'fleetd';
/** A steering choice made in assign() or promote() waits here (the task's notes) for prepareClaim (8b's loop reads it). */
export const STEER_KEY = 'steer_choice';

export class TemplateEngine {
  readonly #store: Store;
  readonly #config: () => FleetConfig;
  readonly #ports: Ports;
  readonly #clock: Clock;
  readonly #steering: (account: AccountName) => boolean;
  readonly #onAttemptEnded: ((attempt: number) => void) | undefined;

  constructor(deps: EngineDeps) {
    this.#store = deps.store;
    this.#config = deps.config;
    this.#ports = deps.ports;
    this.#clock = deps.clock;
    this.#steering = deps.steering;
    this.#onAttemptEnded = deps.onAttemptEnded;
  }

  // ---------------------------------------------------------------------------------------------
  // Public API

  /** Create a pipeline (and an implicit spec parent, G5) from a request; returns the requested pipeline's root. */
  assign(req: AssignRequest): TaskId {
    return this.#runSync((tx) => {
      const def = this.#requestedDef(req, tx.cfg);
      const parent = def.parent ? this.#implicitParentDef(def, tx.cfg) : undefined;
      const defaults: TaskDefaults = {
        max_attempts: req.max_attempts ?? tx.cfg.policy.defaults.max_attempts,
        // G326: stored only when given; the budget's precedence is 7c's activeBudgetMs (explicit > type > policy).
        budget_active_ms: req.active_ms ?? null,
        priority: req.priority ?? tx.cfg.policy.defaults.priority,
      };
      const parentTask = parent ? this.#implicitParent(tx, req, parent.def, parent.spawn, defaults) : null;
      const root = this.#createPipeline(tx, {
        def, account: req.account, project: req.project, parent: parentTask, implicit: false, defaults,
        limits: roundLimits(tx.cfg, def, req.rounds), judge: req.judge ?? null, created_by: req.created_by,
        created_session: req.created_session, input: { value: req.input },
      });
      this.#steer(tx, this.#createNode(root, firstNode(def), req.deps ?? [], req.created_by));
      return root;
    });
  }

  /** One transaction per event; effects issued after commit, in order, follow-ups in their own transactions. */
  async handle(ev: EngineEvent): Promise<void> {
    await this.#run((tx) => {
      if (ev.kind === 'started') {
        const t = this.#task(ev.task);
        if (t.attempt !== ev.attempt) throw new Error(`started: task ${t.id} is on attempt ${t.attempt}, not ${ev.attempt}`);
        this.#setState(t.id, 'running', `attempt ${ev.attempt} started`);
        return;
      }
      this.#apply(tx, this.#route(tx, ev));
    });
  }

  /** Apply a decider's plan: one transaction, then its effects and their follow-ups (§2.4). */
  async execute(plan: Plan): Promise<void> {
    await this.#run((tx) => this.#apply(tx, plan));
  }

  /**
   * queued → ready / dep-failed (4b), entering engine-run nodes, releasing joins and settling
   * dep-failed tasks (G20), to a fixpoint in one transaction. Returns the tasks this call moved
   * to ready that are still ready: only worker-performed ones (an agent type, a judge or a script).
   */
  promote(): TaskId[] {
    const moved: TaskId[] = [];
    for (let again = true; again;) {
      again = this.#runSync((tx) => this.#promotePass(tx, moved));
    }
    return moved.filter((id) => this.#store.tasks.get(id)?.state === 'ready');
  }

  /**
   * One promote transaction to a fixpoint. A spawned card's node is held while its card is not written (G528);
   * returns whether a card write this pass queued held one, so promote passes again once it is issued.
   */
  #promotePass(tx: Tx, moved: TaskId[]): boolean {
    const v = this.#view(tx.cfg);
    const waited = new Set<number>();
    const hold = (t: TaskRow): boolean => {
      if (revisionHolds(v, t)) return true;
      const w = this.#cardWait(t);
      if (w !== undefined) waited.add(w);
      return w !== undefined;
    };
    for (;;) {
      let changed = false;
      for (const { join, spawn } of this.#releasableJoins(v)) {
        this.#apply(tx, planJoinRelease(v, this.#ctx(join) as TemplateNodeCtx, spawn));
        changed = true;
      }
      for (const id of promoteQueued(this.#store, hold)) {
        if (!isEngineRun(this.#task(id))) {
          moved.push(id);
          continue;
        }
        const c = this.#ctx(id);
        this.#apply(tx, c.node === undefined ? planRungEntry(v, c) : planEntry(c, this.#entryFacts(c, tx.cfg)));
        changed = true;
      }
      for (const t of this.#store.tasks.inState('dep-failed')) {
        const deps = this.#store.tasks.deps(t.id).map((d) => ({ id: d, state: this.#task(d).state }));
        this.#apply(tx, planDepFailed(v, t, deps));
        changed = true;
      }
      if (!changed) break;
    }
    return tx.fx.some((id) => waited.has(id));
  }

  /**
   * G528: the card write (a `write-artifact` with `from`) on a spawned pipeline's root that holds its nodes: the
   * latest such effect row's id while it is not done (pending, or failed and escalated), else undefined.
   */
  #cardWait(t: TaskRow): number | undefined {
    if (t.id === t.root || isRungNode(t)) return undefined;
    const w = this.#store.effects.byTask(t.root).filter((e) => e.op.op === 'write-artifact' && e.op.from !== undefined).at(-1);
    return w !== undefined && w.state !== 'done' ? w.id : undefined;
  }

  /** ready → assigned: the scheduler's call (4b's claim; G29 replacement). */
  claim(task: TaskId): { attempt: number; replacement: boolean } {
    const t = this.#task(task);
    if (isEngineRun(t)) throw new Error(`claim: task ${task} (${t.node}) is run by fleetd, not a worker`);
    if (asRecord(t.notes)[STEER_KEY] !== undefined) throw new Error(`claim: task ${task} waits on a steering choice: await prepareClaim first`);
    return claimTask(this.#store, task);
  }

  /**
   * Before a claim (the scheduler awaits it): a steering choice between several candidates made
   * where nothing could await (assign, promote: a spawned card's first node, a node a join
   * released) is put to chooseType now, outside any transaction, and its answer taken (§5 lever 3, G25).
   */
  async prepareClaim(task: TaskId): Promise<void> {
    const t = this.#task(task);
    const pending = asRecord(t.notes)[STEER_KEY];
    if (!Array.isArray(pending)) return;
    const type = await this.#ports.chooseType(pending as string[], t, { account: this.#pipeline(t.root).row.account });
    this.#store.tx(() => {
      const now = this.#task(task);
      const { [STEER_KEY]: _done, ...rest } = asRecord(now.notes);
      this.#store.tasks.update(task, { notes: rest });
      if ((now.state === 'queued' || now.state === 'ready') && pending.includes(type) && this.#config().agents.has(type)) {
        this.#store.tasks.update(task, { performer: { kind: 'agent', type }, agent_type: type });
      }
    });
  }

  /**
   * At start, before the scheduler: re-issue every effect pending now, in id order, with its own
   * key (§2.4); a row already issued EFFECT_MAX_TRIES times is settled 'failed' and escalated
   * instead. Resolves once each row has been dealt with; never rejects, never stops at a failure.
   */
  async resumeEffects(): Promise<void> {
    let pending: EffectRow[];
    try {
      pending = this.#store.effects.pending();
    } catch (err) {
      log('error', 'template engine: resumeEffects could not read the outbox', { err });
      return;
    }
    for (const r of pending) {
      try {
        if (r.tries >= EFFECT_MAX_TRIES) await this.#capped(r);
        else await this.#issue(r.id);
      } catch (err) {
        log('error', 'template engine: a resumed effect was left pending', { effect: r.id, op: r.op.op, err });
      }
    }
  }

  /** For each of the task's `in` artifacts, the task holding it (the root for the template input). */
  inputs(task: TaskId): Record<string, TaskId> {
    const t = this.#task(task);
    return resolveInputs(this.#store, t, this.#pipeline(t.root).def);
  }

  /** An ahead-of-time merge approval for that pipeline (`/fleet approve <spec>`, §4 Merge, G15). */
  approveAhead(root: TaskId, by: AccountName): void {
    this.#store.tx(() => {
      const p = this.#store.pipelines.get(root);
      if (!p) throw new Error(`approveAhead: ${root} is not a pipeline root`);
      if (p.state !== 'open') throw new Error(`approveAhead: pipeline ${root} is ${p.state}`);
      this.#patchNotes(root, { [AHEAD_KEY]: { by, at: this.#clock.now() } });
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Routing: which decider takes an event

  #route(tx: Tx, ev: Exclude<EngineEvent, { kind: 'started' }>): Plan {
    const v = this.#view(tx.cfg);
    switch (ev.kind) {
      case 'handoff': case 'verdict': case 'script': case 'user-check': case 'external': {
        const c = this.#ctx(ev.task);
        if (c.node !== undefined) return planNodeEvent(v, c as TemplateNodeCtx, ev);
        if (ev.kind === 'verdict' && ev.decision === 'spec-revision') return planRevision(v, c, ev);
        if ((ev.kind === 'verdict' || ev.kind === 'user-check') && ev.decision === 'dismiss-defects') return planDismissDefects(v, c, ev);
        return planRungEvent(v, c, ev);
      }
      case 'escalate': {
        const c = this.#ctx(ev.task);
        return isRungNode(c.task) ? planRungEvent(v, c, ev) : planWorkerEscalate(c.task, ev);
      }
      case 'question': return planQuestion(this.#ctx(ev.task), ev);
      case 'answer': return planAnswer(v, ev);
      case 'attempt-failed': return planAttemptFailed(v, this.#task(ev.task), ev.failure, ev.handoff);
      case 'outage': return planOutage(v, this.#task(ev.task), ev.reason);
      case 'parked': case 'unparked': return planParked(this.#task(ev.task), ev);
      case 'delta': return planDelta(v, ev);
      case 'cancel': return this.#planCancel(ev.task);
      case 'retry': return planRetry(v, this.#task(ev.task), ev.by);
    }
  }

  /** The deciders' read-only view of the store and the query ports. */
  #view(cfg: FleetConfig): View {
    const s = this.#store;
    return {
      cfg,
      task: (id) => this.#task(id),
      pipeline: (root) => this.#pipeline(root).row,
      def: (root) => this.#pipeline(root).def,
      nodes: (root) => s.tasks.byRoot(root).filter((t) => t.id !== root),
      children: (root) => s.tasks.children(root).map((r) => this.#pipeline(r).row),
      spawned: (task) => s.pipelines.byParentTask(task),
      ownsRef: (root, ref) => this.#ports.ownsRef(root, ref),
      artifact: (task, name) => this.#ports.readArtifact(task, name),
      escalation: (id) => s.escalations.get(id),
      openEscalations: (task) => s.escalations.open(task),
      openQuestions: (task) => s.questions.open(task),
      pendingAsks: (task) => s.asks.pending().filter((a) => a.task === task).map((a) => a.id),
      question: (id) => s.questions.get(id),
      steering: (account) => this.#steering(account),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Transactions, plan application, effects

  #newTx(allowAsync: boolean, choices: Map<string, string> = new Map()): Tx {
    return { cfg: this.#config(), fx: [], ended: [], allowAsync, choices };
  }

  /** One transaction, then its (synchronous) effects; a failed effect is settled 'failed' and the result stands. */
  #runSync<T>(fn: (tx: Tx) => T): T {
    const tx = this.#newTx(false);
    const result = this.#store.tx(() => {
      const r = fn(tx);
      this.#sweepRungs(tx);
      return r;
    });
    this.#afterCommit(tx);
    for (const id of tx.fx) {
      const rec = this.#count(id);
      if (rec) this.#issueSync(rec);
    }
    return result;
  }

  /** One transaction (rerun with steering answers it needs), then its effects in order, each async effect's follow-up in its own. */
  async #run(fn: (tx: Tx) => void): Promise<void> {
    const tx = await this.#commitWithChoices(fn);
    this.#afterCommit(tx);
    let failed: unknown;
    for (const id of tx.fx) failed = await this.#settle(this.#issue(id), failed);
    if (failed !== undefined) throw failed;
  }

  async #commitWithChoices(fn: (tx: Tx) => void): Promise<Tx> {
    const choices = new Map<string, string>();
    for (let pass = 0; ; pass++) {
      const tx = this.#newTx(true, choices);
      try {
        this.#store.tx(() => {
          fn(tx);
          this.#sweepRungs(tx);
        });
        return tx;
      } catch (err) {
        if (!(err instanceof NeedsChoice) || pass >= MAX_CHOICES) throw err;
        // G521: the row's pipeline was rolled back with the transaction, so its account is passed.
        choices.set(err.key, await this.#ports.chooseType(err.candidates, err.row, { account: err.account }));
      }
    }
  }

  async #settle(p: Promise<void>, failed: unknown): Promise<unknown> {
    try {
      await p;
    } catch (err) {
      return failed ?? err;
    }
    return failed;
  }

  #afterCommit(tx: Tx): void {
    for (const id of tx.ended) {
      try {
        this.#onAttemptEnded?.(id);
      } catch (err) {
        log('error', 'template engine: onAttemptEnded failed', { attempt: id, err });
      }
    }
  }

  /**
   * Issue one effects row: count it, call its port, settle it. Rejects only when the transaction
   * that settles an async effect (its follow-up, or its failure and escalation) throws: the row
   * then stays pending for resumeEffects.
   */
  async #issue(id: number): Promise<void> {
    const rec = this.#count(id);
    if (!rec) return;
    if (!ASYNC_EFFECT_OPS.has(rec.op.op)) {
      this.#issueSync(rec);
      return;
    }
    let next: Plan | FollowUp;
    try {
      next = await (this.#call(rec) as Promise<Plan | FollowUp>);
    } catch (err) {
      this.#effectFailed(rec, err);
      const error = errorText(err);
      await this.#run((t) => this.#failEffect(t, rec, error));
      return;
    }
    await this.#run((t) => {
      let plan: Plan;
      if (typeof next === 'function') {
        // 3h: a follow-up decided in its own transaction (planDelta); a refusal there is the effect's failure.
        try {
          plan = next(this.#view(t.cfg));
        } catch (err) {
          this.#effectFailed(rec, err);
          this.#failEffect(t, rec, errorText(err));
          return;
        }
      } else plan = next;
      this.#store.effects.settle(rec.id, 'done');
      this.#apply(t, plan);
    });
  }

  /** A failed async effect settled with its escalation; a repeat refusal of the same delta goes straight to the user (3h). */
  #failEffect(t: Tx, rec: EffectRow, error: string): void {
    const op = rec.op;
    const repeat = op.op === 'deliver-delta' && this.#store.effects.byTask(op.task).some((e) => e.id !== rec.id
      && e.state === 'failed' && e.op.op === 'deliver-delta' && e.op.from === op.from && e.op.spec === op.spec);
    this.#store.effects.settle(rec.id, 'failed', error);
    this.#effectEscalation(t, op, error, repeat ? 'user' : undefined);
  }

  /** A counted sync effect: the port call, then its settle ('failed' with the error when it threw). Never throws. */
  #issueSync(rec: EffectRow): void {
    try {
      this.#call(rec);
    } catch (err) {
      this.#effectFailed(rec, err);
      if (rec.op.op === 'write-artifact' && rec.op.from !== undefined) {
        this.#cardFailed(rec, rec.op.task, rec.op.from, errorText(err));
        return;
      }
      this.#trySettle(rec.id, 'failed', errorText(err));
      return;
    }
    this.#trySettle(rec.id, 'done');
  }

  /**
   * G528: a card copy refused after the commit (the writer's file changed since the entry check) is settled 'failed'
   * and escalated at fleetd like a failed async effect (the rung's accept re-issues it); #cardWait holds the card's
   * nodes meanwhile. A repeat failure of the same write (same root and `from`) goes straight to the user rung. When
   * that transaction throws, the row stays pending for resumeEffects (never failed with nothing escalated).
   */
  #cardFailed(rec: EffectRow, root: TaskId, from: TaskId, error: string): void {
    try {
      this.#runSync((t) => {
        const repeat = this.#store.effects.byTask(root).some((e) => e.id !== rec.id && e.state === 'failed'
          && e.op.op === 'write-artifact' && e.op.from === from);
        this.#store.effects.settle(rec.id, 'failed', error);
        this.#effectEscalation(t, rec.op, error, repeat ? 'user' : undefined);
      });
    } catch (err) {
      log('error', 'template engine: a failed card copy could not be escalated; its effect stays pending', { effect: rec.id, root, err });
    }
  }

  /** The issue counted durably (tries + 1, outside any transaction) before the port call; undefined when it could not be (not issued). */
  #count(id: number): EffectRow | undefined {
    try {
      return this.#store.effects.issued(id);
    } catch (err) {
      log('error', 'template engine: an effect was not issued: its issue could not be counted', { effect: id, err });
      return undefined;
    }
  }

  #trySettle(id: number, state: 'done' | 'failed', error?: string): void {
    try {
      this.#store.effects.settle(id, state, error);
    } catch (err) {
      log('error', 'template engine: an effect could not be settled; it stays pending', { effect: id, state, err });
    }
  }

  /** The port call, with the row id as `key` and the task row re-read by id; an async effect returns its follow-up plan. */
  #call(rec: EffectRow): Promise<Plan | FollowUp> | undefined {
    const op = rec.op;
    const key = rec.id;
    switch (op.op) {
      case 'raise-issue': this.#ports.raiseIssue(op.issue, key); return undefined;
      case 'poll-external': this.#ports.pollExternal(this.#task(op.task), key); return undefined;
      case 'stop': this.#ports.stopTask(this.#task(op.task), op.why, key); return undefined;
      case 'write-artifact':
        if (op.from === undefined) this.#ports.writeArtifact(this.#task(op.task), op.name, op.value, key);
        else this.#ports.writeArtifact(this.#task(op.task), op.name, op.value, key, { from: op.from });
        return undefined;
      case 'deliver-answer': this.#ports.deliverAnswer(this.#task(op.task), op.answer, key); return undefined;
      case 'write-report': this.#ports.writeReport?.(this.#task(op.task), key); return undefined;
      case 'cleanup': this.#ports.cleanup(op.root, key); return undefined;
      case 'commit-gate': {
        const t = this.#task(op.task);
        const then = op.then;
        return this.#ports.commitGate(t, key).then(({ commit }): Plan => [{ op: 'set-last-gate', root: t.root, commit }, ...then]);
      }
      case 'snapshot-reset': {
        const then = op.then;
        return this.#ports.snapshotAndReset(op.root, op.to, key).then((): Plan => then);
      }
      case 'deliver-delta':
        return this.#ports.deliverDelta(this.#task(op.spec), this.#task(op.from), key, { maxCards: this.#config().policy.max_cards })
          .then((delta): FollowUp => (v) => planDelta(v, { kind: 'delta', root: op.spec, delta, from: op.from }));
    }
  }

  #effectFailed(rec: EffectRow, err: unknown): void {
    log('error', 'template engine: an effect failed after its transaction committed', { effect: rec.id, op: rec.op.op, task: rec.task, err });
  }

  /** Ruling 4: a row issued EFFECT_MAX_TRIES times is not issued again; settled 'failed' with its escalation, in one transaction. */
  async #capped(r: EffectRow): Promise<void> {
    const error = `not issued again: issued ${r.tries} times (the cap is ${EFFECT_MAX_TRIES}) without settling`;
    log('error', 'template engine: an effect reached the tries cap', { effect: r.id, op: r.op.op, task: r.task, tries: r.tries });
    await this.#run((t) => {
      this.#store.effects.settle(r.id, 'failed', error);
      this.#effectEscalation(t, r.op, error);
    });
  }

  /**
   * Ruling 3: a failed effect escalates at fleetd on the task it was issued for; the rung's accept
   * re-issues it (a new row). Nothing for an effect with no task, or whose pipeline is no longer open.
   */
  #effectEscalation(tx: Tx, op: EffectOp, error: string, rung?: Rung): void {
    if (!('task' in op)) return;
    const t = this.#store.tasks.get(op.task);
    if (!t || this.#store.pipelines.get(t.root)?.state !== 'open') return;
    const trigger = { kind: 'effect', effect: op.op, error, op };
    this.#applyOp(tx, { op: 'ladder-open', task: t.id, trigger, rung: rung ?? landingRung(trigger) });
  }

  #apply(tx: Tx, plan: Plan): void {
    for (const op of plan) this.#applyOp(tx, op);
  }

  #applyOp(tx: Tx, op: Op): void {
    if (isEffectOp(op)) {
      if (ASYNC_EFFECT_OPS.has(op.op) && !tx.allowAsync) throw new Error(`${op.op} is async: not allowed in assign or promote`);
      const task = 'task' in op ? this.#task(op.task) : undefined;
      const root = op.op === 'snapshot-reset' || op.op === 'cleanup' ? op.root : op.op === 'raise-issue' ? op.issue.root : task?.root;
      tx.fx.push(this.#store.effects.add(op, task?.id, root));
      return;
    }
    switch (op.op) {
      case 'state': this.#setState(op.task, op.to, op.reason); return;
      case 'escalate':
        this.#store.tasks.update(op.task, { trigger: op.trigger });
        this.#setState(op.task, 'escalated', op.reason);
        this.#ladderOpen(op.task, op.trigger, op.rung);
        return;
      case 'ladder-open': this.#ladderOpen(op.task, op.trigger, op.rung); return;
      case 'ask': {
        const t = this.#task(op.task);
        const q = this.#store.questions.create({ task: t.id, attempt: t.attempt, question: op.question, citations: op.citations, rung: op.rung });
        this.#rungNode(t.root, QUESTION_NODE, op.rung, { kind: 'question', id: q });
        return;
      }
      case 'climb': this.#climb(op.record, op.to); return;
      case 'withdraw':
        if (op.target.kind === 'question') this.#store.questions.withdraw(op.target.id);
        else this.#store.asks.withdraw(op.target.id);
        return;
      case 'resolve':
        if (op.record.kind === 'escalation') this.#store.escalations.resolve(op.record.id, op.resolution);
        else this.#store.questions.answer(op.record.id, { answer: op.resolution, by: op.by ?? 'fleetd' });
        return;
      case 'end-attempt': {
        const live = this.#store.attempts.byTask(op.task).find((a) => a.state === 'running');
        if (!live) return;
        this.#store.attempts.end(live.id, op.end);
        tx.ended.push(live.id);
        return;
      }
      case 'set': this.#store.tasks.update(op.task, op.fields); return;
      case 'patch-notes': this.#patchNotes(op.task, op.patch); return;
      case 'append-note': {
        const prior = asRecord(this.#task(op.task).notes)[op.key];
        this.#patchNotes(op.task, { [op.key]: [...(Array.isArray(prior) ? prior : []), op.value] });
        return;
      }
      case 'steer': this.#steer(tx, op.task); return;
      case 'advance': this.#advance(tx, op.from); return;
      case 'append': {
        const after = this.#task(op.after);
        const id = this.#createNode(after.root, nodeDef(this.#pipeline(after.root).def, op.node), [after.id], CREATED_BY_FLEETD,
          { fields: op.fields });
        this.#steer(tx, id);
        return;
      }
      case 'create-node': {
        const id = this.#createNode(op.root, nodeDef(this.#pipeline(op.root).def, op.node), op.deps, CREATED_BY_FLEETD, { fields: op.fields });
        for (const w of op.write ?? []) {
          this.#applyOp(tx, { op: 'write-artifact', task: id, name: w.name, value: w.value, ...(w.from !== undefined ? { from: w.from } : {}) });
        }
        this.#steer(tx, id);
        return;
      }
      case 'spawn': this.#spawn(tx, op.task, op.template, op.items); return;
      case 'close':
        this.#setState(op.root, op.as === 'closed' ? 'done' : 'cancelled', op.as === 'closed' ? 'pipeline closed' : 'pipeline cancelled');
        this.#store.pipelines.close(op.root, op.as);
        // G46, G240: the cleanup is an outbox effect, so a crash between the close and the clean re-runs it (startup
        // cleanup takes what is left). Its port also raises G99's completion (the wiring's close port, src/ports/close.ts).
        this.#applyOp(tx, { op: 'cleanup', root: op.root });
        return;
      case 'cancel-pipeline': this.#apply(tx, planCancel(this.#openTree(op.root))); return;
      case 'supersede': this.#supersede(tx, op.root, op.except); return;
      case 'bump-round': this.#store.pipelines.bumpRound(op.root, op.round); return;
      case 'reset-rounds': this.#store.pipelines.resetRounds(op.root); return;
      case 'grant-round': this.#store.pipelines.grantRound(op.root, op.round); return;
      case 'set-reapproval': this.#store.pipelines.setWaitingReapproval(op.root, op.on); return;
      case 'set-last-gate':
        // A follow-up can land after a cancel closed the pipeline: a closed pipeline keeps its last gate.
        if (this.#store.pipelines.get(op.root)?.state === 'open') this.#store.pipelines.setLastGate(op.root, op.commit);
        return;
    }
  }

  /** The walk from a completed task (G4); a late follow-up or an already walked task changes nothing. */
  #advance(tx: Tx, from: TaskId): void {
    const t = this.#task(from);
    const p = this.#pipeline(t.root);
    if (t.state !== 'done' || p.row.state !== 'open') return;
    if (this.#store.tasks.dependents(t.id).some((d) => this.#task(d).root === t.root)) return;
    const next = successor(p.def, t.node);
    if (!next) {
      this.#applyOp(tx, { op: 'close', root: t.root, as: 'closed' });
      return;
    }
    this.#steer(tx, this.#createNode(t.root, next, [t.id], CREATED_BY_FLEETD));
  }

  /**
   * setState plus started_at on the first running and ended_at on a terminal state. A cancelled
   * task's open records go with it: its escalations resolved, its questions and asks withdrawn.
   */
  #setState(id: TaskId, to: TaskState, reason?: string): void {
    this.#store.tasks.setState(id, to, reason);
    const now = this.#clock.now();
    if (to === 'running' && this.#task(id).started_at === null) this.#store.tasks.update(id, { started_at: now });
    if (TERMINAL.has(to)) this.#store.tasks.update(id, { ended_at: now });
    if (to !== 'cancelled') return;
    for (const e of this.#store.escalations.open(id)) this.#store.escalations.resolve(e.id, { decision: 'cancelled', reason: reason ?? null });
    for (const q of this.#store.questions.open(id)) this.#store.questions.withdraw(q.id);
    for (const a of this.#store.asks.pending()) if (a.task === id) this.#store.asks.withdraw(a.id);
  }

  #patchNotes(task: TaskId, patch: Record<string, unknown>): void {
    this.#store.tasks.update(task, { notes: { ...asRecord(this.#task(task).notes), ...patch } });
  }

  // ---------------------------------------------------------------------------------------------
  // The ladder's records and rung nodes (G19)

  /**
   * End of every transaction: a rung node whose record is no longer open (its task cancelled, its
   * question withdrawn) is cancelled, a live one stopped as superseded, so no rung works on a
   * closed record.
   */
  #sweepRungs(tx: Tx): void {
    for (const state of ['queued', 'ready', 'assigned', 'running', 'needs-input', 'needs-approval'] as const) {
      for (const t of this.#store.tasks.inState(state, 'check')) {
        if (!isRungNode(t)) continue;
        const link = asRecord(t.trigger);
        const row = typeof link.escalation === 'number' ? this.#store.escalations.get(link.escalation)
          : typeof link.question === 'number' ? this.#store.questions.get(link.question) : undefined;
        if (row === undefined || row.state === 'open') continue;
        this.#apply(tx, supersedeTask(t, `its ${typeof link.escalation === 'number' ? 'escalation' : 'question'} was closed`));
      }
    }
  }

  /** An escalations row, and the rung node unless it stays at fleetd. */
  #ladderOpen(task: TaskId, trigger: unknown, landing: Rung): void {
    const t = this.#task(task);
    const rung = cappedRung(landing, this.#store.escalations.countAt(t.root, t.node));
    const id = this.#store.escalations.create({ task, trigger, rung });
    if (rung !== 'fleetd') this.#rungNode(this.#task(task).root, ESCALATION_NODE, rung, { kind: 'escalation', id });
  }

  #climb(rec: LadderRecord, to: Rung): void {
    const row = rec.kind === 'escalation' ? this.#store.escalations.get(rec.id) : this.#store.questions.get(rec.id);
    if (!row) throw new Error(`climb: unknown ${rec.kind} ${rec.id}`);
    if (rec.kind === 'escalation') this.#store.escalations.setRung(rec.id, to);
    else this.#store.questions.setRung(rec.id, to);
    this.#rungNode(this.#task(row.task).root, rec.kind === 'escalation' ? ESCALATION_NODE : QUESTION_NODE, to, rec);
  }

  /** A rung node: fn check, no template node, no deps, queued, linked to its record by `trigger`. */
  #rungNode(root: TaskId, node: string, rung: Rung, rec: LadderRecord): TaskId {
    const r = this.#task(root);
    const performer = rungPerformer(rung);
    return this.#store.tasks.insert({
      template: r.template, node, fn: 'check', root, parent: null, seq: this.#store.tasks.nextSeq(root), performer,
      agent_type: performer.kind === 'agent' ? performer.type : null, project: r.project, state: 'queued',
      reason: `the ${rec.kind} at the ${rung} rung`, trigger: { [rec.kind]: rec.id }, created_by: CREATED_BY_FLEETD,
      max_attempts: r.max_attempts, budget_active_ms: r.budget_active_ms, priority: r.priority,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Steering (§5 lever 3, G25)

  /**
   * A new start of a queued agent task under steering runs as its local equivalent: one
   * candidate by rule, wherever the task is created; several are put to chooseType, awaited
   * outside the transaction (handle: NeedsChoice) or, where nothing can await (assign, promote),
   * left for prepareClaim.
   */
  #steer(tx: Tx, id: TaskId): void {
    const t = this.#task(id);
    if (t.state !== 'queued' || t.performer?.kind !== 'agent' || isRungNode(t)) return;
    const account = this.#pipeline(t.root).row.account;
    const d = steerDecision(tx.cfg.agents.get(t.performer.type), this.#steering(account));
    if (d === null) return;
    let type: string | undefined;
    if ('type' in d) type = d.type;
    else if (!tx.allowAsync) {
      this.#patchNotes(id, { [STEER_KEY]: d.choose });
      return;
    } else {
      const key = `${t.root}/${t.node}/${t.seq}`;
      type = tx.choices.get(key);
      if (type === undefined) throw new NeedsChoice(key, d.choose, structuredClone(t), account);
      if (!d.choose.includes(type)) return;
    }
    if (!tx.cfg.agents.has(type)) return;
    this.#store.tasks.update(id, { performer: { kind: 'agent', type }, agent_type: type });
  }

  // ---------------------------------------------------------------------------------------------
  // Records

  #createPipeline(tx: Tx, o: {
    def: TemplateDef; account: AccountName; project: ProjectKey | null; parent: TaskId | null; implicit: boolean;
    defaults: TaskDefaults; limits: Rounds; judge: 'project' | 'general' | null; created_by: string;
    input?: { value: unknown; from?: TaskId }; created_session?: string | undefined;
  }): TaskId {
    const root = this.#store.tasks.insert({
      template: o.def.name, node: '@root', fn: null, performer: null, seq: 0, parent: o.parent, project: o.project,
      state: 'running', created_by: o.created_by, judge: o.judge, ...o.defaults,
    });
    this.#store.tasks.update(root, { started_at: this.#clock.now() });
    this.#store.pipelines.create({
      root, template: o.def.name, template_def: structuredClone(o.def), account: o.account,
      ...(o.parent !== null ? { parent_task: o.parent } : {}), round_limits: o.limits, implicit_parent: o.implicit,
      ...(o.created_session !== undefined ? { created_session: o.created_session } : {}),
    });
    if (o.input) {
      const from = o.input.from;
      this.#applyOp(tx, { op: 'write-artifact', task: root, name: o.def.input, value: o.input.value, ...(from !== undefined ? { from } : {}) });
    }
    return root;
  }

  /**
   * A node instance in the pipeline: the next seq, the root's project and task defaults. A
   * carry_snapshot left on the root for this node by a restart (§4 Revisions) is taken here.
   */
  #createNode(root: TaskId, n: NodeDef, deps: TaskId[], created_by: string,
    o: { state?: TaskState; reason?: string; fields?: AppendFields } = {}): TaskId {
    const r = this.#task(root);
    const performer = performerOf(n);
    const state = o.state ?? 'queued';
    const carry = this.#takeCarry(r, n.id);
    const id = this.#store.tasks.insert({
      template: r.template, node: n.id, fn: n.function, root, parent: null, seq: this.#store.tasks.nextSeq(root),
      performer, agent_type: performer?.kind === 'agent' ? performer.type : null, project: r.project, state,
      reason: o.reason, in_artifacts: n.in ?? [], out_artifacts: n.out ?? [], created_by,
      max_attempts: r.max_attempts, budget_active_ms: r.budget_active_ms, priority: r.priority,
      ...(carry !== undefined ? { carry_snapshot: carry } : {}), ...o.fields,
    }, deps);
    if (TERMINAL.has(state)) {
      const now = this.#clock.now();
      this.#store.tasks.update(id, { started_at: now, ended_at: now });
    }
    return id;
  }

  #takeCarry(root: TaskRow, node: string): boolean | undefined {
    const notes = asRecord(root.notes);
    const c = notes[CARRY_KEY] as { node?: string; value?: boolean } | undefined;
    if (c?.node !== node) return undefined;
    const { [CARRY_KEY]: _taken, ...rest } = notes;
    this.#store.tasks.update(root.id, { notes: rest });
    return c.value === true;
  }

  /**
   * G5: the parent pipeline with every node before the spawn node and the spawn itself `done`
   * (created by fleetd), the request's input as the spawn's one-item list on the task declaring
   * it, and the join queued after the spawn. Returns the spawn task (the requested pipeline's parent).
   */
  #implicitParent(tx: Tx, req: AssignRequest, def: TemplateDef, spawn: NodeDef, defaults: TaskDefaults): TaskId {
    const root = this.#createPipeline(tx, {
      def, account: req.account, project: req.project, parent: null, implicit: true, defaults,
      limits: roundLimits(tx.cfg, def, undefined), judge: req.judge ?? null, created_by: req.created_by,
      created_session: req.created_session,
    });
    let prev: TaskId | undefined;
    for (const n of def.nodes) {
      prev = this.#createNode(root, n, prev === undefined ? [] : [prev], CREATED_BY_FLEETD,
        { state: 'done', reason: 'implicit spec parent (G5): already done' });
      if (n.id === spawn.id) break;
    }
    const spawnTask = prev as TaskId;
    const over = (spawn.spawn as { over: string }).over;
    const holder = latestDoneDeclaring(this.#store, root, over);
    if (!holder) throw new Error(`implicit parent ${def.name}: no node before ${spawn.id} declares ${over}`);
    this.#applyOp(tx, { op: 'write-artifact', task: holder.id, name: over, value: [{ input: req.input }] });
    this.#applyOp(tx, { op: 'advance', from: spawnTask });
    return spawnTask;
  }

  /**
   * One child pipeline per item, in list order, under the spawn task (§3 Accounts: the parent's
   * account). An item's first node depends on the roots of the earlier items its `deps` name and
   * on the existing roots in `roots` (a delta's added card, §4 Revisions).
   */
  #spawn(tx: Tx, spawnTask: TaskId, template: string, items: SpawnOpItem[]): void {
    const def = tx.cfg.templates.get(template);
    if (!def) throw new Error(`spawn: template ${template} is not loaded`);
    const s = this.#task(spawnTask);
    const parent = this.#pipeline(s.root);
    const pr = this.#task(s.root);
    // 3d (G476): the list holder's artifact-dir files an item cites are copied into the child root's own dir.
    const over = nodeDef(parent.def, s.node).spawn?.over;
    const from = over === undefined ? undefined : latestDoneDeclaring(this.#store, s.root, over)?.id;
    const roots: TaskId[] = [];
    for (const item of items) {
      const root = this.#createPipeline(tx, {
        def, account: parent.row.account, project: pr.project, parent: spawnTask, implicit: false,
        defaults: { max_attempts: pr.max_attempts, budget_active_ms: pr.budget_active_ms, priority: pr.priority },
        limits: roundLimits(tx.cfg, def, undefined), judge: pr.judge, created_by: CREATED_BY_FLEETD,
        input: { value: item.input, ...(from !== undefined ? { from } : {}) },
      });
      const deps = [...(item.roots ?? []), ...(item.deps ?? []).map((i) => roots[i] as TaskId)];
      this.#steer(tx, this.#createNode(root, firstNode(def), deps, CREATED_BY_FLEETD));
      roots.push(root);
    }
  }

  /** §4 Revisions: the pipeline's open node tasks cancelled, live workers stopped as superseded. */
  #supersede(tx: Tx, root: TaskId, except: TaskId[]): void {
    for (const t of this.#store.tasks.byRoot(root)) {
      if (t.id === root || TERMINAL.has(t.state) || except.includes(t.id)) continue;
      this.#setState(t.id, 'cancelled', 'superseded by a revision (§4 Revisions)');
      if (isLiveWorker(t)) {
        this.#applyOp(tx, { op: 'end-attempt', task: t.id, end: { state: 'cancelled', ended_by: 'superseded' } });
        this.#applyOp(tx, { op: 'stop', task: t.id, why: 'superseded' });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Queries

  #task(id: TaskId): TaskRow {
    const t = this.#store.tasks.get(id);
    if (!t) throw new Error(`unknown task ${id}`);
    return t;
  }

  #pipeline(root: TaskId): { row: PipelineRow; def: TemplateDef } {
    const row = this.#store.pipelines.get(root);
    if (!row) throw new Error(`task ${root} is not a pipeline root`);
    return { row, def: row.template_def as TemplateDef };
  }

  /** The decider's view of a node task; `node` is absent for a task with no template node (the ladder's rung nodes). */
  #ctx(task: TaskId): NodeCtx {
    const t = this.#task(task);
    if (t.id === t.root) throw new Error(`task ${task} is a pipeline root, not a node`);
    const p = this.#pipeline(t.root);
    const node = isRungNode(t) ? undefined : p.def.nodes.find((n) => n.id === t.node);
    return { task: t, def: p.def, pipeline: p.row, ...(node ? { node } : {}) };
  }

  #entryFacts(c: NodeCtx, cfg: FleetConfig): EntryFacts {
    const n = c.node;
    if (n === undefined) throw new Error(`entry of task ${c.task.id} (${c.task.node}): not a template node`);
    if (n.function === 'spawn') {
      const spec = n.spawn as { template: string; over: string };
      const holder = latestDoneDeclaring(this.#store, c.task.root, spec.over);
      let items = holder ? parseSpawnItems(this.#ports.readArtifact(holder, spec.over))
        : { error: 'no completed node declares it' };
      // G528: a card file the copy would refuse escalates here, before any child exists (spawn-input).
      if (holder && Array.isArray(items)) {
        for (const [i, item] of items.entries()) {
          const why = this.#ports.copyRefusal?.(holder, item.input);
          if (why !== undefined) { items = { error: `item ${i}: ${why}` }; break; }
        }
      }
      return { kind: 'spawn', items, templateKnown: cfg.templates.has(spec.template) };
    }
    if (n.function === 'join') return { kind: 'join' };
    if (c.task.performer?.kind === 'external') return { kind: 'external' };
    if (n.approval === 'spec') return { kind: 'user', ...this.#specPreApproval(c, cfg) };
    return { kind: 'user', preApproved: n.approval === 'merge' ? this.#mergePreApproval(c, cfg) : null };
  }

  /**
   * D-P7 (owner, 2026-11-15): the spec approval waits for the person unless the revision that made this instance keeps the
   * requirements and done criteria (delta.ts specChange), or the project's merge.json `spec_approval` is `notice`: then it
   * goes on, with a notice carrying the drafted spec's summary. A re-approval (a requirements change) always waits.
   */
  #specPreApproval(c: NodeCtx, cfg: FleetConfig): { preApproved: string | null; notice?: string } {
    if (asRecord(c.task.notes)[REQUIREMENTS_KEPT] === true) return { preApproved: 'a spec change: no re-approval; a judge checks the requirements are kept at check-cards' };
    if (revisionPhase(this.#view(cfg), c.pipeline.root) === 'reapproval') return { preApproved: null };
    const root = this.#task(c.pipeline.root);
    if (root.project === null || cfg.projects.get(root.project)?.merge?.spec_approval !== 'notice') return { preApproved: null };
    const holder = latestDoneDeclaring(this.#store, c.pipeline.root, c.node?.in?.[0] ?? 'spec');
    const summary = (holder?.handoff as { summary?: unknown } | null)?.summary;
    return { preApproved: 'spec approval is a notice for this project (merge.json spec_approval)', notice: typeof summary === 'string' ? summary : '' };
  }

  /** G15: merge.json `approval: standing` for the project, or an approveAhead for this root. */
  #mergePreApproval(c: NodeCtx, cfg: FleetConfig): string | null {
    const root = this.#task(c.pipeline.root);
    if (root.project !== null && cfg.projects.get(root.project)?.merge?.approval === 'standing') return 'merge approval standing';
    const ahead = asRecord(root.notes)[AHEAD_KEY] as { by?: string } | undefined;
    if (ahead) return `merge approved ahead by ${ahead.by ?? 'unknown'}`;
    return null;
  }

  /**
   * Running joins whose own spawn instance (the latest before them) has every child closed or
   * cancelled; a join of a spec with an open revision round is held (routing.ts revisionOpen).
   */
  #releasableJoins(v: View): { join: TaskId; spawn: TaskRow }[] {
    const out: { join: TaskId; spawn: TaskRow }[] = [];
    for (const j of this.#store.tasks.inState('running', 'join')) {
      if (revisionOpen(v, j.root)) continue;
      const spawnNode = nodeDef(this.#pipeline(j.root).def, j.node).join;
      if (spawnNode === undefined) throw new Error(`join node ${j.node} names no spawn`);
      const spawn = this.#store.tasks.byRoot(j.root).filter((t) => t.node === spawnNode && t.seq < j.seq).at(-1);
      if (!spawn) throw new Error(`join task ${j.id}: no ${spawnNode} instance before it`);
      if (this.#store.pipelines.byParentTask(spawn.id).every((k) => k.state !== 'open')) out.push({ join: j.id, spawn });
    }
    return out;
  }

  /**
   * Cancel of a root: the pipeline and its children, recursively (nothing for a closed one).
   * A card whose spec parent is implicit (G5) is cancelled from that parent's root, so the
   * parent's join does not release and land, QA and merge never run on cancelled work.
   */
  #planCancel(task: TaskId): Plan {
    const t = this.#task(task);
    if (t.id !== t.root) throw new NotRoutedYet(`cancel of non-root task ${task}`);
    let root = t.root;
    const p = this.#pipeline(root).row;
    if (p.state !== 'open') return [];
    if (p.parent_task !== null) {
      const parentRoot = this.#task(p.parent_task).root;
      const pp = this.#pipeline(parentRoot).row;
      if (pp.implicit_parent && pp.state === 'open') root = parentRoot;
    }
    return planCancel(this.#openTree(root));
  }

  /** The pipeline and its children, recursively, each with its open tasks. */
  #openTree(root: TaskId): { pipeline: PipelineRow; open: TaskRow[] }[] {
    const all: { pipeline: PipelineRow; open: TaskRow[] }[] = [];
    const visit = (r: TaskId): void => {
      all.push({ pipeline: this.#pipeline(r).row, open: this.#store.tasks.byRoot(r).filter((x) => !TERMINAL.has(x.state)) });
      for (const child of this.#store.tasks.children(r)) visit(child);
    };
    visit(root);
    return all;
  }

  #requestedDef(req: AssignRequest, cfg: FleetConfig): TemplateDef {
    if ((req.template === undefined) === (req.task === undefined)) {
      throw new Error('assign: give exactly one of template and task');
    }
    if (req.template !== undefined) {
      const def = cfg.templates.get(req.template);
      if (!def) throw new Error(`assign: unknown template ${req.template}`);
      return def;
    }
    const type = req.task as string;
    if (!cfg.agents.has(type)) throw new Error(`assign: unknown agent type ${type}`);
    if (type === 'haiku') throw new Error('assign: the haiku type runs only fleetd\'s Haiku calls, never a task');   // D-P19(2)
    const why = noCompletion(cfg.agents.get(type)!, { node: TASK_NODE, fn: 'produce', performer: { kind: 'agent' } });
    if (why !== undefined) throw new Error(`assign: ${why}`);
    return {
      name: TASK_TEMPLATE, input: TASK_INPUT, workspace: 'git',
      nodes: [{ id: TASK_NODE, function: 'produce', by: type, in: [TASK_INPUT] }],
    };
  }

  #implicitParentDef(def: TemplateDef, cfg: FleetConfig): { def: TemplateDef; spawn: NodeDef } {
    const ref = def.parent as { template: string; spawn_node: string };
    const pdef = cfg.templates.get(ref.template);
    if (!pdef) throw new Error(`assign: ${def.name}'s parent template ${ref.template} is not loaded`);
    const spawn = pdef.nodes.find((n) => n.id === ref.spawn_node);
    if (!spawn || spawn.function !== 'spawn' || spawn.spawn?.template !== def.name) {
      throw new Error(`assign: ${ref.template}.${ref.spawn_node} is not a spawn of ${def.name}`);
    }
    return { def: pdef, spawn };
  }
}

function firstNode(def: TemplateDef): NodeDef {
  const n = def.nodes[0];
  if (!n) throw new Error(`template ${def.name} has no nodes`);
  return n;
}

/** policy.defaults.rounds, then the template's `rounds`, then the request's, key by key (§4 Record). */
function roundLimits(cfg: FleetConfig, def: TemplateDef, req: Partial<Record<RoundName, number>> | undefined): Rounds {
  const out: Rounds = { ...cfg.policy.defaults.rounds };
  for (const over of [def.rounds, req]) {
    if (!over) continue;
    for (const k of ['test', 'review', 'qa'] as const) {
      const v = over[k];
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
