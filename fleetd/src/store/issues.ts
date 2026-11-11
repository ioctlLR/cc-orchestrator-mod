// IssueRepo: issues, issue_events (STEP-1-PLAN.md §2.3; DESIGN §9: one issue per top-level
// pipeline or item). The rules it implements are pinned in the header of
// test/store/issues.test.ts.

import type { Store } from './store.ts';
import { orNull, type Raw, row, rows } from './json.ts';
import type { AccountName, TaskId } from '../domain.ts';

export type IssueState = 'open' | 'resolved';

export interface IssueRow {
  id: number; account: AccountName; kind: string; root: TaskId | null; standalone_key: string | null;
  title: string; state: IssueState; created_at: number; updated_at: number; resolved_at: number | null;
}

/** Exactly these three keys (strict deepEqual in the test). */
export interface IssueEvent { at: number; kind: string; text: string }

export interface RaiseIssue {
  account: AccountName; kind: string; root?: TaskId; standalone_key?: string; title: string; text: string;
  /** Set the existing issue's title to this call's (G415: by default only the call that creates it titles it). */
  retitle?: boolean;
}

function toIssue(r: Raw): IssueRow {
  return {
    id: r.id as number,
    account: r.account as AccountName,
    kind: r.kind as string,
    root: orNull<TaskId>(r.root),
    standalone_key: orNull<string>(r.standalone_key),
    title: r.title as string,
    state: r.state as IssueState,
    created_at: r.created_at as number,
    updated_at: r.updated_at as number,
    resolved_at: orNull<number>(r.resolved_at),
  };
}

export class IssueRepo {
  readonly store: Store;
  /** Called after a raise or an appended event lands (STEP-5-PLAN item 6: the issue's push); never for a re-issue. */
  onChange: ((id: number) => void) | undefined;
  /** Called after an issue is resolved (the scheduler retries its stalled script acts). */
  onResolved: ((id: number) => void) | undefined;

  constructor(store: Store) {
    this.store = store;
  }

  #changed(id: number): void {
    // After the outermost transaction: a raise inside a caller's tx that rolls back must not push. The listener re-reads.
    if (this.onChange !== undefined) { const f = this.onChange; setImmediate(() => f(id)); }
  }

  /**
   * Upsert by (account, root) or (account, standalone_key); exactly one of root / standalone_key or
   * throw. See the test header for create/update/reopen rules. Returns the issue id. `effect` is
   * the outbox row the raise was issued for (0b, §2.4): when an issue_events row already carries
   * it, the raise was made before (a re-issue after a crash) and changes nothing; its issue's id is
   * returned.
   */
  raise(i: RaiseIssue, effect?: number): number {
    const hasRoot = i.root !== undefined;
    const hasKey = i.standalone_key !== undefined;
    if (hasRoot === hasKey) throw new Error('raise: exactly one of root and standalone_key is required');
    let fresh = true;
    const out = this.store.tx(() => {
      if (effect !== undefined) {
        const done = row(this.store.db, 'SELECT issue FROM issue_events WHERE effect = ?', effect);
        if (done) { fresh = false; return done.issue as number; }
      }
      const at = this.store.clock.now();
      const existing = hasRoot
        ? row(this.store.db, 'SELECT id FROM issues WHERE account = ? AND root = ?', i.account, i.root as TaskId)
        : row(this.store.db, 'SELECT id FROM issues WHERE account = ? AND standalone_key = ?', i.account, i.standalone_key as string);
      let id: number;
      if (existing) {
        id = existing.id as number;
        if (i.retitle === true) {
          this.store.db.prepare(
            "UPDATE issues SET title = ?, updated_at = ?, state = 'open', resolved_at = NULL WHERE id = ?",
          ).run(i.title, at, id);
        } else {
          this.store.db.prepare("UPDATE issues SET updated_at = ?, state = 'open', resolved_at = NULL WHERE id = ?").run(at, id);
        }
      } else {
        const r = this.store.db.prepare(
          `INSERT INTO issues (account, kind, root, standalone_key, title, state, created_at, updated_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, 'open', ?, ?, NULL)`,
        ).run(
          i.account, i.kind, hasRoot ? (i.root as TaskId) : null, hasKey ? (i.standalone_key as string) : null,
          i.title, at, at,
        );
        id = Number(r.lastInsertRowid);
      }
      this.store.db.prepare('INSERT INTO issue_events (issue, at, kind, text, effect) VALUES (?, ?, ?, ?, ?)')
        .run(id, at, i.kind, i.text, effect ?? null);
      return id;
    });
    if (fresh) this.#changed(out);
    return out;
  }

  get(id: number): IssueRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM issues WHERE id = ?', id);
    return r ? toIssue(r) : undefined;
  }

  /** The issue's issue_events ordered by at then id. */
  events(id: number): IssueEvent[] {
    return rows(this.store.db, 'SELECT at, kind, text FROM issue_events WHERE issue = ? ORDER BY at, id', id)
      .map((r) => ({ at: r.at as number, kind: r.kind as string, text: r.text as string }));
  }

  /** Open issues ordered by id; of one account when given. */
  open(account?: AccountName): IssueRow[] {
    const sql = account === undefined
      ? "SELECT * FROM issues WHERE state = 'open' ORDER BY id"
      : "SELECT * FROM issues WHERE state = 'open' AND account = ? ORDER BY id";
    return rows(this.store.db, sql, ...(account === undefined ? [] : [account])).map(toIssue);
  }

  /**
   * Append one issue_events row (at = now) without touching the issue itself: its state, and so a
   * resolved issue stays resolved (F1's ff_done). Throws on an unknown issue.
   */
  appendEvent(issue: number, kind: string, text: string): void {
    this.store.tx(() => {
      if (!row(this.store.db, 'SELECT id FROM issues WHERE id = ?', issue)) throw new Error(`appendEvent: unknown issue ${issue}`);
      this.store.db.prepare('INSERT INTO issue_events (issue, at, kind, text) VALUES (?, ?, ?, ?)')
        .run(issue, this.store.clock.now(), kind, text);
    });
    this.#changed(issue);
  }

  /** state 'resolved', resolved_at = now; throws on an unknown issue and on one not open. */
  resolve(id: number): void {
    const at = this.store.clock.now();
    const r = this.store.db.prepare(
      "UPDATE issues SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'open'",
    ).run(at, id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT state FROM issues WHERE id = ?', id);
      if (!cur) throw new Error(`resolve: unknown issue ${id}`);
      throw new Error(`resolve: issue ${id} is ${cur.state}, not open`);
    }
    if (this.onResolved !== undefined) { const f = this.onResolved; setImmediate(() => f(id)); }
  }
}
