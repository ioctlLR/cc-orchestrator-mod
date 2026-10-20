// Store helpers for test/store/*.test.ts (STEP-1-PLAN.md §1 Test layout, §2.3).
//
// memoryStore(clock?) is Store.open(':memory:', clock): a migrated in-memory store. The
// seeders below build the fixtures several repo tests share (a pipeline root and its tasks).
// seedRootTask and seedPipeline write raw SQL through `store.db`, so a repo's tests depend only
// on Store (open, tx, db, clock) and that repo; seedTask goes through tasks.insert and is for
// tasks tests only.
//
// Pinned for 3b (the plan is silent; these are the simplest rules):
// - Store exposes `readonly db: DatabaseSync`, the open connection, and `readonly clock: Clock`,
//   the clock it was opened with (realClock when none was given). Tests use `db` only to seed
//   rows owned by another repo and to read or set columns no repo method covers.
// - NewTask (tasks.insert) requires `template`, `node`, `created_by`, `max_attempts` and
//   `budget_active_ms` (the engine fills the last two from policy.json, plan §3 4c); everything
//   else is optional: `state` defaults to 'queued', `seq` and `priority` to 0, `fn`/`project`/
//   `parent`/`performer`/... to null, `in_artifacts`/`out_artifacts` to [], `carry_snapshot` to
//   false. `root` omitted means the task is its own root (the G5 '@root' container).

import { Store } from '../../src/store/store.ts';
import type { Clock } from '../../src/util/clock.ts';
import type { AccountName, Fn, ProjectKey, TaskId, TaskState } from '../../src/domain.ts';

/** A nonzero start for FakeClock, so a 0-vs-unset timestamp bug shows. */
export const T0 = 1_700_000_000_000;

/** The policy.json defaults a seeded task carries (max_attempts 2, active_ms 45 min). */
export const SEED_MAX_ATTEMPTS = 2;
export const SEED_BUDGET_MS = 45 * 60_000;

export function memoryStore(clock?: Clock): Store {
  return Store.open(':memory:', clock);
}

/**
 * A pipeline root container task ('@root', no function, no performer, state running), its
 * `root` its own id, written with raw SQL. created_at/updated_at are the store's clock.now().
 */
export function seedRootTask(store: Store, opts: { template?: string; project?: ProjectKey | null } = {}): TaskId {
  const at = store.clock.now();
  const r = store.db.prepare(
    `INSERT INTO tasks (project, template, node, function, root, seq, state, priority, max_attempts,
       budget_active_ms, in_artifacts, out_artifacts, created_by, carry_snapshot, created_at, updated_at)
     VALUES (?, ?, '@root', NULL, NULL, 0, 'running', 0, ?, ?, '[]', '[]', 'test', 0, ?, ?)`,
  ).run(opts.project === undefined ? 'github/o/r' : opts.project, opts.template ?? 'software',
    SEED_MAX_ATTEMPTS, SEED_BUDGET_MS, at, at);
  const id = Number(r.lastInsertRowid);
  store.db.prepare('UPDATE tasks SET root = ? WHERE id = ?').run(id, id);
  return id;
}

/** A root container task plus its `pipelines` row, both raw SQL, in one transaction. */
export function seedPipeline(store: Store, opts: {
  account?: AccountName; template?: string; project?: ProjectKey | null;
  parent_task?: TaskId | null; waiting_reapproval?: boolean;
} = {}): TaskId {
  return store.tx(() => {
    const root = seedRootTask(store, { template: opts.template, project: opts.project });
    store.db.prepare(
      `INSERT INTO pipelines (root, template, template_def, account, parent_task, state, rounds,
         round_limits, implicit_parent, waiting_reapproval, created_at)
       VALUES (?, ?, '{}', ?, ?, 'open', '{"test":0,"review":0,"qa":0}', '{"test":3,"review":3,"qa":2}', 0, ?, ?)`,
    ).run(root, opts.template ?? 'software', opts.account ?? 'owner', opts.parent_task ?? null,
      opts.waiting_reapproval ? 1 : 0, store.clock.now());
    return root;
  });
}

/** Insert a node task in `root`'s pipeline through tasks.insert (tasks tests only). */
export function seedTask(store: Store, root: TaskId, opts: {
  node?: string; fn?: Fn; state?: TaskState; seq?: number; priority?: number; deps?: TaskId[];
} = {}): TaskId {
  return store.tasks.insert({
    template: 'software',
    node: opts.node ?? 'n',
    fn: opts.fn ?? 'produce',
    root,
    seq: opts.seq ?? 0,
    priority: opts.priority ?? 0,
    state: opts.state ?? 'queued',
    max_attempts: SEED_MAX_ATTEMPTS,
    budget_active_ms: SEED_BUDGET_MS,
    created_by: 'test',
  }, opts.deps);
}

/** Sorted copy, for comparing id sets. */
export function sorted<T extends number | string>(xs: readonly T[]): T[] {
  return [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
