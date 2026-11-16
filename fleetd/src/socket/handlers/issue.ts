// issue, issue_open, issues, issue_link and mark_seen (STEP-5-PLAN §4, §5, items 8–9; DESIGN §9 the inbox, §10
// fleet_issue, fleet_mark_seen). issue, issue_open, issues and issue_link are the uplink's own calls, not on the Unix
// socket; mark_seen is on both. All act for the attachment's account (the uplink's in-memory one, from the Google
// subject); another account's issue answers exactly as an unknown id (404).
// - issue { id, nonce? }: the issue row, its events and what is pending on it for its person (asks, questions to the
//   person, user checks), so the web app renders buttons from ids; a check carries the actions fleetd accepts on it
//   (check-actions.ts), so the buttons match what approve and deny will take. With `nonce`, `link` says whether it is the issue's
//   chat-link nonce (DESIGN §9 "Opening a chat": a forged link fails the check).
// - issue_open { id }: the same, and the issue's events so far become seen (web app: opening an item marks it seen).
// - issues {}: the inbox list, open issues and those resolved in the last INBOX_RESOLVED_DAYS, newest change first.
// - issue_link { id }: the issue's chat-link nonce, made on first use.
// - mark_seen { items: [{ kind, id }] }: the kinds and ids `unseen` returned. Seen is a cursor per source (seen.ts),
//   so each source's cursor moves to the highest id given, never back; every id must be the account's own (404).

import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { AccountName, TaskId } from '../../domain.ts';
import { topRoot } from '../../ports/close.ts';
import { row, rows } from '../../store/json.ts';
import type { IssueEvent, IssueRow } from '../../store/issues.ts';
import { SeenRepo } from '../../store/seen.ts';
import type { Store } from '../../store/store.ts';
import type { CallSpec } from '../protocol.ts';
import { checkOptions, type CheckAction } from './check-actions.ts';
import { attachmentAccount, conflict, idSchema, notFound, routedToOf, strict } from './common.ts';

/** How long a resolved issue stays in the inbox list. shortcut: fixed here until policy.json's inbox expiry (item 12). */
export const INBOX_RESOLVED_DAYS = 7;
export const INBOX_MAX = 100;

export type Pending =
  | { kind: 'ask'; id: number; task: TaskId; node: string; tool: string; scope_key: string; reason: string | null }
  | { kind: 'question'; id: number; task: TaskId; node: string; question: string }
  | { kind: 'check'; task: TaskId; node: string; actions: CheckAction[] };

export interface IssueRes {
  issue: IssueRow; events: IssueEvent[]; pending: Pending[];
  /** The issue's pipeline's project (owner, 2026-11-08); null for a standalone issue or a pipeline with none. */
  project: string | null;
  /** D-P7: whether the issue's pipeline is still open (the web app offers Cancel pipeline on a drafted spec while it is). */
  pipeline_open: boolean;
  /** Only when the call carried a nonce: whether it is this issue's chat-link nonce. */
  link?: 'verified' | 'not-verified';
}

interface IssueDeps { store: Store; config: () => FleetConfig }

function ownIssue(store: Store, id: number, account: AccountName): IssueRow {
  const issue = store.issues.get(id);
  if (issue === undefined || issue.account !== account) throw notFound(`issue ${id}`);
  return issue;
}

/** What waits on this issue's person, in its pipeline tree: none for a standalone issue. */
export function pendingOf(store: Store, cfg: FleetConfig, issue: IssueRow): Pending[] {
  if (issue.root === null) return [];
  // Asks and completions raise on the top root, a user check on its own pipeline's root (templates/plain.ts):
  // both sides go to the top, so a check in a child pipeline shows on its issue.
  const root = topRoot(store, issue.root);
  const inTree = (task: TaskId): { node: string } | undefined => {
    const t = store.tasks.get(task);
    return t !== undefined && topRoot(store, t.root) === root ? t : undefined;
  };
  const out: Pending[] = [];
  for (const a of store.asks.pending(issue.account)) {
    const t = inTree(a.task);
    if (t) out.push({ kind: 'ask', id: a.id, task: a.task, node: t.node, tool: a.tool, scope_key: a.scope_key, reason: a.reason });
  }
  for (const q of store.questions.open()) {
    if (q.rung !== 'user') continue;
    const t = inTree(q.task);
    const p = t && store.pipelines.get(store.tasks.get(q.task)!.root);
    if (t && p && routedToOf(cfg, p) === issue.account) out.push({ kind: 'question', id: q.id, task: q.task, node: t.node, question: q.question });
  }
  for (const c of store.tasks.inState('needs-approval', 'check')) {
    if (c.performer?.kind !== 'user' || store.pipelines.get(c.root)?.account !== issue.account) continue;
    if (inTree(c.id)) out.push({ kind: 'check', task: c.id, node: c.node, actions: checkOptions(store, c).actions });
  }
  return out;
}

const projectOf = (store: Store, issue: IssueRow): string | null =>
  issue.root === null ? null : store.tasks.get(issue.root)?.project ?? null;

const detail = (d: IssueDeps, issue: IssueRow): IssueRes =>
  ({ issue, events: d.store.issues.events(issue.id), pending: pendingOf(d.store, d.config(), issue), project: projectOf(d.store, issue),
    pipeline_open: issue.root !== null && d.store.pipelines.get(issue.root)?.state === 'open' });

const nonceOf = (store: Store, id: number): string | null =>
  (row(store.db, 'SELECT nonce FROM issues WHERE id = ?', id)?.nonce as string | null | undefined) ?? null;

export function issueCall(deps: IssueDeps): CallSpec<{ id: number; nonce?: string }, IssueRes> {
  return {
    name: 'issue',
    acting: false,
    schema: strict({ id: idSchema, nonce: z.string().max(200).optional() }),
    handler: (req, ctx) => {
      const issue = ownIssue(deps.store, req.id, attachmentAccount(ctx));
      const res = detail(deps, issue);
      if (req.nonce === undefined) return res;
      const want = nonceOf(deps.store, issue.id);
      return { ...res, link: want !== null && want === req.nonce ? 'verified' : 'not-verified' };
    },
  };
}

export function issueOpenCall(deps: IssueDeps): CallSpec<{ id: number }, IssueRes> {
  return {
    name: 'issue_open',
    acting: false,
    schema: strict({ id: idSchema }),
    handler: (req, ctx) => {
      const issue = ownIssue(deps.store, req.id, attachmentAccount(ctx));
      new SeenRepo(deps.store).markIssue(issue.id);
      return detail(deps, issue);
    },
  };
}

export interface InboxItem {
  id: number; kind: string; title: string; state: IssueRow['state']; updated_at: number;
  project: string | null;
  /** Has events this person has not seen (past both the account's cursor and the issue's own seen mark). */
  unseen: boolean;
  pending: number;
  last: string;
}

export function issuesCall(deps: IssueDeps): CallSpec<Record<string, never>, { items: InboxItem[] }> {
  return {
    name: 'issues',
    acting: false,
    schema: strict({}),
    handler: (_req, ctx) => {
      const account = attachmentAccount(ctx);
      const since = deps.store.clock.now() - INBOX_RESOLVED_DAYS * 86_400_000;
      const cur = Number(row(deps.store.db, 'SELECT issue_event FROM seen_cursors WHERE account = ?', account)?.issue_event ?? 0);
      const ids = rows(deps.store.db,
        `SELECT id FROM issues WHERE account = ? AND (state = 'open' OR updated_at >= ?) ORDER BY updated_at DESC, id DESC LIMIT ?`,
        account, since, INBOX_MAX).map((r) => r.id as number);
      const items = ids.map((id) => {
        const issue = deps.store.issues.get(id)!;
        const s = row(deps.store.db,
          `SELECT MAX(e.id) AS top, (SELECT event FROM issue_seen WHERE issue = ?) AS seen FROM issue_events e WHERE e.issue = ?`, id, id);
        const top = Number(s?.top ?? 0);
        const last = deps.store.issues.events(id).at(-1)?.text ?? '';
        return {
          id, kind: issue.kind, title: issue.title, state: issue.state, updated_at: issue.updated_at, project: projectOf(deps.store, issue),
          unseen: top > Math.max(cur, Number(s?.seen ?? 0)), pending: pendingOf(deps.store, deps.config(), issue).length,
          last: last.length > 200 ? `${last.slice(0, 199)}…` : last,
        };
      });
      return { items };
    },
  };
}

/** The web app's Dismiss (owner, 2026-11-06): resolves an open issue with nothing waiting on its person; the inbox drops it after INBOX_RESOLVED_DAYS. */
export function issueDismissCall(deps: IssueDeps): CallSpec<{ id: number }, { id: number; state: 'resolved' }> {
  return {
    name: 'issue_dismiss',
    acting: false,
    schema: strict({ id: idSchema }),
    handler: (req, ctx) => {
      const issue = ownIssue(deps.store, req.id, attachmentAccount(ctx));
      if (issue.state !== 'open') throw conflict(`issue ${issue.id} is already ${issue.state}`);
      if (pendingOf(deps.store, deps.config(), issue).length > 0) throw conflict('something still waits on you here: answer or approve it first');
      deps.store.tx(() => { deps.store.issues.resolve(issue.id); new SeenRepo(deps.store).markIssue(issue.id); });
      return { id: issue.id, state: 'resolved' };
    },
  };
}

export function issueLinkCall(deps: IssueDeps): CallSpec<{ id: number }, { nonce: string }> {
  return {
    name: 'issue_link',
    acting: false,
    schema: strict({ id: idSchema }),
    handler: (req, ctx) => {
      const issue = ownIssue(deps.store, req.id, attachmentAccount(ctx));
      return deps.store.tx(() => {
        const have = nonceOf(deps.store, issue.id);
        if (have !== null) return { nonce: have };
        // shortcut: the nonce never expires or rotates; policy.json's link lifetimes (item 12) add a minted-at time.
        const nonce = randomBytes(12).toString('base64url');
        deps.store.db.prepare('UPDATE issues SET nonce = ? WHERE id = ?').run(nonce, issue.id);
        return { nonce };
      });
    },
  };
}

const itemSchema = strict({ kind: z.enum(['completion', 'wait', 'parcel']), id: idSchema });
type Item = z.infer<typeof itemSchema>;

/** On the Unix socket too since 2026-11-06 (DESIGN §10: a terminal chat marks seen only when the person asks). */
export function markSeenCall(deps: { store: Store }): CallSpec<{ items: Item[] }, { ok: true }> {
  return {
    name: 'mark_seen',
    acting: false,
    schema: strict({ items: z.array(itemSchema).min(1).max(500) }),
    handler: (req, ctx) => {
      const r = new SeenRepo(deps.store).mark(attachmentAccount(ctx), req.items);
      if (r.unknown !== undefined) throw notFound(`${r.unknown.kind} ${r.unknown.id}`);
      return { ok: true };
    },
  };
}
