// Task state machine and DAG promotion (STEP-1-PLAN.md §3 4b; DESIGN.md §4 States, §0 attempt and
// park, §6 Replacement, G20, G29). The rules are pinned in the header of
// test/templates/states.test.ts.
//
// This file imports only types from src/store/* (plus the Store class, type-only, for the
// promote/claim/cancel parameters), so tasks.ts → states.ts is not a runtime import cycle.
// Nothing here arms a timer: a parked task has no timeout (DESIGN §4 States, §6).

import { TERMINAL, type TaskId, type TaskState } from '../domain.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';

/** 4b's legal table. Self-transitions are refused; done and cancelled accept nothing. */
export const TRANSITIONS: ReadonlyMap<TaskState, ReadonlySet<TaskState>> = new Map<TaskState, ReadonlySet<TaskState>>([
  ['queued', new Set<TaskState>(['ready', 'dep-failed', 'cancelled'])],
  ['ready', new Set<TaskState>(['assigned', 'cancelled'])],
  ['assigned', new Set<TaskState>(['running', 'queued', 'cancelled'])],
  ['running', new Set<TaskState>(['done', 'failed', 'needs-input', 'needs-approval', 'escalated', 'cancelled', 'queued'])],
  ['needs-input', new Set<TaskState>(['running', 'cancelled'])],
  ['needs-approval', new Set<TaskState>(['running', 'cancelled'])],
  ['escalated', new Set<TaskState>(['cancelled', 'queued'])],
  ['dep-failed', new Set<TaskState>(['queued', 'escalated', 'cancelled'])],
  ['failed', new Set<TaskState>(['queued'])],
  ['done', new Set<TaskState>()],
  ['cancelled', new Set<TaskState>()],
]);

/**
 * The states a retry applies to: those with a transition to queued, less assigned and running
 * (they requeue by an outage or a restart, not by a retry). Today: escalated, dep-failed, failed.
 */
export const RETRYABLE_STATES: ReadonlySet<TaskState> = new Set<TaskState>(
  [...TRANSITIONS]
    .filter(([from, to]) => to.has('queued') && from !== 'assigned' && from !== 'running')
    .map(([from]) => from),
);

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS.get(from)?.has(to) ?? false;
}

/**
 * Throws an Error naming both states when !canTransition(from, to). With `task`, also throws for
 * failed → queued when failed_attempts >= max_attempts (the table allows the pair; the row gates
 * it). The engine bumps failed_attempts before it requeues.
 */
export function assertTransition(from: TaskState, to: TaskState,
  task?: { failed_attempts: number; max_attempts: number }): void {
  if (!canTransition(from, to)) throw new Error(`illegal transition ${from} -> ${to}`);
  if (task && from === 'failed' && to === 'queued' && task.failed_attempts >= task.max_attempts) {
    throw new Error(`failed -> queued refused: ${task.failed_attempts} of ${task.max_attempts} attempts used`);
  }
}

/**
 * One store.tx: for each tasks.readyCandidates() row (queued, every dep terminal, pipeline not
 * waiting_reapproval) that `hold` does not keep queued, if any dep is failed or cancelled → dep-failed (G20) with a state_reason
 * naming that dep's id; else (every dep done) → ready. Returns only the ids newly ready.
 */
export function promote(store: Store, hold: (t: TaskRow) => boolean = () => false): TaskId[] {
  return store.tx(() => {
    const ready: TaskId[] = [];
    for (const t of store.tasks.readyCandidates()) {
      if (hold(t)) continue;   // 4d: held by a revision round (routing.ts revisionHolds); stays queued
      const dep = store.tasks.deps(t.id).find((d) => {
        const s = store.tasks.get(d)?.state;
        return s === 'failed' || s === 'cancelled';
      });
      if (dep !== undefined) {
        store.tasks.setState(t.id, 'dep-failed', `dep ${dep} is ${store.tasks.get(dep)?.state}`);
      } else {
        store.tasks.setState(t.id, 'ready');
        ready.push(t.id);
      }
    }
    return ready;
  });
}

/**
 * One store.tx: the task must be ready (else it throws, via the table). If the task has an
 * attempts row still `running` (an outage or a restart requeued it, G29) it returns
 * { attempt: that row's n, replacement: true }; otherwise { attempt: 1 + the highest n in
 * attempts (0 if none), replacement: false }. It sets tasks.attempt to that n and moves
 * ready → assigned. It never writes `attempts`: the runner (step 2) calls attempts.start for a
 * fresh attempt and attempts.addSession for a replacement.
 */
export function claim(store: Store, task: TaskId): { attempt: number; replacement: boolean } {
  return store.tx(() => {
    const t = store.tasks.get(task);
    if (!t) throw new Error(`claim: unknown task ${task}`);
    const running = store.db.prepare("SELECT n FROM attempts WHERE task = ? AND state = 'running'").get(task) as { n: number } | undefined;
    let attempt: number;
    let replacement: boolean;
    if (running) {
      attempt = Number(running.n);
      replacement = true;
    } else {
      const top = store.db.prepare('SELECT MAX(n) AS n FROM attempts WHERE task = ?').get(task) as { n: number | null } | undefined;
      attempt = Number(top?.n ?? 0) + 1;
      replacement = false;
    }
    store.tasks.setState(task, 'assigned');   // throws unless the task is ready
    store.tasks.update(task, { attempt });
    return { attempt, replacement };
  });
}

/**
 * Cancel one task (a pipeline's cascade is 4c's). A TERMINAL task is never changed: it returns
 * { changed: false, reason } (reason names its state) and writes nothing; any other state is
 * setState(id, 'cancelled', reason).
 */
export function cancel(store: Store, task: TaskId, reason?: string):
  { changed: true } | { changed: false; reason: string } {
  return store.tx(() => {
    const t = store.tasks.get(task);
    if (!t) throw new Error(`cancel: unknown task ${task}`);
    if (TERMINAL.has(t.state)) return { changed: false as const, reason: `task ${task} is already ${t.state}` };
    store.tasks.setState(task, 'cancelled', reason);
    return { changed: true as const };
  });
}
