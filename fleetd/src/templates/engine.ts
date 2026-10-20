// The template engine (STEP-1-PLAN.md §2.4, §3 4c; DESIGN §4 Templates, States, Routing, Merge,
// Integrate, §3 Accounts, §10 fleet_assign; G4, G5, G15, G22, G29). The rules are pinned in the
// header of test/templates/engine.test.ts.
//
// Shape (§2.4 "Plans and effects"): every public mutator runs one store.tx. Inside it, deciders
// (plain.ts today; 4d's routing.ts, ladder.ts, delta.ts) turn an event into a Plan and #apply
// carries out its ops in order, capturing each effect op with its task row. After the commit
// the effects are issued in order; an async effect's follow-up plan (commit-gate) is applied
// in a transaction of its own when it resolves. A throw inside the transaction rolls it back
// and drops its effects; an effect that fails after the commit is logged and the commit stands
// (step 2's outbox makes it durable). handle() and assign() never promote; promote() is the
// only queued → ready path and enters engine-run nodes (user, external, spawn, join) itself,
// to a fixpoint. assign() and promote() are synchronous and refuse async effects.

import type { FleetConfig, NodeDef, TemplateDef } from '../config/types.ts';
import { TERMINAL, type AccountName, type AttemptFailure, type CitationGroup, type Decision, type Outcome,
  type ProjectKey, type RoundName, type Rung, type TaskId, type TaskState } from '../domain.ts';
import type { PipelineRow, Rounds } from '../store/pipelines.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { latestDoneDeclaring, parseSpawnItems, resolveInputs } from './artifacts.ts';
import { planCancel, planEntry, planEvent, planJoin, type EntryFacts, type NodeCtx } from './plain.ts';
import { ASYNC_EFFECT_OPS, isEffectOp, NotRoutedYet, type AppendFields, type EffectOp, type Op, type Plan } from './plan.ts';
import type { Ports, SpawnItem } from './ports.ts';
import { claim as claimTask, promote as promoteQueued } from './states.ts';
import { isEngineRun, nodeDef, performerOf, successor } from './walk.ts';

export type EngineEvent =
  | { kind: 'started'; task: TaskId; attempt: number }                                   // assigned → running
  | { kind: 'handoff'; task: TaskId; outcome: Outcome; review?: 'accept' | 'changes'; summary: string; citations: CitationGroup[] }
  | { kind: 'verdict'; task: TaskId; decision: Decision; target?: string; notes: string; revised?: CitationGroup[];
      carry_snapshot?: boolean; rollback_to?: string; user_only?: boolean; citations: CitationGroup[] }
  | { kind: 'escalate'; task: TaskId; to?: 'fable' | 'user'; reason: string; citations: CitationGroup[] }   // fleet_escalate
  | { kind: 'question'; task: TaskId; question: string; citations: CitationGroup[] }                        // fleet_ask
  | { kind: 'answer'; question: number; answer: unknown; by: Rung }
  | { kind: 'parked'; task: TaskId; ask: number } | { kind: 'unparked'; task: TaskId; ask: number }
  | { kind: 'attempt-failed'; task: TaskId; failure: AttemptFailure; handoff?: unknown }
  | { kind: 'outage'; task: TaskId }                                                     // no attempt used (§4 Escalation)
  | { kind: 'script'; task: TaskId; ok: boolean; report?: string; conflict?: { groups: CitationGroup[] } }
  | { kind: 'user-check'; task: TaskId; decision: 'accept' | 'send-back'; notes?: string; by: AccountName }
  | { kind: 'external'; task: TaskId; status: 'success' | 'failure' }
  | { kind: 'delta'; root: TaskId; delta: CardDelta }
  | { kind: 'cancel'; task: TaskId } | { kind: 'retry'; task: TaskId };

export interface CardDelta { kept: TaskId[]; revised: { root: TaskId; card: CitationGroup[] }[]; cancelled: TaskId[]; added: CitationGroup[][] }

export interface AssignRequest {
  account: AccountName; project: ProjectKey | null; template?: string; task?: string /* agent type */;
  input: unknown; deps?: TaskId[]; priority?: number; judge?: 'project' | 'general'; max_attempts?: number;
  rounds?: Partial<Record<RoundName, number>>; active_ms?: number; created_by: string;
}

export interface EngineDeps {
  store: Store; config: () => FleetConfig; ports: Ports; clock: Clock;
  /** §5 lever 3; read by 4d's steering rules (not used by 4c). */
  steering: (account: AccountName) => boolean;
}

/** An effect op captured in the transaction with the row of the task it names, issued after the commit. */
interface Effect { op: EffectOp; row: TaskRow | undefined }

/** One transaction's working set: its config snapshot and effect queue. */
interface Tx { cfg: FleetConfig; fx: Effect[]; allowAsync: boolean }

/** The per-pipeline task defaults, carried on the root container (max_attempts, budget, priority). */
interface TaskDefaults { max_attempts: number; budget_active_ms: number; priority: number }

/** Where the ahead-of-time merge approval lives: a key of the root container's `notes` (G15). */
const AHEAD_KEY = 'merge_approved_ahead';

/** The node and template names of a direct `assign({ task: <type> })` (not pinned). */
const TASK_TEMPLATE = '@task';
const TASK_NODE = 'task';
const TASK_INPUT = 'input';

const CREATED_BY_FLEETD = 'fleetd';

export class TemplateEngine {
  readonly #store: Store;
  readonly #config: () => FleetConfig;
  readonly #ports: Ports;
  readonly #clock: Clock;

  constructor(deps: EngineDeps) {
    this.#store = deps.store;
    this.#config = deps.config;
    this.#ports = deps.ports;
    this.#clock = deps.clock;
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
        budget_active_ms: req.active_ms ?? tx.cfg.policy.defaults.active_ms,
        priority: req.priority ?? tx.cfg.policy.defaults.priority,
      };
      const parentTask = parent ? this.#implicitParent(tx, req, parent.def, parent.spawn, defaults) : null;
      const root = this.#createPipeline(tx, {
        def, account: req.account, project: req.project, parent: parentTask, implicit: false, defaults,
        limits: roundLimits(tx.cfg, def, req.rounds), judge: req.judge ?? null, created_by: req.created_by,
        input: { value: req.input },
      });
      this.#createNode(root, firstNode(def), req.deps ?? [], req.created_by);
      return root;
    });
  }

  /** One transaction per event; effects issued after commit, in order, follow-ups in their own transactions. */
  async handle(ev: EngineEvent): Promise<void> {
    // A decision that needs an async answer (4d's steering: ports.chooseType) awaits it here,
    // before the transaction, and passes it to the decider as a fact.
    await this.#run((tx) => {
      switch (ev.kind) {
        case 'started': {
          const t = this.#task(ev.task);
          if (t.attempt !== ev.attempt) throw new Error(`started: task ${t.id} is on attempt ${t.attempt}, not ${ev.attempt}`);
          this.#setState(t.id, 'running', `attempt ${ev.attempt} started`);
          return;
        }
        case 'handoff': case 'verdict': case 'script': case 'user-check': case 'external':
          this.#apply(tx, planEvent(this.#ctx(ev.task), ev));
          return;
        case 'cancel':
          this.#apply(tx, this.#planCancel(ev.task));
          return;
        default:
          throw new NotRoutedYet(`${ev.kind} event`);
      }
    });
  }

  /** Apply a decider's plan: one transaction, then its effects and their follow-ups (§2.4). */
  async execute(plan: Plan): Promise<void> {
    await this.#run((tx) => this.#apply(tx, plan));
  }

  /**
   * queued → ready / dep-failed (4b), entering engine-run nodes and releasing joins, to a
   * fixpoint in one transaction. Returns the tasks this call moved to ready that are still ready:
   * only worker-performed ones (an agent type, a judge or a script).
   */
  promote(): TaskId[] {
    const moved: TaskId[] = [];
    this.#runSync((tx) => {
      for (;;) {
        let changed = false;
        for (const j of this.#releasableJoins()) {
          this.#apply(tx, planJoin(this.#ctx(j)));
          changed = true;
        }
        for (const id of promoteQueued(this.#store)) {
          if (!isEngineRun(this.#task(id))) {
            moved.push(id);
            continue;
          }
          const c = this.#ctx(id);
          this.#apply(tx, planEntry(c, this.#entryFacts(c, tx.cfg)));
          changed = true;
        }
        if (!changed) break;
      }
    });
    return moved.filter((id) => this.#store.tasks.get(id)?.state === 'ready');
  }

  /** ready → assigned: the scheduler's call (4b's claim; G29 replacement). */
  claim(task: TaskId): { attempt: number; replacement: boolean } {
    const t = this.#task(task);
    if (isEngineRun(t)) throw new Error(`claim: task ${task} (${t.node}) is run by fleetd, not a worker`);
    return claimTask(this.#store, task);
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
      const r = this.#task(root);
      this.#store.tasks.update(root, { notes: { ...asRecord(r.notes), [AHEAD_KEY]: { by, at: this.#clock.now() } } });
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Transactions, plan application, effects

  /** One transaction, then its (synchronous) effects; a failed effect is logged and the result stands. */
  #runSync<T>(fn: (tx: Tx) => T): T {
    const tx: Tx = { cfg: this.#config(), fx: [], allowAsync: false };
    const result = this.#store.tx(() => fn(tx));
    for (const e of tx.fx) {
      try {
        this.#issue(e);
      } catch (err) {
        this.#effectFailed(e, err);
      }
    }
    return result;
  }

  /** One transaction, then its effects in order, each async effect's follow-up in a transaction of its own. */
  async #run(fn: (tx: Tx) => void): Promise<void> {
    const tx: Tx = { cfg: this.#config(), fx: [], allowAsync: true };
    this.#store.tx(() => fn(tx));
    let failed: unknown;
    for (const e of tx.fx) {
      let follow: Plan | undefined;
      try {
        follow = await this.#issue(e);
      } catch (err) {
        this.#effectFailed(e, err);   // the step that needed its result does not happen
        continue;
      }
      if (follow === undefined) continue;
      const plan = follow;
      try {
        await this.#run((t) => this.#apply(t, plan));
      } catch (err) {
        failed ??= err;
      }
    }
    if (failed !== undefined) throw failed;
  }

  #issue(e: Effect): Plan | undefined | Promise<Plan | undefined> {
    const row = (): TaskRow => {
      if (!e.row) throw new Error(`effect ${e.op.op} has no task row`);
      return e.row;
    };
    switch (e.op.op) {
      case 'raise-issue': this.#ports.raiseIssue(e.op.issue); return undefined;
      case 'poll-external': this.#ports.pollExternal(row()); return undefined;
      case 'stop': this.#ports.stopTask(row(), e.op.why); return undefined;
      case 'write-artifact': this.#ports.writeArtifact(row(), e.op.name, e.op.value); return undefined;
      case 'commit-gate': {
        const t = row();
        const then = e.op.then;
        return this.#ports.commitGate(t).then(({ commit }): Plan => [{ op: 'set-last-gate', root: t.root, commit }, ...then]);
      }
    }
  }

  #effectFailed(e: Effect, err: unknown): void {
    log('error', 'template engine: an effect failed after its transaction committed', { op: e.op.op, task: e.row?.id, err });
  }

  #apply(tx: Tx, plan: Plan): void {
    for (const op of plan) this.#applyOp(tx, op);
  }

  #applyOp(tx: Tx, op: Op): void {
    if (isEffectOp(op)) {
      if (ASYNC_EFFECT_OPS.has(op.op) && !tx.allowAsync) throw new Error(`${op.op} is async: not allowed in assign or promote`);
      tx.fx.push({ op, row: 'task' in op ? this.#task(op.task) : undefined });
      return;
    }
    switch (op.op) {
      case 'state':
        this.#setState(op.task, op.to, op.reason);
        return;
      case 'escalate':
        this.#store.tasks.update(op.task, { trigger: op.trigger });
        this.#setState(op.task, 'escalated', op.reason);
        return;
      case 'advance': {
        const t = this.#task(op.from);
        const p = this.#pipeline(t.root);
        if (t.state !== 'done' || p.row.state !== 'open') return;          // a late follow-up: nothing to walk
        if (this.#store.tasks.dependents(t.id).some((d) => this.#task(d).root === t.root)) return;  // walked already
        const next = successor(p.def, t.node);
        if (next) this.#createNode(t.root, next, [t.id], CREATED_BY_FLEETD);
        else this.#applyOp(tx, { op: 'close', root: t.root, as: 'closed' });
        return;
      }
      case 'append': {
        const after = this.#task(op.after);
        this.#createNode(after.root, nodeDef(this.#pipeline(after.root).def, op.node), [after.id], CREATED_BY_FLEETD,
          { fields: op.fields });
        return;
      }
      case 'spawn':
        this.#spawn(tx, op.task, op.template, op.items);
        return;
      case 'close':
        this.#setState(op.root, op.as === 'closed' ? 'done' : 'cancelled', op.as === 'closed' ? 'pipeline closed' : 'pipeline cancelled');
        this.#store.pipelines.close(op.root, op.as);
        return;
      case 'set-last-gate':
        // A follow-up can land after a cancel closed the pipeline: a closed pipeline keeps its last gate.
        if (this.#store.pipelines.get(op.root)?.state === 'open') this.#store.pipelines.setLastGate(op.root, op.commit);
        return;
    }
  }

  /** setState plus started_at on the first running and ended_at on a terminal state. */
  #setState(id: TaskId, to: TaskState, reason?: string): void {
    this.#store.tasks.setState(id, to, reason);
    const now = this.#clock.now();
    if (to === 'running' && this.#task(id).started_at === null) this.#store.tasks.update(id, { started_at: now });
    if (TERMINAL.has(to)) this.#store.tasks.update(id, { ended_at: now });
  }

  // ---------------------------------------------------------------------------------------------
  // Records

  #createPipeline(tx: Tx, o: {
    def: TemplateDef; account: AccountName; project: ProjectKey | null; parent: TaskId | null; implicit: boolean;
    defaults: TaskDefaults; limits: Rounds; judge: 'project' | 'general' | null; created_by: string;
    input?: { value: unknown };
  }): TaskId {
    const root = this.#store.tasks.insert({
      template: o.def.name, node: '@root', fn: null, performer: null, seq: 0, parent: o.parent, project: o.project,
      state: 'running', created_by: o.created_by, judge: o.judge, ...o.defaults,
    });
    this.#store.tasks.update(root, { started_at: this.#clock.now() });
    this.#store.pipelines.create({
      root, template: o.def.name, template_def: structuredClone(o.def), account: o.account,
      ...(o.parent !== null ? { parent_task: o.parent } : {}), round_limits: o.limits, implicit_parent: o.implicit,
    });
    if (o.input) this.#applyOp(tx, { op: 'write-artifact', task: root, name: o.def.input, value: o.input.value });
    return root;
  }

  /** A node instance in the pipeline: the next seq, the root's project and task defaults. */
  #createNode(root: TaskId, n: NodeDef, deps: TaskId[], created_by: string,
    o: { state?: TaskState; reason?: string; fields?: AppendFields } = {}): TaskId {
    const r = this.#task(root);
    const performer = performerOf(n);
    const state = o.state ?? 'queued';
    const id = this.#store.tasks.insert({
      template: r.template, node: n.id, fn: n.function, root, parent: null, seq: this.#store.tasks.nextSeq(root),
      performer, agent_type: performer?.kind === 'agent' ? performer.type : null, project: r.project, state,
      reason: o.reason, in_artifacts: n.in ?? [], out_artifacts: n.out ?? [], created_by,
      max_attempts: r.max_attempts, budget_active_ms: r.budget_active_ms, priority: r.priority, ...o.fields,
    }, deps);
    if (TERMINAL.has(state)) {
      const now = this.#clock.now();
      this.#store.tasks.update(id, { started_at: now, ended_at: now });
    }
    return id;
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

  /** One child pipeline per item, in list order, under the spawn task (§3 Accounts: the parent's account). */
  #spawn(tx: Tx, spawnTask: TaskId, template: string, items: SpawnItem[]): void {
    const def = tx.cfg.templates.get(template);
    if (!def) throw new Error(`spawn: template ${template} is not loaded`);
    const s = this.#task(spawnTask);
    const parent = this.#pipeline(s.root);
    const pr = this.#task(s.root);
    const roots: TaskId[] = [];
    for (const item of items) {
      const root = this.#createPipeline(tx, {
        def, account: parent.row.account, project: pr.project, parent: spawnTask, implicit: false,
        defaults: { max_attempts: pr.max_attempts, budget_active_ms: pr.budget_active_ms, priority: pr.priority },
        limits: roundLimits(tx.cfg, def, undefined), judge: pr.judge, created_by: CREATED_BY_FLEETD, input: { value: item.input },
      });
      const deps = (item.deps ?? []).map((i) => roots[i] as TaskId);
      this.#createNode(root, firstNode(def), deps, CREATED_BY_FLEETD);
      roots.push(root);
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

  /** The decider's view of a node task; `node` is absent for a task with no template node (4d's ladder nodes). */
  #ctx(task: TaskId): NodeCtx {
    const t = this.#task(task);
    if (t.id === t.root) throw new Error(`task ${task} is a pipeline root, not a node`);
    const p = this.#pipeline(t.root);
    const node = p.def.nodes.find((n) => n.id === t.node);
    return { task: t, def: p.def, pipeline: p.row, ...(node ? { node } : {}) };
  }

  #entryFacts(c: NodeCtx, cfg: FleetConfig): EntryFacts {
    const n = c.node;
    if (n === undefined) throw new NotRoutedYet(`entry of task ${c.task.id} (${c.task.node}), not a template node`);
    if (n.function === 'spawn') {
      const spec = n.spawn as { template: string; over: string };
      const holder = latestDoneDeclaring(this.#store, c.task.root, spec.over);
      const items = holder ? parseSpawnItems(this.#ports.readArtifact(holder, spec.over))
        : { error: 'no completed node declares it' };
      return { kind: 'spawn', items, templateKnown: cfg.templates.has(spec.template) };
    }
    if (n.function === 'join') return { kind: 'join' };
    if (c.task.performer?.kind === 'external') return { kind: 'external' };
    return { kind: 'user', preApproved: n.approval === 'merge' ? this.#mergePreApproval(c, cfg) : null };
  }

  /** G15: merge.json `approval: standing` for the project, or an approveAhead for this root. */
  #mergePreApproval(c: NodeCtx, cfg: FleetConfig): string | null {
    const root = this.#task(c.pipeline.root);
    if (root.project !== null && cfg.projects.get(root.project)?.merge?.approval === 'standing') return 'merge approval standing';
    const ahead = asRecord(root.notes)[AHEAD_KEY] as { by?: string } | undefined;
    if (ahead) return `merge approved ahead by ${ahead.by ?? 'unknown'}`;
    return null;
  }

  /** Running joins whose own spawn instance (the latest before them) has every child closed or cancelled. */
  #releasableJoins(): TaskId[] {
    const out: TaskId[] = [];
    for (const j of this.#store.tasks.inState('running', 'join')) {
      const spawnNode = nodeDef(this.#pipeline(j.root).def, j.node).join;
      if (spawnNode === undefined) throw new Error(`join node ${j.node} names no spawn`);
      const spawn = this.#store.tasks.byRoot(j.root).filter((t) => t.node === spawnNode && t.seq < j.seq).at(-1);
      if (!spawn) throw new Error(`join task ${j.id}: no ${spawnNode} instance before it`);
      if (this.#store.pipelines.byParentTask(spawn.id).every((k) => k.state !== 'open')) out.push(j.id);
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
    const all: { pipeline: PipelineRow; open: TaskRow[] }[] = [];
    const visit = (r: TaskId): void => {
      all.push({ pipeline: this.#pipeline(r).row, open: this.#store.tasks.byRoot(r).filter((x) => !TERMINAL.has(x.state)) });
      for (const child of this.#store.tasks.children(r)) visit(child);
    };
    visit(root);
    return planCancel(all);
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

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
