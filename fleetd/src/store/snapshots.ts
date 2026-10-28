// SnapshotRepo: the `snapshots` rows and the attempts' `policy_violations` that a snapshot or a gate
// commit finds (STEP-2-PLAN.md §3 2c; DESIGN §4 Commits and snapshots, §8). The rules are pinned in
// the header of test/store/snapshots.test.ts. Schema v1 has no unique index on (attempt, seq) or on
// ref, so add checks both inside its transaction. Reached as `store.snapshots`; the tests also build
// it directly. The git side is src/git/{commits,snapshots}.ts.

import type { TaskId } from '../domain.ts';
import type { Store } from './store.ts';
import { fromJson, type Raw, row, rows } from './json.ts';

export interface SnapshotRow { id: number; attempt: number; seq: number; ref: string; tree: string; created_at: number }

/** `path-encoding`: an untracked path that is not UTF-8, left out (its path in git's C-quoted form). */
export interface Violation { kind: 'gitignore' | 'gitlink' | 'nested-repo' | 'path-encoding'; path: string; [k: string]: unknown }

export interface NewSnapshot { attempt: number; seq: number; ref: string; tree: string; violations?: Violation[] }

export class SnapshotRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** 1 + the attempt's highest seq; 1 when it has none. */
  nextSeq(attempt: number): number {
    const r = row(this.store.db, 'SELECT MAX(seq) AS seq FROM snapshots WHERE attempt = ?', attempt);
    return Number(r?.seq ?? 0) + 1;
  }

  /** Inserts the row and appends `violations` to the attempt, in one transaction; returns the row id. */
  add(s: NewSnapshot): number {
    return this.store.tx(() => {
      if (!row(this.store.db, 'SELECT id FROM attempts WHERE id = ?', s.attempt)) throw new Error(`snapshots.add: unknown attempt ${s.attempt}`);
      if (row(this.store.db, 'SELECT id FROM snapshots WHERE attempt = ? AND seq = ?', s.attempt, s.seq)) {
        throw new Error(`snapshots.add: attempt ${s.attempt} already has a snapshot ${s.seq}`);
      }
      if (row(this.store.db, 'SELECT id FROM snapshots WHERE ref = ?', s.ref)) throw new Error(`snapshots.add: ${s.ref} is already recorded`);
      const r = this.store.db.prepare('INSERT INTO snapshots (attempt, seq, ref, tree, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(s.attempt, s.seq, s.ref, s.tree, this.store.clock.now());
      if (s.violations !== undefined && s.violations.length > 0) this.addViolations(s.attempt, s.violations);
      return Number(r.lastInsertRowid);
    });
  }

  /** Appends to the attempt's policy_violations (a JSON array), never replacing; an empty list changes nothing. */
  addViolations(attempt: number, v: Violation[]): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT policy_violations AS v FROM attempts WHERE id = ?', attempt);
      if (!cur) throw new Error(`addViolations: unknown attempt ${attempt}`);
      if (v.length === 0) return;
      const old = fromJson<unknown>(cur.v);
      const list: unknown[] = Array.isArray(old) ? old : old === null ? [] : [old];
      this.store.db.prepare('UPDATE attempts SET policy_violations = ? WHERE id = ?').run(JSON.stringify([...list, ...v]), attempt);
    });
  }

  get(id: number): SnapshotRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM snapshots WHERE id = ?', id);
    return r ? toSnapshot(r) : undefined;
  }

  byRef(ref: string): SnapshotRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM snapshots WHERE ref = ? ORDER BY id LIMIT 1', ref);
    return r ? toSnapshot(r) : undefined;
  }

  /** The attempt's rows by seq. */
  forAttempt(attempt: number): SnapshotRow[] {
    return rows(this.store.db, 'SELECT * FROM snapshots WHERE attempt = ? ORDER BY seq', attempt).map(toSnapshot);
  }

  /** Every row whose attempt's task has root `root`, by id. */
  forRoot(root: TaskId): SnapshotRow[] {
    return rows(this.store.db,
      `SELECT s.* FROM snapshots s JOIN attempts a ON a.id = s.attempt JOIN tasks t ON t.id = a.task
       WHERE t.root = ? ORDER BY s.id`, root).map(toSnapshot);
  }

  /**
   * The pipeline's latest attempt (by start) whose task is not `except` and not a judge's: the worker
   * whose tree a gate or a reset snapshot holds (G166). Undefined when there is none.
   */
  workerAttempt(root: TaskId, except?: TaskId): number | undefined {
    const all = rows(this.store.db,
      `SELECT a.id AS id, a.task AS task, t.performer AS performer FROM attempts a JOIN tasks t ON t.id = a.task
       WHERE t.root = ? ORDER BY a.id DESC`, root);
    for (const r of all) {
      if (except !== undefined && r.task === except) continue;
      const performer = fromJson<{ kind?: unknown }>(r.performer);
      if (performer?.kind === 'judge') continue;
      return r.id as number;
    }
    return undefined;
  }
}

function toSnapshot(r: Raw): SnapshotRow {
  return {
    id: r.id as number,
    attempt: r.attempt as number,
    seq: r.seq as number,
    ref: r.ref as string,
    tree: r.tree as string,
    created_at: r.created_at as number,
  };
}
