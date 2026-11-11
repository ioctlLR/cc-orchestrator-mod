// EscalationRepo: escalations (STEP-1-PLAN.md §2.3; DESIGN §4 Escalation ladder, G19). The
// rules it implements are pinned in the header of test/store/escalations.test.ts.
// escalations.task has no FK.

import type { Store } from './store.ts';
import { fromJson, orNull, toJson, type Raw, row, rows } from './json.ts';
import type { Rung, TaskId } from '../domain.ts';

export type EscalationState = 'open' | 'resolved';

export interface EscalationRow {
  id: number; task: TaskId; trigger: unknown; rung: Rung; state: EscalationState; resolution: unknown;
  created_at: number; resolved_at: number | null;
}

function toEscalation(r: Raw): EscalationRow {
  return {
    id: r.id as number,
    task: r.task as number,
    trigger: fromJson(r.trigger),
    rung: r.rung as Rung,
    state: r.state as EscalationState,
    resolution: fromJson(r.resolution),
    created_at: r.created_at as number,
    resolved_at: orNull(r.resolved_at),
  };
}

export class EscalationRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** state 'open', created_at now. Returns the id. */
  create(e: { task: TaskId; trigger: unknown; rung: Rung }): number {
    const at = this.store.clock.now();
    const r = this.store.db.prepare(
      `INSERT INTO escalations (task, trigger, rung, state, resolution, created_at, resolved_at)
       VALUES (?, ?, ?, 'open', NULL, ?, NULL)`,
    ).run(e.task, toJson(e.trigger), e.rung, at);
    return Number(r.lastInsertRowid);
  }

  get(id: number): EscalationRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM escalations WHERE id = ?', id);
    return r ? toEscalation(r) : undefined;
  }

  /** How many escalations, in any state, were opened on tasks of this pipeline at this node. */
  countAt(root: TaskId, node: string): number {
    const r = row(this.store.db,
      'SELECT COUNT(*) AS n FROM escalations e JOIN tasks t ON t.id = e.task WHERE t.root = ? AND t.node = ?', root, node);
    return Number(r?.n ?? 0);
  }

  /** Open escalations, all or of one task, by id. */
  open(task?: TaskId): EscalationRow[] {
    const sql = task !== undefined
      ? "SELECT * FROM escalations WHERE state = 'open' AND task = ? ORDER BY id"
      : "SELECT * FROM escalations WHERE state = 'open' ORDER BY id";
    return rows(this.store.db, sql, ...(task !== undefined ? [task] : [])).map(toEscalation);
  }

  /** Climb the ladder; throws unless open. */
  setRung(id: number, rung: Rung): void {
    const r = this.store.db.prepare(
      "UPDATE escalations SET rung = ? WHERE id = ? AND state = 'open'",
    ).run(rung, id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT state FROM escalations WHERE id = ?', id);
      if (!cur) throw new Error(`setRung: unknown escalation ${id}`);
      throw new Error(`setRung: escalation ${id} is ${cur.state}, not open`);
    }
  }

  /** state 'resolved', resolution, resolved_at = now; throws unless open. */
  resolve(id: number, resolution: unknown): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT state FROM escalations WHERE id = ?', id);
      if (!cur) throw new Error(`resolve: unknown escalation ${id}`);
      if (cur.state !== 'open') throw new Error(`resolve: escalation ${id} is ${cur.state}, not open`);
      this.store.db.prepare(
        "UPDATE escalations SET state = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?",
      ).run(toJson(resolution), this.store.clock.now(), id);
    });
  }
}
