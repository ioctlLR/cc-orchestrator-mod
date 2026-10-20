// A plan: the store changes and effects one event (or one engine-run entry) makes, as data
// (STEP-1-PLAN.md §2.4 "Plans and effects"). Deciders are pure functions returning a Plan
// (4c's plain paths in plain.ts; 4d's routing.ts, ladder.ts and delta.ts); engine.ts applies a
// plan's ops in order inside one store.tx and issues its effect ops after the commit, in order.
//
// Effect ops name tasks by id: the engine captures the row when it applies the op (so a row
// created earlier in the same plan can be named) and calls the port after the commit. An async
// effect may return a follow-up plan, which the engine applies in a transaction of its own
// once the effect resolves (commit-gate: store the commit, then `then`), so a step that depends
// on an effect's result is part of the follow-up and does not happen before it.

import type { TaskId, TaskState } from '../domain.ts';
import type { NewTask } from '../store/tasks.ts';
import type { IssueSpec, SpawnItem } from './ports.ts';

/** Task fields a send-back target may carry (§4 Revisions, Integrate: conflict groups ride in `notes`). */
export type AppendFields = Pick<NewTask, 'notes' | 'carry_snapshot' | 'rollback_to' | 'handoff'>;

export type Op =
  /** One state transition (the 4b table applies); `reason` lands in state_reason and task_events. */
  | { op: 'state'; task: TaskId; to: TaskState; reason?: string }
  /** running → escalated with its trigger. 4d's ladder takes the task from here (an escalations row). */
  | { op: 'escalate'; task: TaskId; trigger: unknown; reason: string }
  /** The walk from a completed task (G4): its successor `queued` with dep on it, or the pipeline
   *  closes. A no-op unless the task is done and its pipeline open (a follow-up may land late). */
  | { op: 'advance'; from: TaskId }
  /** A send-back target alone, `queued` with its dep on the check `after` (same pipeline). */
  | { op: 'append'; after: TaskId; node: string; fields?: AppendFields }
  /** One child pipeline per item under the spawn task, in list order (G5, §4 Templates). */
  | { op: 'spawn'; task: TaskId; template: string; items: SpawnItem[] }
  /** Close an open pipeline: root running → done ('closed') or → cancelled. */
  | { op: 'close'; root: TaskId; as: 'closed' | 'cancelled' }
  /** §4 Commits: the pipeline's last gate commit. */
  | { op: 'set-last-gate'; root: TaskId; commit: string }
  // ---- effects (issued after commit, in order) ----
  | { op: 'raise-issue'; issue: IssueSpec }
  | { op: 'poll-external'; task: TaskId }
  | { op: 'stop'; task: TaskId; why: 'cancel' | 'superseded' }
  | { op: 'write-artifact'; task: TaskId; name: string; value: unknown }
  /** Async: ports.commitGate(task); follow-up [set-last-gate on its root, ...then]. */
  | { op: 'commit-gate'; task: TaskId; then: Plan };

export type Plan = Op[];

export const EFFECT_OPS = ['raise-issue', 'poll-external', 'stop', 'write-artifact', 'commit-gate'] as const;
export type EffectOp = Extract<Op, { op: typeof EFFECT_OPS[number] }>;
/** Effects that resolve later and may carry a follow-up plan: only handle() and execute() may issue them. */
export const ASYNC_EFFECT_OPS: ReadonlySet<EffectOp['op']> = new Set<EffectOp['op']>(['commit-gate']);

export function isEffectOp(op: Op): op is EffectOp {
  return (EFFECT_OPS as readonly string[]).includes(op.op);
}

/** Thrown for an event or path that is 4d's (routing rules, the ladder, revisions, the delta). */
export class NotRoutedYet extends Error {
  constructor(what: string) {
    super(`${what}: routed by 4d (not built yet)`);
    this.name = 'NotRoutedYet';
  }
}
