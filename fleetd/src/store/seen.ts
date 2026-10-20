// SeenRepo: what `unseen` returns and the per-account seen cursor (STEP-4-PLAN.md §3 F2; DESIGN
// §10 fleet_unseen, §9 Issues, §3 Parcels). The rules it implements are pinned in the header of
// test/store/seen.test.ts. Schema: SCHEMA_V4 (schema.sql.ts).
//
// Not wired into Store (no `store.seen`): callers build `new SeenRepo(store)`.

import type { AccountName, TaskId } from '../domain.ts';
import type { Store } from './store.ts';
import { orNull, row, rows } from './json.ts';

/** The issue_events kinds `unseen` returns. Producers import this name; they never retype it. */
export const UNSEEN_EVENT_KINDS: readonly ['completion', 'wait'] = ['completion', 'wait'];

/** The cap on one page of unseen items. */
export const UNSEEN_MAX = 100;

export type UnseenKind = 'completion' | 'wait' | 'parcel';

export interface UnseenItem {
  id: number; kind: UnseenKind; at: number; title: string; text: string;
  /** An event on a pipeline's issue: the issue's root; absent for a standalone issue and parcels. */
  root?: TaskId;
  /** Parcel only: the parcel id (same as id). */
  parcel?: number;
}

export interface UnseenPage { items: UnseenItem[]; more: boolean }

/** An unseen issue_events row, past the cursor and of an unseen kind. */
interface EventRow {
  id: number; issue: number; at: number; kind: 'completion' | 'wait';
  title: string; text: string; root: TaskId | null;
}

/** An unseen parcels row, past the cursor and addressed to the account. */
interface ParcelRow { id: number; sender: string; at: number }

export class SeenRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** The account's unseen page; the cursor does not move. */
  peek(account: AccountName): UnseenPage {
    const c = row(this.store.db, 'SELECT issue_event, parcel FROM seen_cursors WHERE account = ?', account);
    const evCur = Number(c?.issue_event ?? 0);
    const pCur = Number(c?.parcel ?? 0);

    // The account's unseen events, id order (by id, not time: a later-inserted row with an
    // earlier `at` must still show).
    const events = rows(this.store.db,
      `SELECT e.id, e.issue, e.at, e.kind, e.text, i.title, i.root
         FROM issue_events e JOIN issues i ON i.id = e.issue
        WHERE i.account = ? AND e.id > ? AND e.kind IN ('completion', 'wait')
        ORDER BY e.id`,
      account, evCur,
    ).map((r) => ({
      id: r.id as number,
      issue: r.issue as number,
      at: r.at as number,
      kind: r.kind as 'completion' | 'wait',
      title: r.title as string,
      text: r.text as string,
      root: orNull<TaskId>(r.root),
    }));

    // Newest wait per issue, decided over ALL the account's unseen rows (not per page): of an
    // issue's unseen waits only the highest id is ever an item; the older ones are passed for
    // good. Completions all show.
    const newestWait = new Map<number, number>();
    for (const e of events) if (e.kind === 'wait') {
      const cur = newestWait.get(e.issue);
      if (cur === undefined || e.id > cur) newestWait.set(e.issue, e.id);
    }
    const eventQueue = events.filter((e) => e.kind === 'completion' || newestWait.get(e.issue) === e.id);

    // The account's unseen parcels, id order (never ones it sent).
    const parcelQueue = rows(this.store.db,
      'SELECT id, sender, created_at AS at FROM parcels WHERE recipient = ? AND id > ? ORDER BY id',
      account, pCur,
    ).map((r) => ({ id: r.id as number, sender: r.sender as string, at: r.at as number }));

    // The page: each source is a queue in id order; take the head with the earlier `at` (either
    // on a tie) until UNSEEN_MAX items or both queues are empty. Each source's returned rows are
    // a prefix of it in id order, so nothing is skipped.
    const items: UnseenItem[] = [];
    let ei = 0;
    let pi = 0;
    while (items.length < UNSEEN_MAX && (ei < eventQueue.length || pi < parcelQueue.length)) {
      const e = eventQueue[ei];
      const p = parcelQueue[pi];
      if (p === undefined || (e !== undefined && e.at <= p.at)) {
        items.push(toEventItem(e!));
        ei++;
      } else {
        items.push(toParcelItem(p));
        pi++;
      }
    }
    const more = ei < eventQueue.length || pi < parcelQueue.length;
    items.sort((a, b) => a.at - b.at);
    return { items, more };
  }

  /** The same page as peek, then the cursor moves to the last id returned per source, one tx. */
  take(account: AccountName): UnseenPage {
    return this.store.tx(() => {
      const page = this.peek(account);
      if (page.items.length > 0) {
        const c = row(this.store.db, 'SELECT issue_event, parcel FROM seen_cursors WHERE account = ?', account);
        let ev = Number(c?.issue_event ?? 0);
        let p = Number(c?.parcel ?? 0);
        for (const i of page.items) {
          if (i.kind === 'parcel') p = Math.max(p, i.id);
          else ev = Math.max(ev, i.id);
        }
        this.store.db.prepare(
          `INSERT INTO seen_cursors (account, issue_event, parcel, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (account) DO UPDATE SET
             issue_event = excluded.issue_event,
             parcel = excluded.parcel,
             updated_at = excluded.updated_at`,
        ).run(account, ev, p, this.store.clock.now());
      }
      return page;
    });
  }
}

function toEventItem(e: EventRow): UnseenItem {
  const item: UnseenItem = { id: e.id, kind: e.kind, at: e.at, title: e.title, text: e.text };
  if (e.root !== null) item.root = e.root;
  return item;
}

function toParcelItem(p: ParcelRow): UnseenItem {
  return {
    id: p.id, kind: 'parcel', at: p.at,
    title: `Parcel from ${p.sender}`,
    text: `A parcel arrived from ${p.sender}.`,
    parcel: p.id,
  };
}
