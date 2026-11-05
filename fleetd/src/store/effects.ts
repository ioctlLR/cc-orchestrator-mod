// EffectRepo: the `effects` table, the outbox of the template engine's effect ops (STEP-2-PLAN.md
// §2.4, §3 0b, G45; DESIGN §8 Storage). The rules are pinned in the header of
// test/store/effects.test.ts; the engine's use of it in test/templates/outbox.test.ts.
// The op is stored verbatim as its JSON. `tries` counts how many times the row was issued (the
// live run plus each resume): issued() increments it, as a statement of its own, before the port
// call.

import type { TaskId } from '../domain.ts';
import type { EffectOp } from '../templates/plan.ts';
import type { Store } from './store.ts';
import { fromJson, orNull, toJson, type Raw, row, rows } from './json.ts';

export type EffectState = 'pending' | 'done' | 'failed';

export interface EffectRow {
  id: number; root: TaskId | null; task: TaskId | null; op: EffectOp; state: EffectState; tries: number;
  error: string | null; created_at: number; settled_at: number | null;
}

function toEffect(r: Raw): EffectRow {
  return {
    id: r.id as number,
    root: orNull<TaskId>(r.root),
    task: orNull<TaskId>(r.task),
    op: fromJson<EffectOp>(r.op) as EffectOp,
    state: r.state as EffectState,
    tries: Number(r.tries ?? 0),
    error: orNull<string>(r.error),
    created_at: r.created_at as number,
    settled_at: orNull<number>(r.settled_at),
  };
}

export class EffectRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** A pending row: tries 0, created_at now; joins an outer transaction. Returns its id. */
  add(op: EffectOp, task?: TaskId, root?: TaskId): number {
    const r = this.store.db.prepare(
      `INSERT INTO effects (root, task, op, state, tries, error, created_at, settled_at)
       VALUES (?, ?, ?, 'pending', 0, NULL, ?, NULL)`,
    ).run(root ?? null, task ?? null, toJson(op) as string, this.store.clock.now());
    return Number(r.lastInsertRowid);
  }

  get(id: number): EffectRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM effects WHERE id = ?', id);
    return r ? toEffect(r) : undefined;
  }

  /** The task's rows, in id order. */
  byTask(task: TaskId): EffectRow[] {
    return rows(this.store.db, 'SELECT * FROM effects WHERE task = ? ORDER BY id', task).map(toEffect);
  }

  /** The pending rows, in id order. */
  pending(): EffectRow[] {
    return rows(this.store.db, "SELECT * FROM effects WHERE state = 'pending' ORDER BY id").map(toEffect);
  }

  /**
   * Count one issue of a pending row (tries + 1) and return the row as it now is. The engine calls
   * it outside any transaction, just before the port call, so the count is durable even when the
   * process dies in the call. Throws on an unknown id and on a row that is not pending.
   */
  issued(id: number): EffectRow {
    const r = this.store.db.prepare("UPDATE effects SET tries = tries + 1 WHERE id = ? AND state = 'pending'").run(id);
    if (Number(r.changes) === 0) this.#refuse('issued', id);
    return this.get(id) as EffectRow;
  }

  /** state, settled_at = now, error (or null). Once only: throws on an unknown id and on a row not pending. */
  settle(id: number, state: 'done' | 'failed', error?: string): void {
    const r = this.store.db.prepare(
      "UPDATE effects SET state = ?, error = ?, settled_at = ? WHERE id = ? AND state = 'pending'",
    ).run(state, error ?? null, this.store.clock.now(), id);
    if (Number(r.changes) === 0) this.#refuse('settle', id);
  }

  #refuse(what: string, id: number): never {
    const cur = row(this.store.db, 'SELECT state FROM effects WHERE id = ?', id);
    if (!cur) throw new Error(`${what}: unknown effect ${id}`);
    throw new Error(`${what}: effect ${id} is ${String(cur.state)}, not pending`);
  }
}
