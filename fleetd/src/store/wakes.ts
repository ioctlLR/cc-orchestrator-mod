// WakeRepo: wakes, wake_cursors, ff_requests and the wake floor (STEP-4-PLAN.md §3 F1; DESIGN §0
// wake, §2 chat sessions; G65, G67, G68, G88, G102). The rules it implements are pinned in the
// header of test/store/wakes.test.ts. Schema: SCHEMA_V3 (schema.sql.ts).
//
// A null project is keyed as '' in wake_cursors.project_key (one row for it, never a valid
// project key). The floor is the one row of wake_floor, written by migration 3.

import type { Store } from './store.ts';
import { fromBool, fromJson, orNull, type Raw, row, rows } from './json.ts';
import type { AccountName, ProjectKey, TaskId, TaskState } from '../domain.ts';

/** One task_events row, resolved for the renderer. */
export interface DigestChange {
  event: number; at: number; task: TaskId; root: TaskId; project: ProjectKey | null;
  node: string; to: TaskState; reason: string | null;
  /** 4b: the session id of the chat that created the pipeline (pipelines.created_session), or null. Part of the key. */
  creator: string | null;
}

export interface WakeRow {
  id: number; account: AccountName; project: ProjectKey | null;
  text: string; roots: TaskId[]; created_at: number; acked_at: number | null;
  /** 4b: the key's creator (DigestChange.creator), or null. */
  creator: string | null;
}

export type FfOutcome = 'ff' | 'dirty' | 'not-checked-out-moved' | 'diverged';
/** STEP-4-PLAN §2.2's four outcomes of a fast-forward. */
export const FF_OUTCOMES = ['ff', 'dirty', 'not-checked-out-moved', 'diverged'] as const satisfies readonly FfOutcome[];

export interface NewFfRequest {
  account: AccountName; project: ProjectKey; root: TaskId; target: string; head: string; checkout: string;
}

export interface FfRequestRow extends NewFfRequest {
  id: number; created_at: number; done_at: number | null; outcome: FfOutcome | null; done_head: string | null;
}

export interface LiveAttachment { id: string; project: ProjectKey | null; attached_at: number; session_id: string; notices: boolean }

/**
 * A digest key's wake_cursors.project_key: the project ('' for none), then `@<session>` when a chat created the
 * pipeline (4b). A project key holds no '@' ("<source>/<org>/<repo>"), so the two never collide.
 */
export const keyOf = (project: ProjectKey | null, creator: string | null = null): string =>
  (project ?? '') + (creator === null ? '' : `@${creator}`);
/** keyOf in SQL, over `r` (the root task) and `p` (its pipeline). */
const KEY_SQL = "COALESCE(r.project, '') || COALESCE('@' || p.created_session, '')";

function toWake(r: Raw): WakeRow {
  return {
    id: r.id as number,
    account: r.account as AccountName,
    project: orNull<ProjectKey>(r.project),
    text: r.text as string,
    roots: fromJson<TaskId[]>(r.roots) ?? [],
    created_at: r.created_at as number,
    acked_at: orNull<number>(r.acked_at),
    creator: orNull<string>(r.creator),
  };
}

function toFf(r: Raw): FfRequestRow {
  return {
    id: r.id as number,
    account: r.account as AccountName,
    project: r.project as ProjectKey,
    root: r.root as TaskId,
    target: r.target as string,
    head: r.head as string,
    checkout: r.checkout as string,
    created_at: r.created_at as number,
    done_at: orNull<number>(r.done_at),
    outcome: orNull<FfOutcome>(r.outcome),
    done_head: orNull<string>(r.done_head),
  };
}

export class WakeRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** The highest task_events id when migration 3 ran (0 when absent). */
  floor(): number {
    const r = row(this.store.db, 'SELECT event FROM wake_floor WHERE id = 1');
    return Number(r?.event ?? 0);
  }

  /**
   * The lowest event id any of the account's keys may still take: max(floor, the smallest cursor
   * of the account), where a project of the account's pipelines with no cursor row counts as 0.
   * pendingChanges starts its primary-key range there instead of scanning all of task_events.
   */
  private lowerBound(account: AccountName, floor: number): number {
    const r = row(this.store.db,
      `SELECT MIN(b) AS b FROM (
         SELECT event AS b FROM wake_cursors WHERE account = ?
         UNION ALL
         SELECT 0 AS b FROM pipelines p JOIN tasks r ON r.id = p.root
          WHERE p.account = ? AND NOT EXISTS (
            SELECT 1 FROM wake_cursors c WHERE c.account = p.account AND c.project_key = ${KEY_SQL})
       )`,
      account, account,
    );
    return Math.max(floor, Number(r?.b ?? 0));
  }

  /**
   * The task_events of the account's pipelines above max(cursor of (account, project), floor),
   * ascending event id; `project` is the pipeline root task's.
   */
  pendingChanges(account: AccountName): DigestChange[] {
    const floor = this.floor();
    return rows(this.store.db,
      `SELECT e.id AS event, e.at, e.task, t.root, r.project, t.node, e.to_state, e.reason, p.created_session
         FROM task_events e
         JOIN tasks t ON t.id = e.task
         JOIN pipelines p ON p.root = t.root
         JOIN tasks r ON r.id = p.root
         LEFT JOIN wake_cursors c ON c.account = p.account AND c.project_key = ${KEY_SQL}
        WHERE e.id > ? AND p.account = ? AND e.id > MAX(COALESCE(c.event, 0), ?)
        ORDER BY e.id`,
      this.lowerBound(account, floor), account, floor,
    ).map((r) => ({
      event: r.event as number,
      at: r.at as number,
      task: r.task as TaskId,
      root: r.root as TaskId,
      project: orNull<ProjectKey>(r.project),
      node: (r.node as string | null) ?? '',
      to: r.to_state as TaskState,
      reason: orNull<string>(r.reason),
      creator: orNull<string>(r.created_session),
    }));
  }

  /** The cursor of (account, project, creator); 0 when it has none. */
  cursor(account: AccountName, project: ProjectKey | null, creator: string | null = null): number {
    const r = row(this.store.db, 'SELECT event FROM wake_cursors WHERE account = ? AND project_key = ?', account, keyOf(project, creator));
    return r ? (r.event as number) : 0;
  }

  /** Move the cursor of (account, project, creator) to `event`; never back. */
  advance(account: AccountName, project: ProjectKey | null, event: number, creator: string | null = null): void {
    this.store.db.prepare(
      `INSERT INTO wake_cursors (account, project_key, event) VALUES (?, ?, ?)
       ON CONFLICT (account, project_key) DO UPDATE SET event = MAX(event, excluded.event)`,
    ).run(account, keyOf(project, creator), event);
  }

  /** A new wake, created now and not acked; returns its id. */
  addWake(w: { account: AccountName; project: ProjectKey | null; text: string; roots: TaskId[]; creator?: string | null }): number {
    const r = this.store.db.prepare(
      'INSERT INTO wakes (account, project, text, roots, created_at, acked_at, creator) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    ).run(w.account, w.project, w.text, JSON.stringify(w.roots), this.store.clock.now(), w.creator ?? null);
    return Number(r.lastInsertRowid);
  }

  get(id: number): WakeRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM wakes WHERE id = ?', id);
    return r ? toWake(r) : undefined;
  }

  /** The account's unacked wakes, ascending id. */
  unacked(account: AccountName): WakeRow[] {
    return rows(this.store.db, 'SELECT * FROM wakes WHERE account = ? AND acked_at IS NULL ORDER BY id', account).map(toWake);
  }

  /** Ack the listed ids that are the account's and unacked; the rest are ignored. Returns those acked, ascending. */
  ack(account: AccountName, ids: readonly number[]): number[] {
    if (ids.length === 0) return [];
    return this.store.tx(() => {
      const at = this.store.clock.now();
      const stmt = this.store.db.prepare('UPDATE wakes SET acked_at = ? WHERE id = ? AND account = ? AND acked_at IS NULL');
      const done: number[] = [];
      for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
        if (Number(stmt.run(at, id, account).changes) > 0) done.push(id);
      }
      return done;
    });
  }

  /** The account's attachments neither detached nor expired, newest first. */
  liveAttachments(account: AccountName): LiveAttachment[] {
    return rows(this.store.db,
      `SELECT id, project, attached_at, session_id, notices FROM attachments
        WHERE account = ? AND detached_at IS NULL AND expired_at IS NULL
        ORDER BY attached_at DESC, id DESC`,
      account,
    ).map((r) => ({
      id: r.id as string,
      project: orNull<ProjectKey>(r.project),
      attached_at: r.attached_at as number,
      session_id: r.session_id as string,
      notices: fromBool(r.notices),
    }));
  }

  /** A new fast-forward request, created now, not done; returns its id. */
  addFf(r: NewFfRequest): number {
    const res = this.store.db.prepare(
      `INSERT INTO ff_requests (account, project, root, target, head, checkout, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.account, r.project, r.root, r.target, r.head, r.checkout, this.store.clock.now());
    return Number(res.lastInsertRowid);
  }

  getFf(id: number): FfRequestRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM ff_requests WHERE id = ?', id);
    return r ? toFf(r) : undefined;
  }

  /** The newest request for this root, target and head, done or not (6d's merge, re-run after a crash). */
  ffFor(root: TaskId, target: string, head: string): FfRequestRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM ff_requests WHERE root = ? AND target = ? AND head = ? ORDER BY id DESC LIMIT 1', root, target, head);
    return r ? toFf(r) : undefined;
  }

  /** The account's requests not done, ascending id. */
  pendingFf(account: AccountName): FfRequestRow[] {
    return rows(this.store.db, 'SELECT * FROM ff_requests WHERE account = ? AND done_at IS NULL ORDER BY id', account).map(toFf);
  }

  /**
   * Record the first report of a request: true when written. An unknown id, another account's or
   * one already done → false. On true, the account's issue for the request's root (if any) gets one
   * 'ff_done' event; its state is left as it is.
   */
  finishFf(account: AccountName, id: number, outcome: FfOutcome, head: string | null): boolean {
    return this.store.tx(() => {
      const at = this.store.clock.now();
      const res = this.store.db.prepare(
        `UPDATE ff_requests SET done_at = ?, outcome = ?, done_head = ?
          WHERE id = ? AND account = ? AND done_at IS NULL`,
      ).run(at, outcome, head, id, account);
      if (Number(res.changes) === 0) return false;
      const ff = this.getFf(id)!;
      const issue = row(this.store.db, 'SELECT id FROM issues WHERE account = ? AND root = ?', account, ff.root);
      if (issue) {
        const text = `fast-forward of ${ff.target} in ${ff.project}: ${outcome}${head ? ` (head ${head})` : ''}`;
        this.store.issues.appendEvent(issue.id as number, 'ff_done', text);
      }
      return true;
    });
  }
}
