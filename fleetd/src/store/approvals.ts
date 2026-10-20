// ApprovalRepo: approvals (STEP-1-PLAN.md §2.3; DESIGN §6 Approval scope, Replacement, G29).
// A task-scope approval allows (task, tool, scope_key) for the rest of the task. A replacement
// approval allows one call (task, attempt, tool, input_key) in the attempt's replacement session
// and is consumed by it; an n+1 retry is another attempt and does not inherit it. Type-scope
// approvals are grants (GrantRepo). The rules are pinned in the header of
// test/store/approvals.test.ts.

import type { Store } from './store.ts';
import { row } from './json.ts';
import type { TaskId } from '../domain.ts';

export interface NewApproval {
  ask: number; task: TaskId; attempt: number | null; tool: string; scope_key: string; input_key: string;
}

export class ApprovalRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** A task-scope approval of (task, tool, scope_key); created_at now. Returns the id. */
  addTask(a: NewApproval): number {
    return this.#insert('task', a);
  }

  /** A one-shot replacement approval of (task, attempt, tool, input_key); created_at now. Returns the id. */
  addReplacement(a: NewApproval & { attempt: number }): number {
    return this.#insert('replacement', a);
  }

  /** Whether the task holds a task-scope approval of (tool, scope_key). */
  hasTask(task: TaskId, tool: string, scope_key: string): boolean {
    return row(this.store.db,
      "SELECT 1 AS x FROM approvals WHERE kind = 'task' AND task = ? AND tool = ? AND scope_key = ? LIMIT 1",
      task, tool, scope_key) !== undefined;
  }

  /**
   * Consume the oldest unconsumed replacement approval of (task, attempt, tool, input_key):
   * consumed_at = now. True if one was consumed. One conditional statement.
   */
  takeReplacement(task: TaskId, attempt: number, tool: string, input_key: string): boolean {
    const r = this.store.db.prepare(
      `UPDATE approvals SET consumed_at = ? WHERE id = (
         SELECT id FROM approvals
         WHERE kind = 'replacement' AND task = ? AND attempt = ? AND tool = ? AND input_key = ? AND consumed_at IS NULL
         ORDER BY id LIMIT 1)`,
    ).run(this.store.clock.now(), task, attempt, tool, input_key);
    return Number(r.changes) > 0;
  }

  #insert(kind: 'task' | 'replacement', a: NewApproval): number {
    const r = this.store.db.prepare(
      `INSERT INTO approvals (ask, task, attempt, kind, tool, scope_key, input_key, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(a.ask, a.task, a.attempt, kind, a.tool, a.scope_key, a.input_key, this.store.clock.now());
    return Number(r.lastInsertRowid);
  }
}
