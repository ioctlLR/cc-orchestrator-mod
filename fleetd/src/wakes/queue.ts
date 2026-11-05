// The wake queue (STEP-4-PLAN §3 F1; DESIGN §0 wake, §2 chat sessions, §7; G65, G67, G68, G87,
// G88, G102). The rules poll() follows, in order, are pinned in the header of
// test/wakes/queue.test.ts. Digests are keyed by (account, pipeline project); routing is computed
// at each poll from the account's live attachments, so a wake follows its route (after /clear the
// new attachment gets it). Fast-forward requests ride beside the wakes, not as wakes (G88).

import type { Store } from '../store/store.ts';
import type { AttachmentRow } from '../store/attachments.ts';
import { WakeRepo, type DigestChange, type FfOutcome, type NewFfRequest, type WakeRow } from '../store/wakes.ts';
import type { AccountName, ProjectKey, TaskId } from '../domain.ts';
import { renderDigest, type RenderedDigest } from './render.ts';
import { routeDigest, routeFf } from './route.ts';

export interface DigestWake { id: number; kind: 'digest'; text: string; roots: TaskId[] }
export interface FfRequest { id: number; project: ProjectKey; target: string; head: string; checkout: string }
export interface FfDone { id: number; outcome: FfOutcome; head?: string | undefined }
export interface PollInput { ack?: readonly number[] | undefined; ff_done?: readonly FfDone[] | undefined }
/** ff_requests is absent when there are none. */
export interface PollReply { wakes: DigestWake[]; ff_requests?: FfRequest[] }
/** 'wait' (3j): a Haiku text is being prepared; the key's changes stay pending this poll. */
export type Renderer = (changes: readonly DigestChange[], key: { account: AccountName; project: ProjectKey | null })
  => RenderedDigest | null | 'wait';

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
      const held = new Map<ProjectKey | null, WakeRow[]>();
      for (const w of this.repo.unacked(account)) {
        const list = held.get(w.project);
        if (list) list.push(w); else held.set(w.project, [w]);
      }
      const pending = new Map<ProjectKey | null, DigestChange[]>();
      for (const c of this.repo.pendingChanges(account)) {
        const list = pending.get(c.project);
        if (list) list.push(c); else pending.set(c.project, [c]);
      }

      const out: DigestWake[] = [];
      for (const key of new Set([...held.keys(), ...pending.keys()])) {
        if (routeDigest(live, key) !== here) continue;   // routed elsewhere, or waiting for a chat
        const resend = held.get(key);
        if (resend) { out.push(...resend.map(toDigest)); continue; }   // held until acked
        const changes = pending.get(key)!;
        const r = this.render(changes, { account, project: key });
        if (r === 'wait') continue;
        if (r === null) {
          this.repo.advance(account, key, changes[changes.length - 1]!.event);
          continue;
        }
        const id = this.repo.addWake({ account, project: key, text: r.text, roots: r.roots });
        this.repo.advance(account, key, r.through);
        out.push({ id, kind: 'digest', text: r.text, roots: r.roots });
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

  /** A fast-forward request for a chat in its project (STEP-2-PLAN 6d's merge calls it). */
  requestFf(r: NewFfRequest): number {
    return this.repo.addFf(r);
  }
}
