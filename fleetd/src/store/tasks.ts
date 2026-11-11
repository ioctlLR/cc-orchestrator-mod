// TaskRepo: tasks, task_deps, task_events (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §4 Record and
// States, §5 ordering). The rules it implements are pinned in the header of
// test/store/tasks.test.ts; the transition table is 4b's, not this file's.

import type { Store } from './store.ts';
import { fromBool, fromJson, orNull, toBool, toJson, type Param, type Raw, row, rows } from './json.ts';
import { TERMINAL, type Fn, type Performer, type ProjectKey, type TaskId, type TaskState, type AccountName } from '../domain.ts';
import { assertTransition } from '../templates/states.ts';

export interface TaskRow {
  id: TaskId; project: ProjectKey | null; template: string; node: string; fn: Fn | null; root: TaskId;
  parent: TaskId | null; seq: number; performer: Performer | null; agent_type: string | null; model: string | null;
  judge: 'project' | 'general' | null; state: TaskState; state_reason: string | null; trigger: unknown; attempt: number;
  failed_attempts: number; max_attempts: number; priority: number; worktree: string | null; branch: string | null;
  /** The pipeline root's per-worktree admin dir (G154), beside worktree and branch; null elsewhere. */
  git_dir: string | null;
  in_artifacts: string[]; out_artifacts: string[];
  /** The explicit active-time budget (fleet_assign / create_task active_ms); null when none was given (G326). */
  budget_active_ms: number | null; created_by: string; handoff: unknown;
  notes: unknown; carry_snapshot: boolean; rollback_to: string | null; created_at: number; updated_at: number;
  started_at: number | null; ended_at: number | null;
}

/** What tasks.insert takes. `root` omitted means the task is its own root (the '@root' container). */
export interface NewTask {
  template: string; node: string; created_by: string; max_attempts: number; budget_active_ms: number | null;
  project?: ProjectKey | null; fn?: Fn | null; root?: TaskId; parent?: TaskId | null; seq?: number;
  performer?: Performer | null; agent_type?: string | null; model?: string | null;
  judge?: 'project' | 'general' | null; state?: TaskState; trigger?: unknown; priority?: number;
  worktree?: string | null; branch?: string | null; git_dir?: string | null; in_artifacts?: string[]; out_artifacts?: string[];
  handoff?: unknown; notes?: unknown; carry_snapshot?: boolean; rollback_to?: string | null;
  /** state_reason and the first task_events row's reason (null when omitted). */
  reason?: string;
}

export interface TaskEvent { at: number; from: TaskState | null; to: TaskState; reason: string | null }
export interface TaskChange { task: TaskId; to: TaskState; at: number }

const JSON_COLS = new Set(['performer', 'trigger', 'in_artifacts', 'out_artifacts', 'handoff', 'notes']);
const BOOL_COLS = new Set(['carry_snapshot']);
/** TaskRow keys update() may patch -> column name (never id, root or state). */
const PATCHABLE: Record<string, string> = {
  project: 'project', template: 'template', node: 'node', fn: 'function', parent: 'parent', seq: 'seq',
  performer: 'performer', agent_type: 'agent_type', model: 'model', judge: 'judge', state_reason: 'state_reason',
  trigger: 'trigger', attempt: 'attempt', failed_attempts: 'failed_attempts', max_attempts: 'max_attempts',
  priority: 'priority', worktree: 'worktree', branch: 'branch', git_dir: 'git_dir', in_artifacts: 'in_artifacts',
  out_artifacts: 'out_artifacts', budget_active_ms: 'budget_active_ms', created_by: 'created_by',
  handoff: 'handoff', notes: 'notes', carry_snapshot: 'carry_snapshot', rollback_to: 'rollback_to',
  started_at: 'started_at', ended_at: 'ended_at',
};

const TERMINAL_LIST = [...TERMINAL].map((s) => `'${s}'`).join(', ');

function toTask(r: Raw): TaskRow {
  return {
    id: r.id as number,
    project: orNull(r.project),
    template: r.template as string,
    node: r.node as string,
    fn: orNull(r.function),
    root: r.root as number,
    parent: orNull(r.parent),
    seq: Number(r.seq ?? 0),
    performer: fromJson<Performer>(r.performer),
    agent_type: orNull(r.agent_type),
    model: orNull(r.model),
    judge: orNull(r.judge),
    state: r.state as TaskState,
    state_reason: orNull(r.state_reason),
    trigger: fromJson(r.trigger),
    attempt: Number(r.attempt ?? 0),
    failed_attempts: Number(r.failed_attempts ?? 0),
    max_attempts: r.max_attempts as number,
    priority: Number(r.priority ?? 0),
    worktree: orNull(r.worktree),
    branch: orNull(r.branch),
    git_dir: orNull(r.git_dir),
    in_artifacts: fromJson<string[]>(r.in_artifacts) ?? [],
    out_artifacts: fromJson<string[]>(r.out_artifacts) ?? [],
    budget_active_ms: orNull<number>(r.budget_active_ms),
    created_by: r.created_by as string,
    handoff: fromJson(r.handoff),
    notes: fromJson(r.notes),
    carry_snapshot: fromBool(r.carry_snapshot),
    rollback_to: orNull(r.rollback_to),
    created_at: r.created_at as number,
    updated_at: r.updated_at as number,
    started_at: orNull(r.started_at),
    ended_at: orNull(r.ended_at),
  };
}

export class TaskRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  insert(t: NewTask, deps?: TaskId[]): TaskId {
    return this.store.tx(() => {
      const at = this.store.clock.now();
      const state = t.state ?? 'queued';
      const r = this.store.db.prepare(
        `INSERT INTO tasks (project, template, node, function, root, parent, seq, performer, agent_type, model,
           judge, state, state_reason, trigger, attempt, failed_attempts, max_attempts, priority, worktree, branch, git_dir,
           in_artifacts, out_artifacts, budget_active_ms, created_by, handoff, notes, carry_snapshot, rollback_to,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        t.project ?? null, t.template, t.node, t.fn ?? null, t.root ?? null, t.parent ?? null, t.seq ?? 0,
        toJson(t.performer), t.agent_type ?? null, t.model ?? null, t.judge ?? null, state, t.reason ?? null,
        toJson(t.trigger),
        t.max_attempts, t.priority ?? 0, t.worktree ?? null, t.branch ?? null, t.git_dir ?? null,
        toJson(t.in_artifacts ?? []), toJson(t.out_artifacts ?? []), t.budget_active_ms, t.created_by,
        toJson(t.handoff), toJson(t.notes), toBool(t.carry_snapshot), t.rollback_to ?? null, at, at,
      );
      const id = Number(r.lastInsertRowid);
      if (t.root === undefined) this.store.db.prepare('UPDATE tasks SET root = ? WHERE id = ?').run(id, id);
      this.store.db.prepare(
        'INSERT INTO task_events (task, at, from_state, to_state, reason) VALUES (?, ?, NULL, ?, ?)',
      ).run(id, at, state, t.reason ?? null);
      if (deps && deps.length > 0) this.addDeps(id, deps);
      return id;
    });
  }

  get(id: TaskId): TaskRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM tasks WHERE id = ?', id);
    return r ? toTask(r) : undefined;
  }

  /** Change state, set state_reason and updated_at, append a task_events row. Throws on an unknown id
   *  and on an illegal transition (4b's table, plus the max_attempts gate for failed → queued),
   *  writing nothing. */
  setState(id: TaskId, to: TaskState, reason?: string): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT * FROM tasks WHERE id = ?', id);
      if (!cur) throw new Error(`setState: unknown task ${id}`);
      assertTransition(cur.state as TaskState, to, {
        failed_attempts: Number(cur.failed_attempts ?? 0),
        max_attempts: cur.max_attempts as number,
      });
      const at = this.store.clock.now();
      this.store.db.prepare('UPDATE tasks SET state = ?, state_reason = ?, updated_at = ? WHERE id = ?')
        .run(to, reason ?? null, at, id);
      this.store.db.prepare(
        'INSERT INTO task_events (task, at, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)',
      ).run(id, at, cur.state as string, to, reason ?? null);
    });
  }

  /** Patch columns and set updated_at. Refuses `state` (use setState), `id` and `root`. */
  update(id: TaskId, patch: Partial<TaskRow>): void {
    const sets: string[] = [];
    const params: Param[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (key === 'state') throw new Error('update: state changes go through setState');
      const col = PATCHABLE[key];
      if (col === undefined) throw new Error(`update: cannot patch ${key}`);
      sets.push(`${col} = ?`);
      params.push(JSON_COLS.has(col) ? toJson(value)
        : BOOL_COLS.has(col) ? toBool(value as boolean)
          : (value as string | number | null));
    }
    sets.push('updated_at = ?');
    params.push(this.store.clock.now());
    const r = this.store.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    if (Number(r.changes) === 0) throw new Error(`update: unknown task ${id}`);
  }

  deps(id: TaskId): TaskId[] {
    return rows(this.store.db, 'SELECT dep FROM task_deps WHERE task = ? ORDER BY dep', id).map((r) => r.dep as number);
  }

  dependents(id: TaskId): TaskId[] {
    return rows(this.store.db, 'SELECT task FROM task_deps WHERE dep = ? ORDER BY task', id).map((r) => r.task as number);
  }

  /** Add dependency edges. Refuses a self-dependency or a cycle and then writes none of the batch. */
  addDeps(id: TaskId, deps: TaskId[]): void {
    this.store.tx(() => {
      // Validate the whole batch against the stored graph plus the batch's own edges first.
      const extra = new Map<TaskId, TaskId[]>();
      const reaches = (from: TaskId, target: TaskId): boolean => {
        const seen = new Set<TaskId>();
        const stack = [from];
        while (stack.length > 0) {
          const x = stack.pop() as TaskId;
          if (x === target) return true;
          if (seen.has(x)) continue;
          seen.add(x);
          stack.push(...this.deps(x), ...(extra.get(x) ?? []));
        }
        return false;
      };
      for (const dep of deps) {
        // id -> dep closes a cycle when dep already (transitively) depends on id.
        if (reaches(dep, id)) throw new Error(`addDeps: task ${id} -> ${dep} would make a cycle`);
        extra.set(id, [...(extra.get(id) ?? []), dep]);
      }
      const ins = this.store.db.prepare('INSERT OR IGNORE INTO task_deps (task, dep) VALUES (?, ?)');
      for (const dep of deps) ins.run(id, dep);
    });
  }

  /** The pipeline's tasks, its root container included, by seq then id. */
  byRoot(root: TaskId): TaskRow[] {
    return rows(this.store.db, 'SELECT * FROM tasks WHERE root = ? ORDER BY seq, id', root).map(toTask);
  }

  /** The seq a new task of the pipeline gets: 1 + the highest seq in it (1 when only the root exists). */
  nextSeq(root: TaskId): number {
    const r = row(this.store.db, 'SELECT MAX(seq) AS n FROM tasks WHERE root = ?', root);
    return Number(r?.n ?? 0) + 1;
  }

  /** Tasks in one state, optionally of one function, by id. */
  inState(state: TaskState, fn?: Fn): TaskRow[] {
    return fn === undefined
      ? rows(this.store.db, 'SELECT * FROM tasks WHERE state = ? ORDER BY id', state).map(toTask)
      : rows(this.store.db, 'SELECT * FROM tasks WHERE state = ? AND function = ? ORDER BY id', state, fn).map(toTask);
  }

  /** Queued tasks whose every dep is terminal and whose own pipeline is not waiting_reapproval. */
  readyCandidates(): TaskRow[] {
    return rows(this.store.db, 
      `SELECT t.* FROM tasks t
       WHERE t.state = 'queued'
         AND NOT EXISTS (SELECT 1 FROM task_deps d JOIN tasks x ON x.id = d.dep
                         WHERE d.task = t.id AND x.state NOT IN (${TERMINAL_LIST}))
         AND NOT EXISTS (SELECT 1 FROM pipelines p WHERE p.root = t.root AND p.waiting_reapproval = 1)
       ORDER BY t.id`,
    ).map(toTask);
  }

  /** State 'ready', priority DESC, created_at ASC, id ASC. */
  ready(): TaskRow[] {
    return rows(this.store.db, `SELECT * FROM tasks WHERE state = 'ready' ORDER BY priority DESC, created_at ASC, id ASC`)
      .map(toTask);
  }

  /** Roots of the pipelines whose parent_task is a task of this pipeline, ascending. */
  children(root: TaskId): TaskId[] {
    return rows(this.store.db, 
      `SELECT p.root FROM pipelines p JOIN tasks t ON t.id = p.parent_task WHERE t.root = ? ORDER BY p.root`,
      root,
    ).map((r) => r.root as number);
  }

  events(id: TaskId): TaskEvent[] {
    return rows(this.store.db, 'SELECT at, from_state, to_state, reason FROM task_events WHERE task = ? ORDER BY at, id', id)
      .map((r) => ({
        at: r.at as number,
        from: orNull<TaskState>(r.from_state),
        to: r.to_state as TaskState,
        reason: orNull<string>(r.reason),
      }));
  }

  /**
   * Node tasks (never an '@root' container, nor a spawn or join step, which the engine holds in
   * `running` while children work) of the account's pipelines, counted per state; states
   * with no task are absent. With `finishedSince`, a task counts when its pipeline is open or it
   * last changed at or after that time (so finished work ages out of a closed pipeline).
   */
  countByState(account: AccountName, finishedSince?: number): Partial<Record<TaskState, number>> {
    const where = finishedSince === undefined ? '' : "AND (p.state = 'open' OR t.updated_at >= ?)";
    const args: Param[] = finishedSince === undefined ? [account] : [account, finishedSince];
    const out: Partial<Record<TaskState, number>> = {};
    for (const r of rows(this.store.db,
      `SELECT t.state AS state, COUNT(*) AS n FROM tasks t
         JOIN pipelines p ON p.root = t.root
       WHERE p.account = ? AND t.node != '@root' AND (t.function IS NULL OR t.function NOT IN ('spawn', 'join')) ${where}
       GROUP BY t.state`,
      ...args,
    )) out[r.state as TaskState] = Number(r.n);
    return out;
  }

  /** task_events with at > since of tasks whose pipeline belongs to `account`, by at then event id. */
  changesSince(account: AccountName, since: number): TaskChange[] {
    return rows(this.store.db, 
      `SELECT e.task, e.to_state, e.at FROM task_events e
         JOIN tasks t ON t.id = e.task
         JOIN pipelines p ON p.root = t.root
       WHERE p.account = ? AND e.at > ?
       ORDER BY e.at, e.id`,
      account, since,
    ).map((r) => ({ task: r.task as number, to: r.to_state as TaskState, at: r.at as number }));
  }
}
