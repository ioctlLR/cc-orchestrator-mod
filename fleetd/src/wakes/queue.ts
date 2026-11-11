// The wake queue (STEP-4-PLAN §3 F1; DESIGN §0 wake, §2 chat sessions, §7; G65, G67, G68, G87,
// G88, G102). The rules poll() follows, in order, are pinned in the header of
// test/wakes/queue.test.ts. Digests are keyed by (account, pipeline project); routing is computed
// at each poll from the account's live attachments, so a wake follows its route (after /clear the
// new attachment gets it). Fast-forward requests ride beside the wakes, not as wakes (G88).
// 4b: only chats with notices on are routes, except that a pipeline a chat created digests under its own key
// (account, project, creator) and goes to that chat first while it is live (N1–N4 in the test header). A poll that
// turns a chat's notices on skips what had no route till then (N5, 2026-11-11: /fleet on replayed hundreds of old notices);
// so does a new session's attach with notices on (N6).

import type { Store } from '../store/store.ts';
import type { AttachmentRow } from '../store/attachments.ts';
import { keyOf, WakeRepo, type DigestChange, type FfOutcome, type NewFfRequest, type WakeRow } from '../store/wakes.ts';
import type { AccountName, ProjectKey, TaskId } from '../domain.ts';
import { renderDigest, type RenderedDigest } from './render.ts';
import { routeDigest, routeFf } from './route.ts';

export interface DigestWake { id: number; kind: 'digest'; text: string; roots: TaskId[] }
export interface FfRequest { id: number; project: ProjectKey; target: string; head: string; checkout: string }
export interface FfDone { id: number; outcome: FfOutcome; head?: string | undefined }
/** `fresh` (N5): this poll turned the chat's notices on; backlog no chat was a route for is skipped, not delivered. */
export interface PollInput { ack?: readonly number[] | undefined; ff_done?: readonly FfDone[] | undefined; fresh?: boolean | undefined }
/** ff_requests is absent when there are none. */
export interface PollReply { wakes: DigestWake[]; ff_requests?: FfRequest[] }
/** A digest key: a project's, or (4b) a creating chat's pipelines in that project, `creator` its session id. */
export interface DigestKey { account: AccountName; project: ProjectKey | null; creator?: string }
/** 'wait' (3j): a Haiku text is being prepared; the key's changes stay pending this poll. */
export type Renderer = (changes: readonly DigestChange[], key: DigestKey) => RenderedDigest | null | 'wait';

/**
 * 4b (DESIGN §6 Who answers): the line every digest telling a needs-approval ends with, whoever wrote its text, so a
 * chat's model never tries fleet_answer on a permission ask (it did on 2026-11-06). Until step 6 builds the terminal's
 * approve path, the web app is the only place to approve.
 */
export const APPROVE_NOTE = 'A needs-approval waits for the person in the fleet web app\'s inbox (Approve or Deny there); '
  + 'fleet_answer cannot answer it.';

interface Key { project: ProjectKey | null; creator: string | null; held?: WakeRow[]; changes?: DigestChange[] }

const toDigest = (w: WakeRow): DigestWake => ({ id: w.id, kind: 'digest', text: w.text, roots: w.roots });

export class WakeQueue {
  readonly store: Store;
  readonly repo: WakeRepo;
  readonly render: Renderer;

  constructor(store: Store, render: Renderer = (cs) => renderDigest(cs)) {
    this.store = store;
    this.repo = new WakeRepo(store);
    this.render = render;
  }

  /** One poll by `attachment`: acks and ff_done first, then this attachment's wakes and ff requests. */
  poll(attachment: AttachmentRow, input: PollInput = {}): PollReply {
    const { account, id: here } = attachment;
    return this.store.tx(() => {
      if (input.ack && input.ack.length > 0) this.repo.ack(account, input.ack);
      for (const d of input.ff_done ?? []) this.repo.finishFf(account, d.id, d.outcome, d.head ?? null);

      const live = this.repo.liveAttachments(account);
      // Keyed by (project, creator) (4b): a creating chat's pipelines have a cursor and a held wake of their own.
      const keys = this.#keys(account);

      if (input.fresh) this.#skipUnrouted(attachment, live, keys);
      const out: DigestWake[] = [];
      for (const { project, creator, held, changes } of keys.values()) {
        if (routeDigest(live, project, creator) !== here) continue;   // routed elsewhere, or waiting for a chat
        if (!held && !changes) continue;   // skipped (N5)
        if (held) { out.push(...held.map(toDigest)); continue; }   // held until acked
        const r = this.render(changes!, { account, project, ...(creator !== null ? { creator } : {}) });
        if (r === 'wait') continue;
        if (r === null) {
          this.repo.advance(account, project, changes!.at(-1)!.event, creator);
          continue;
        }
        const asks = changes!.some((c) => c.event <= r.through && c.to === 'needs-approval');
        const text = asks ? `${r.text}\n${APPROVE_NOTE}` : r.text;
        const id = this.repo.addWake({ account, project, text, roots: r.roots, creator });
        this.repo.advance(account, project, r.through, creator);
        out.push({ id, kind: 'digest', text, roots: r.roots });
      }
      out.sort((a, b) => a.id - b.id);

      const reply: PollReply = { wakes: out };
      const ff = this.repo.pendingFf(account)
        .filter((f) => routeFf(live, f.project) === here)
        .map((f): FfRequest => ({ id: f.id, project: f.project, target: f.target, head: f.head, checkout: f.checkout }));
      if (ff.length > 0) reply.ff_requests = ff;
      return reply;
    });
  }

  /**
   * N6: a chat of a NEW session (attach, notices on) skips what no chat was receiving before it attached, as N5 does
   * for a toggle. Called by attach after the row is written.
   */
  skipBacklog(attachment: AttachmentRow): void {
    this.store.tx(() => this.#skipUnrouted(attachment, this.repo.liveAttachments(attachment.account), this.#keys(attachment.account)));
  }

  /** The account's digest keys with their held wakes and pending changes. */
  #keys(account: AccountName): Map<string, Key> {
    const keys = new Map<string, Key>();
    const entry = (project: ProjectKey | null, creator: string | null): Key => {
      const k = keyOf(project, creator);
      let e = keys.get(k);
      if (!e) keys.set(k, e = { project, creator });
      return e;
    };
    for (const w of this.repo.unacked(account)) (entry(w.project, w.creator).held ??= []).push(w);
    for (const c of this.repo.pendingChanges(account)) (entry(c.project, c.creator).changes ??= []).push(c);
    return keys;
  }

  /**
   * N5/N6: each key routed to `attachment` that had no route with its notices off is skipped: held wakes acked, the
   * cursor moved past its pending changes, and its entry emptied so the caller cuts nothing for it.
   */
  #skipUnrouted(attachment: AttachmentRow, live: ReturnType<WakeRepo['liveAttachments']>, keys: Map<string, Key>): void {
    const { account, id: here } = attachment;
    const before = live.map((c) => (c.id === here ? { ...c, notices: false } : c));
    for (const e of keys.values()) {
      if (routeDigest(live, e.project, e.creator) !== here || routeDigest(before, e.project, e.creator) !== undefined) continue;
      if (e.held) this.repo.ack(account, e.held.map((w) => w.id));
      if (e.changes) this.repo.advance(account, e.project, e.changes.at(-1)!.event, e.creator);
      delete e.held;
      delete e.changes;
    }
  }

  /** A fast-forward request for a chat in its project (STEP-2-PLAN 6d's merge calls it). */
  requestFf(r: NewFfRequest): number {
    return this.repo.addFf(r);
  }
}
