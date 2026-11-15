// closePort: FleetPorts' `cleanup` sub-port as fleetd wires it (STEP-2-PLAN §3 9b; DESIGN §4 Cleanup "On close",
// §9 completion; G46, G99, G240). The engine queues one `cleanup` effect at every pipeline close (an outbox row, so a
// crash between the close and the clean issues it again); this port is that effect:
//
// - G99: a directly assigned pipeline (not an implicit spec parent, not one fleetd created: a spawned card or QA run)
//   gets its completion, an issue event of kind 'completion' on its top-level pipeline's issue for its account,
//   raised with the effect's key (a re-issue appends no second event). Raised here rather than as an engine op: an
//   engine raise-issue at every close changes the effect lists the step-1 engine and outbox tests pin.
// - G46: then, in the background, 6d's Cleanup.cleanup(root), after the pipeline's live jobs have ended (the close's
//   own stop effects stop them; bounded by LIVE_WAIT_MS) and after every git act already queued on the root's
//   worktree (serial(): an attempt-end snapshot taken by the same close lands first, so no ref outlives the
//   cleanup). A failure is logged; startup cleanup takes what is left. settled() resolves once every cleanup this
//   port began has settled.

import type { AttemptHandle } from '../backends/types.ts';
import type { TaskId } from '../domain.ts';
import { serial } from '../git/snapshots.ts';
import type { Worktrees } from '../git/worktrees.ts';
import type { Cleanup } from '../runners/cleanup.ts';
import type { Store } from '../store/store.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import type { CleanupPort, IssuesPort } from './fleet-ports.ts';

/** How long a cleanup waits for the pipeline's live jobs to end before it removes their worktree anyway. */
export const LIVE_WAIT_MS = 30_000;
const LIVE_POLL_MS = 100;

/** The creator of a node or pipeline fleetd made itself (the engine's CREATED_BY_FLEETD). */
const FLEETD = 'fleetd';
const TASK_TEMPLATE = '@task';

export interface ClosePortDeps {
  store: Store;
  issues: IssuesPort;
  cleanup: Pick<Cleanup, 'cleanup'>;
  worktrees: Pick<Worktrees, 'envFor'>;
  /** Every backend's live handles. */
  live: () => AttemptHandle[];
  clock: Clock;
}

export interface ClosePort extends CleanupPort {
  /** Resolves once every cleanup begun so far has settled. */
  settled(): Promise<void>;
  /** Whether a cleanup of this root, begun here, has not settled. */
  closing(root: TaskId): boolean;
}

/** Up pipelines.parent_task to the pipeline that has none (one issue per top-level pipeline, §9). */
export function topRoot(store: Store, root: TaskId): TaskId {
  const seen = new Set<TaskId>();
  let cur = root;
  for (;;) {
    seen.add(cur);
    const parent = store.pipelines.get(cur)?.parent_task;
    if (parent === undefined || parent === null) return cur;
    const up = store.tasks.get(parent)?.root;
    if (up === undefined || seen.has(up)) return cur;
    cur = up;
  }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function closePort(d: ClosePortDeps): ClosePort {
  const running = new Set<Promise<void>>();
  const roots = new Map<TaskId, number>();

  const completion = (root: TaskId, key?: number): void => {
    const p = d.store.pipelines.get(root);
    const r = d.store.tasks.get(root);
    if (p === undefined || r === undefined || p.state === 'open') return;
    if (p.implicit_parent || r.created_by === FLEETD) return;
    const what = p.template === TASK_TEMPLATE ? `task ${root}` : `${p.template} pipeline ${root}`;
    const how = p.state === 'cancelled' ? 'cancelled' : 'done';
    // D-P7: a pipeline that returned its requirements tells its person why, whole: the writer's questions.
    const ret = (r.notes as { returned?: { summary?: unknown; task?: unknown } } | null)?.returned;
    const full = typeof ret?.task === 'number' && d.store.artifacts.get(ret.task as TaskId, 'returned.md') !== undefined
      ? `\n\nThe full questions: fleet_result task ${ret.task}, artifact returned.md.` : '';
    const text = typeof ret?.summary === 'string'
      ? `${what} returned your ${p.template === 'spec' ? 'requirements' : 'input'} with questions to settle before it can go on (assign it again once settled):\n${ret.summary}${full}`
      : `${what} ${how}.`;
    d.issues.raiseIssue({ account: p.account, kind: 'completion', root: topRoot(d.store, root), title: `Completed: ${what}`, text }, key);
  };

  const liveOf = (root: TaskId): AttemptHandle[] =>
    d.live().filter((h) => h.state() !== 'ended' && d.store.tasks.get(d.store.attempts.get(h.attemptId)?.task ?? -1)?.root === root);

  const clean = async (root: TaskId, key?: number): Promise<void> => {
    const end = d.clock.now() + LIVE_WAIT_MS;
    while (liveOf(root).length > 0 && d.clock.now() < end) await new Promise<void>((r) => { d.clock.setTimeout(r, LIVE_POLL_MS); });
    let gitDir: string | undefined;
    try {
      gitDir = d.worktrees.envFor(root).gitDir;
    } catch { /* no worktree record: nothing of git to wait for */ }
    const run = (): Promise<void> => d.cleanup.cleanup(root, key);
    await (gitDir === undefined ? run() : serial(gitDir, run));
  };

  return {
    cleanup(root: TaskId, key?: number): void {
      try {
        completion(root, key);
      } catch (e) {
        log('error', 'close: raising the completion failed', { root, err: errText(e) });
      }
      const p = clean(root, key).catch((e: unknown) => {
        log('warn', 'close: cleanup failed; startup cleanup retries it', { root, err: errText(e) });
      });
      running.add(p);
      roots.set(root, (roots.get(root) ?? 0) + 1);
      void p.finally(() => {
        running.delete(p);
        const n = (roots.get(root) ?? 1) - 1;
        if (n > 0) roots.set(root, n);
        else roots.delete(root);
      });
    },
    closing: (root: TaskId): boolean => roots.has(root),
    async settled(): Promise<void> {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
  };
}
