// issue and mark_seen (STEP-5-PLAN §4, §5; DESIGN §10 fleet_issue, fleet_mark_seen): the uplink's own calls, not on
// the Unix socket. Both act for the attachment's account (the uplink's in-memory one, from the Google subject).
// - issue { id }: the issue row and its events; another account's issue answers exactly as an unknown id (404).
// - mark_seen { items: [{ kind, id }] }: the kinds and ids `unseen` returned. Seen is a cursor per source (seen.ts),
//   so each source's cursor moves to the highest id given, never back; every id must be the account's own (404).

import { z } from 'zod';

import { row } from '../../store/json.ts';
import type { IssueEvent, IssueRow } from '../../store/issues.ts';
import type { Store } from '../../store/store.ts';
import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, idSchema, notFound, strict } from './common.ts';

export interface IssueRes { issue: IssueRow; events: IssueEvent[] }

export function issueCall(deps: { store: Store }): CallSpec<{ id: number }, IssueRes> {
  return {
    name: 'issue',
    acting: false,
    schema: strict({ id: idSchema }),
    handler: (req, ctx) => {
      const issue = deps.store.issues.get(req.id);
      if (issue === undefined || issue.account !== attachmentAccount(ctx)) throw notFound(`issue ${req.id}`);
      return { issue, events: deps.store.issues.events(req.id) };
    },
  };
}

const itemSchema = strict({ kind: z.enum(['completion', 'wait', 'parcel']), id: idSchema });
type Item = z.infer<typeof itemSchema>;

export function markSeenCall(deps: { store: Store }): CallSpec<{ items: Item[] }, { ok: true }> {
  return {
    name: 'mark_seen',
    acting: false,
    schema: strict({ items: z.array(itemSchema).min(1).max(500) }),
    handler: (req, ctx) => {
      const account = attachmentAccount(ctx);
      const db = deps.store.db;
      // shortcut: a cursor marks every older item of its source seen too; per-item seen state needs its own table.
      let ev = 0;
      let parcel = 0;
      for (const it of req.items) {
        const own = it.kind === 'parcel'
          ? row(db, 'SELECT id FROM parcels WHERE id = ? AND recipient = ?', it.id, account)
          : row(db, 'SELECT e.id FROM issue_events e JOIN issues i ON i.id = e.issue WHERE e.id = ? AND i.account = ?', it.id, account);
        if (!own) throw notFound(`${it.kind} ${it.id}`);
        if (it.kind === 'parcel') parcel = Math.max(parcel, it.id);
        else ev = Math.max(ev, it.id);
      }
      db.prepare(
        `INSERT INTO seen_cursors (account, issue_event, parcel, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET
           issue_event = MAX(seen_cursors.issue_event, excluded.issue_event),
           parcel = MAX(seen_cursors.parcel, excluded.parcel),
           updated_at = excluded.updated_at`,
      ).run(account, ev, parcel, deps.store.clock.now());
      return { ok: true };
    },
  };
}
