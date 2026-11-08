// AskRepo: asks (STEP-1-PLAN.md §2.3; DESIGN §6 grey zone, §0 ask, §9). The rules it implements
// are pinned in the header of test/store/asks.test.ts. asks.task has no FK.

import type { Store } from './store.ts';
import { fromJson, orNull, toJson, type Raw, row, rows } from './json.ts';
import type { AccountName, TaskId } from '../domain.ts';

export type AskState = 'pending' | 'approved' | 'denied' | 'withdrawn';
export type AskScope = 'once' | 'task' | 'type';

export interface AskRow {
  id: number; task: TaskId; attempt: number | null; tool: string; input: unknown; input_key: string;
  scope_key: string; reason: string | null; routed_to: AccountName | null; state: AskState;
  scope: AskScope | null; answered_by: AccountName | null; deny_reason: string | null;
  raised_at: number; answered_at: number | null; issue_raised_at: number | null;
}

export interface NewAsk {
  task: TaskId; attempt?: number; tool: string; input: unknown; input_key: string; scope_key: string;
  reason: string; routed_to: AccountName;
}

export interface AskAnswer {
  state: 'approved' | 'denied'; scope?: AskScope; by: AccountName; deny_reason?: string;
}

function toAsk(r: Raw): AskRow {
  return {
    id: r.id as number,
    task: r.task as number,
    attempt: orNull(r.attempt),
    tool: r.tool as string,
    input: fromJson(r.input),
    input_key: r.input_key as string,
    scope_key: r.scope_key as string,
    reason: orNull(r.reason),
    routed_to: orNull(r.routed_to),
    state: r.state as AskState,
    scope: orNull(r.scope),
    answered_by: orNull(r.answered_by),
    deny_reason: orNull(r.deny_reason),
    raised_at: r.raised_at as number,
    answered_at: orNull(r.answered_at),
    issue_raised_at: orNull(r.issue_raised_at),
  };
}

export class AskRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** state 'pending', raised_at now. Returns the id. */
  create(a: NewAsk): number {
    const at = this.store.clock.now();
    const r = this.store.db.prepare(
      `INSERT INTO asks (task, attempt, tool, input, input_key, scope_key, reason, routed_to,
         state, scope, answered_by, deny_reason, raised_at, answered_at, issue_raised_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, NULL, NULL)`,
    ).run(
      a.task, a.attempt ?? null, a.tool, toJson(a.input), a.input_key, a.scope_key, a.reason,
      a.routed_to, at,
    );
    return Number(r.lastInsertRowid);
  }

  get(id: number): AskRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM asks WHERE id = ?', id);
    return r ? toAsk(r) : undefined;
  }

  /** Pending asks (of one account's routing when given), ordered by raised_at then id. */
  pending(routedTo?: AccountName): AskRow[] {
    const sql = routedTo !== undefined
      ? 'SELECT * FROM asks WHERE state = ? AND routed_to = ? ORDER BY raised_at, id'
      : 'SELECT * FROM asks WHERE state = ? ORDER BY raised_at, id';
    return rows(this.store.db, sql, 'pending', ...(routedTo !== undefined ? [routedTo] : [])).map(toAsk);
  }

  /** Set state, scope (null when absent), answered_by, deny_reason, answered_at = now. Throws unless pending. */
  answer(id: number, r: AskAnswer): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT state FROM asks WHERE id = ?', id);
      if (!cur) throw new Error(`answer: unknown ask ${id}`);
      if (cur.state !== 'pending') throw new Error(`answer: ask ${id} is ${cur.state}, not pending`);
      this.store.db.prepare(
        'UPDATE asks SET state = ?, scope = ?, answered_by = ?, deny_reason = ?, answered_at = ? WHERE id = ?',
      ).run(r.state, r.scope ?? null, r.by, r.deny_reason ?? null, this.store.clock.now(), id);
    });
  }

  /** pending -> withdrawn; a no-op on an ask that is no longer pending. */
  withdraw(id: number): void {
    this.store.db.prepare(
      "UPDATE asks SET state = 'withdrawn' WHERE id = ? AND state = 'pending'",
    ).run(id);
  }

  /** The newest ask of `task` for `tool` with this input_key (bootstrap asks reuse a pending or task-scoped one, G423). */
  latest(task: TaskId, tool: string, inputKey: string): AskRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM asks WHERE task = ? AND tool = ? AND input_key = ? ORDER BY id DESC LIMIT 1', task, tool, inputKey);
    return r ? toAsk(r) : undefined;
  }

  /** The oldest pending ask of `task` for `tool`, or undefined (the scheduler skips a root waiting on one). */
  pendingFor(task: TaskId, tool: string): AskRow | undefined {
    const r = row(this.store.db, "SELECT * FROM asks WHERE task = ? AND tool = ? AND state = 'pending' ORDER BY id LIMIT 1", task, tool);
    return r ? toAsk(r) : undefined;
  }

  /** Pending with issue_raised_at null (4b: only what a fleetd before 4b left); ordered by raised_at then id. */
  withoutIssue(): AskRow[] {
    return rows(this.store.db,
      "SELECT * FROM asks WHERE state = 'pending' AND issue_raised_at IS NULL ORDER BY raised_at, id",
    ).map(toAsk);
  }

  markIssueRaised(id: number, at: number): void {
    const r = this.store.db.prepare('UPDATE asks SET issue_raised_at = ? WHERE id = ?').run(at, id);
    if (Number(r.changes) === 0) throw new Error(`markIssueRaised: unknown ask ${id}`);
  }
}
