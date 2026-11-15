// A plan: the store changes and effects one event (or one engine-run entry) makes, as data
// (STEP-1-PLAN.md §2.4 "Plans and effects"). Deciders are pure functions returning a Plan
// (4c's plain paths in plain.ts; 4d's routing.ts, ladder.ts and delta.ts); engine.ts applies a
// plan's ops in order inside one store.tx and issues its effect ops after the commit, in order.
//
// Effect ops name tasks by id: the engine captures the row when it applies the op (so a row
// created earlier in the same plan can be named) and calls the port after the commit. An async
// effect may return a follow-up plan, which the engine applies in a transaction of its own
// once the effect resolves (commit-gate: store the commit, then `then`), so a step that depends
// on an effect's result is part of the follow-up and does not happen before it. An async effect
// that fails escalates at fleetd (4d ruling 3): an escalations row on the task it was issued for,
// whose trigger carries the op, so the rung's accept can re-issue it.
//
// Deciders read the store only through a View (read-only queries, no writes, no effects).

import type { FleetConfig, TemplateDef } from '../config/types.ts';
import type { AttemptFailure, CitationGroup, Outcome, Performer, RoundName, Rung, TaskId, TaskState } from '../domain.ts';
import type { EscalationRow } from '../store/escalations.ts';
import type { PipelineRow } from '../store/pipelines.ts';
import type { QuestionRow } from '../store/questions.ts';
import type { NewTask, TaskRow } from '../store/tasks.ts';
import type { IssueSpec, SpawnItem } from './ports.ts';

/** Task fields a created node may carry (§4 Revisions, Integrate: conflict groups ride in `notes`). */
export type AppendFields = Pick<NewTask, 'notes' | 'carry_snapshot' | 'rollback_to' | 'handoff' | 'in_artifacts' | 'out_artifacts'>;

/** Task fields a `set` op may patch. */
export type SetFields = Partial<Pick<TaskRow, 'handoff' | 'failed_attempts' | 'max_attempts' | 'notes' | 'trigger'>>;

/** A spawn item with resolved deps on existing pipeline roots (a delta's added cards, §4 Revisions). */
export type SpawnOpItem = SpawnItem & { roots?: TaskId[] };

/** The ladder record a rung node carries out (G19). */
export type LadderRecord = { kind: 'escalation'; id: number } | { kind: 'question'; id: number };

/** How an attempts row ends (§0 attempt; 4b note: every path that uses up an attempt ends its row). */
export interface AttemptEndOp { state: 'done' | 'failed' | 'cancelled'; outcome?: Outcome; ended_by?: string; failure?: AttemptFailure; handoff?: unknown }

export type Op =
  /** One state transition (the 4b table applies); `reason` lands in state_reason and task_events. */
  | { op: 'state'; task: TaskId; to: TaskState; reason?: string }
  /** running (or dep-failed) → escalated with its trigger, an escalations row, and the ladder from `rung`. */
  | { op: 'escalate'; task: TaskId; trigger: unknown; reason: string; rung: Rung }
  /** An escalations row on a task whose state does not change (a failed effect's gate), entering at `rung`. */
  | { op: 'ladder-open'; task: TaskId; trigger: unknown; rung: Rung }
  /** A questions row for the asking task and its rung node at `rung` (§4 Routing: a question starts at the judge). */
  | { op: 'ask'; task: TaskId; question: string; citations: CitationGroup[]; rung: Rung }
  /** The record climbs to `to`: its `rung` follows and the next rung node is created (G19). */
  | { op: 'climb'; record: LadderRecord; to: Rung }
  /** Withdraw an open question or a pending ask of a parked task whose session ended. */
  | { op: 'withdraw'; target: { kind: 'question' | 'ask'; id: number } }
  /** Close an escalations row (resolved) or a questions row (answered). */
  | { op: 'resolve'; record: LadderRecord; resolution: unknown; by?: Rung }
  /** End the task's running attempts row, if any; onAttemptEnded after the commit. */
  | { op: 'end-attempt'; task: TaskId; end: AttemptEndOp }
  /** Patch task fields. */
  | { op: 'set'; task: TaskId; fields: SetFields }
  /** Merge keys into a task's `notes` object (the pipeline root's notes hold per-pipeline records). */
  | { op: 'patch-notes'; task: TaskId; patch: Record<string, unknown> }
  /** Append `value` to the array at `notes[key]` (a record kept across events, e.g. D-P7's spec_approvals). */
  | { op: 'append-note'; task: TaskId; key: string; value: unknown }
  /** §5 lever 3: a new start of the queued task may run on its type's local_equivalent. */
  | { op: 'steer'; task: TaskId }
  /** The walk from a completed task (G4): its successor `queued` with dep on it, or the pipeline
   *  closes. A no-op unless the task is done and its pipeline open (a follow-up may land late). */
  | { op: 'advance'; from: TaskId }
  /** A send-back target alone, `queued` with its dep on `after` (same pipeline). */
  | { op: 'append'; after: TaskId; node: string; fields?: AppendFields }
  /** A template node instance with the given deps (a re-approval, a restart's tests); `write`
   *  stores artifacts on it (a re-approval carries the revised spec, §4 Revisions). */
  | { op: 'create-node'; root: TaskId; node: string; deps: TaskId[]; fields?: AppendFields; write?: { name: string; value: unknown; from?: TaskId }[] }
  /** One child pipeline per item under the spawn task, in list order (G5, §4 Templates). */
  | { op: 'spawn'; task: TaskId; template: string; items: SpawnOpItem[] }
  /** Close an open pipeline: root running → done ('closed') or → cancelled. */
  | { op: 'close'; root: TaskId; as: 'closed' | 'cancelled' }
  /** Cancel an open pipeline and its children as a root cancel does (stops included). */
  | { op: 'cancel-pipeline'; root: TaskId }
  /** Cancel the pipeline's open node tasks, stopping workers 'superseded' (§4 Revisions restart). */
  | { op: 'supersede'; root: TaskId; except: TaskId[] }
  | { op: 'bump-round'; root: TaskId; round: RoundName }
  | { op: 'reset-rounds'; root: TaskId }
  /** Owner, 2026-11-15: round_limits[round] + 1, for a rung's retry of a rounds-exhausted escalation. */
  | { op: 'grant-round'; root: TaskId; round: RoundName }
  | { op: 'set-reapproval'; root: TaskId; on: boolean }
  /** §4 Commits: the pipeline's last gate commit. */
  | { op: 'set-last-gate'; root: TaskId; commit: string }
  // ---- effects (issued after commit, in order) ----
  | { op: 'raise-issue'; issue: IssueSpec }
  | { op: 'poll-external'; task: TaskId }
  | { op: 'stop'; task: TaskId; why: 'cancel' | 'superseded' }
  /** `from`: a spawn's list holder, whose artifact-dir files the value cites (3d: copied into task's dir). */
  | { op: 'write-artifact'; task: TaskId; name: string; value: unknown; from?: TaskId }
  | { op: 'deliver-answer'; task: TaskId; answer: unknown }
  /** A user check's entry: ports.writeReport builds what the person reads (runners/check-report.ts); fire and forget. */
  | { op: 'write-report'; task: TaskId }
  /** §4 Cleanup (G46, G240): a closed pipeline's worktree, branch, refs/fleet/<root>/ and job dirs; queued by `close`. */
  | { op: 'cleanup'; root: TaskId }
  /** Async: ports.commitGate(task); follow-up [set-last-gate on its root, ...then]. */
  | { op: 'commit-gate'; task: TaskId; then: Plan }
  /** Async: ports.snapshotAndReset(root, to); follow-up `then`. `task` carries a failure's escalation. */
  | { op: 'snapshot-reset'; task: TaskId; root: TaskId; to: 'last_gate' | string; then: Plan }
  /** Async (3h, G483): ports.deliverDelta(spec, from) reads and checks `from`'s delta.json; follow-up planDelta's plan.
   *  `task` (= from, the decompose holding the delta) carries a refusal's escalation. */
  | { op: 'deliver-delta'; task: TaskId; spec: TaskId; from: TaskId };

export type Plan = Op[];

export const EFFECT_OPS = ['raise-issue', 'poll-external', 'stop', 'write-artifact', 'deliver-answer', 'cleanup', 'commit-gate',
  'snapshot-reset', 'deliver-delta', 'write-report'] as const;
export type EffectOp = Extract<Op, { op: typeof EFFECT_OPS[number] }>;
/** Effects that resolve later and carry a follow-up plan: only handle() and execute() may issue them.
 *  Their failure escalates at fleetd (ruling 3). */
export const ASYNC_EFFECT_OPS: ReadonlySet<EffectOp['op']> = new Set<EffectOp['op']>(['commit-gate', 'snapshot-reset', 'deliver-delta']);

export function isEffectOp(op: Op): op is EffectOp {
  return (EFFECT_OPS as readonly string[]).includes(op.op);
}

/** What deciders may read: queries only. The engine implements it over the store and ports. */
export interface View {
  cfg: FleetConfig;
  task(id: TaskId): TaskRow;
  pipeline(root: TaskId): PipelineRow;
  def(root: TaskId): TemplateDef;
  /** The pipeline's node tasks (the root container left out), by seq. */
  nodes(root: TaskId): TaskRow[];
  /** The pipelines spawned by tasks of this pipeline, by root. */
  children(root: TaskId): PipelineRow[];
  /** The pipelines spawned by one task. */
  spawned(task: TaskId): PipelineRow[];
  /** A query port: whether a rollback ref belongs to the pipeline (§4 Commits). */
  ownsRef(root: TaskId, ref: string): boolean;
  /** A query port: a task's declared artifact. */
  artifact(task: TaskRow, name: string): unknown;
  escalation(id: number): EscalationRow | undefined;
  /** The task's open escalations rows. */
  openEscalations(task: TaskId): EscalationRow[];
  /** The task's open questions rows. */
  openQuestions(task: TaskId): QuestionRow[];
  /** The ids of the task's pending asks (held tool calls, §6). */
  pendingAsks(task: TaskId): number[];
  question(id: number): QuestionRow | undefined;
  /** Whether steering is on for the account (§5 lever 3). */
  steering(account: string): boolean;
}

/** A rung node's performer (G19): the judge, the `fable` agent type, or the user. */
export function rungPerformer(rung: Rung): Performer {
  if (rung === 'judge') return { kind: 'judge' };
  if (rung === 'fable') return { kind: 'agent', type: 'fable' };
  if (rung === 'user') return { kind: 'user' };
  throw new Error('the fleetd rung has no node: fleetd is the engine');
}

/** Thrown for an event or path that is not routed in step 1. */
export class NotRoutedYet extends Error {
  constructor(what: string) {
    super(`${what}: not routed in step 1`);
    this.name = 'NotRoutedYet';
  }
}
