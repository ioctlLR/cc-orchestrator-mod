// F1 wake queue (STEP-4-PLAN §3 F1, G65, G67, G68, G87, G88; DESIGN §0 wake, §2 chat sessions, §7).
// Over a real in-memory store and a FakeClock; the renderer is the real one unless a test injects one.
//
// Seams, src/wakes/queue.ts:
//   import type { AttachmentRow } from '../store/attachments.ts';
//   import { WakeRepo, type DigestChange, type FfOutcome, type NewFfRequest } from '../store/wakes.ts';
//   import { renderDigest, type RenderedDigest } from './render.ts';
//   import { routeDigest, routeFf } from './route.ts';
//   export interface DigestWake { id: number; kind: 'digest'; text: string; roots: TaskId[] }
//   export interface FfRequest { id: number; project: ProjectKey; target: string; head: string; checkout: string }
//   export interface FfDone { id: number; outcome: FfOutcome; head?: string }
//   export interface PollInput { ack?: readonly number[]; ff_done?: readonly FfDone[] }
//   export interface PollReply { wakes: DigestWake[]; ff_requests?: FfRequest[] }   // G88: ff is not a wake
//   export type Renderer = (changes: readonly DigestChange[]) => RenderedDigest | null;
//   export class WakeQueue {
//     constructor(store: Store, render?: Renderer);              // default renderDigest
//     poll(attachment: AttachmentRow, input?: PollInput): PollReply;   // one store.tx
//     requestFf(r: NewFfRequest): number;                          // STEP-2-PLAN 6d's merge calls it
//   }
//
// poll(attachment), for the attachment's account, in this order (pinned):
//  1. ack, then ff_done (WakeRepo.ack / finishFf by ACCOUNT: an ack made after /clear comes from a
//     new attachment; unknown or foreign ids are ignored, never an error).
//  2. Digests are keyed by (account, project), the project being the pipeline's. Routing is
//     computed now, from the account's live attachments (routeDigest), so a detached or expired
//     chat's wakes go to whoever is the route now. For each key routed to this attachment:
//     - an unacked wake of the key is resent unchanged (same id, text, roots), and no new wake is
//       cut for the key until it is acked: its later changes wait and come in the next one;
//     - else its pending changes (WakeRepo.pendingChanges) go to the renderer in event order; a
//       non-null render becomes a new wake and the key's cursor moves to its `through` (so changes
//       the renderer cut for the cap come again in the next wake, G87); a null render moves the
//       cursor to the last pending change (no pending changes: the renderer is not called). So at
//       most one new wake per key per poll; a held key holds back only itself, and a reply may
//       hold several wakes (the mod batches them into one turn, L1, G87).
//     Keys routed elsewhere, or nowhere (no live terminal chat: they wait), are left untouched.
////  3. wakes in the reply: ascending id.
//  4. ff_requests: the account's pending requests routed here by routeFf (in their project only),
//     resent each poll until an ff_done reports them; the key is ABSENT when there are none, so a
//     quiet poll answers exactly { wakes: [] } (test/socket/attach.test.ts pins that).
//
// 3j (STEP-3-PLAN §3 3j, §2 3j; G487): the Renderer becomes
//   export type Renderer = (changes: readonly DigestChange[], key: { account: AccountName; project: ProjectKey | null })
//     => RenderedDigest | null | 'wait';
// and the default stays `(cs) => renderDigest(cs)`. Pinned (W1–W3, the describe '3j' below):
//  W1. The renderer is called with the key it renders: the attachment's account and the changes' project.
//  W2. 'wait': no wake is cut and the key's cursor does not move, so the same changes (and any newer) come to the
//      renderer again at the next poll; the key is not held (no wake row), so a later render cuts the wake as usual.
//  W3. A key that answers 'wait' holds back only itself: other keys in the same poll are rendered and cut.
// The 3j tests cast their renderer `as never` only so the file type-checks before queue.ts' Renderer changes.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { AttachmentRow } from '../../src/store/attachments.ts';
import { WakeRepo, type DigestChange } from '../../src/store/wakes.ts';
import { APPROVE_NOTE, WakeQueue } from '../../src/wakes/queue.ts';

const P = 'local/afward/scratch';
const Q = 'github/o/other';

let clock: FakeClock;
let store: Store;
let q: WakeQueue;
let seq = 0;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  q = new WakeQueue(store);
});
afterEach(() => store.close());

/** An attachment; `notices` absent is the store's default (on, as an older mod's attach). */
function attach(account: string, project: string | null, o: { notices?: boolean; session?: string } = {}): AttachmentRow {
  clock.advance(1);   // a later attach is the newer one
  const id = store.attachments.attach({
    session_id: o.session ?? `s-${++seq}`, cwd: '/w', project, account,
    protocol: 1, peer_uid: 1000, peer_pid: 1, ...(o.notices !== undefined ? { notices: o.notices } : {}),
  });
  return store.attachments.get(id)!;
}

/** Records `session` as the chat that created the pipeline at `root` (create_task does it through the engine). */
function createdBy(root: number, session: string): void {
  store.db.prepare('UPDATE pipelines SET created_session = ? WHERE root = ?').run(session, root);
}

/** A running node task in a fresh pipeline of `account` in `project`. */
function running(account: string, project: string | null, node = 'implement'): { root: number; task: number } {
  const root = seedPipeline(store, { account, project });
  return { root, task: seedTask(store, root, { node, state: 'running' }) };
}

describe('digest wakes', () => {
  it('a quiet poll answers exactly { wakes: [] }', () => {
    assert.deepEqual(q.poll(attach('owner', P)), { wakes: [] });
  });

  it('a told change goes to the newest chat in its project as one digest wake', () => {
    const { root, task } = running('owner', P);
    const inP = attach('owner', P);
    const inQ = attach('owner', Q);            // newer, but in another project
    store.tasks.setState(task, 'done');

    assert.deepEqual(q.poll(inQ), { wakes: [] });
    const r = q.poll(inP);
    assert.equal(r.wakes.length, 1);
    const w = r.wakes[0]!;
    assert.equal(w.kind, 'digest');
    assert.ok(Number.isInteger(w.id) && w.id > 0);
    assert.match(w.text, new RegExp(`\\b${root}\\b`));
    assert.match(w.text, /done/);
    assert.deepEqual(w.roots, [root]);
    assert.equal('ff_requests' in r, false);
  });

  it('an unacked wake is resent unchanged and holds back its key; ack first, then the next is cut', () => {
    const { task } = running('owner', P);
    const other = seedTask(store, seedPipeline(store, { account: 'owner', project: P }), { node: 'review', state: 'running' });
    const chat = attach('owner', P);
    store.tasks.setState(task, 'done');
    const first = q.poll(chat).wakes;
    assert.equal(first.length, 1);

    store.tasks.setState(other, 'needs-input', 'which framework?');
    assert.deepEqual(q.poll(chat).wakes, first, 'resent unchanged, nothing new while unacked');
    assert.deepEqual(q.poll(chat).wakes, first);

    const next = q.poll(chat, { ack: [first[0]!.id] }).wakes;
    assert.equal(next.length, 1);
    assert.ok(next[0]!.id > first[0]!.id);
    assert.match(next[0]!.text, /which framework\?/);
    assert.doesNotMatch(next[0]!.text, /\bdone\b/, 'the acked change is not told again');
    assert.deepEqual(q.poll(chat, { ack: [next[0]!.id] }).wakes, []);
  });

  it('with no chat in the project it goes to the newest chat anywhere; with none it waits', () => {
    const { root, task } = running('owner', P);
    store.tasks.setState(task, 'failed', 'boom');
    const older = attach('owner', null);
    const elsewhere = attach('owner', Q);
    assert.deepEqual(q.poll(older).wakes, []);
    const w = q.poll(elsewhere).wakes;
    assert.equal(w.length, 1, 'waited, nothing lost');
    assert.deepEqual(w[0]!.roots, [root]);
  });

  it('a wake follows the route: after /clear the new attachment gets it, and its ack counts', () => {
    const { task } = running('owner', P);
    const a = attach('owner', P);
    store.tasks.setState(task, 'done');
    const [w] = q.poll(a).wakes;
    assert.ok(w);
    store.attachments.detach(a.id);
    const b = attach('owner', P);
    assert.deepEqual(q.poll(b).wakes, [w]);
    assert.deepEqual(q.poll(b, { ack: [w.id] }).wakes, []);
    assert.equal(new WakeRepo(store).get(w.id)?.acked_at, clock.now());
  });

  it('one wake per project key; several in one reply, ascending id', () => {
    const p = running('owner', P);
    const q2 = running('owner', Q);
    const n = running('owner', null);
    const chat = attach('owner', P);           // the only chat: P's route, and Q's and null's fallback
    store.tasks.setState(q2.task, 'done');
    store.tasks.setState(p.task, 'done');
    store.tasks.setState(n.task, 'cancelled');
    const ws = q.poll(chat).wakes;
    assert.equal(ws.length, 3);
    assert.deepEqual(ws.map((w) => w.id), [...ws.map((w) => w.id)].sort((x, y) => x - y));
    assert.deepEqual(ws.map((w) => w.roots).sort((x, y) => x[0]! - y[0]!), [[p.root], [q2.root], [n.root]]);
  });

  it('a held key holds back only itself', () => {
    const p = running('owner', P);
    const q2 = running('owner', Q);
    const chat = attach('owner', P);           // P's route, and Q's fallback
    store.tasks.setState(p.task, 'done');
    const [held] = q.poll(chat).wakes;
    assert.ok(held);
    store.tasks.setState(q2.task, 'failed', 'boom');
    const ws = q.poll(chat).wakes;
    assert.equal(ws.length, 2);
    assert.deepEqual(ws[0], held, 'P resent unchanged');
    assert.deepEqual(ws[1]!.roots, [q2.root], 'Q cut while P is held');
  });

  it('changes the renderer cut for the cap come in the next wake, after the ack', () => {
    const cut = new WakeQueue(store, (cs) => ({ text: `told ${cs[0]!.task}`, roots: [cs[0]!.root], through: cs[0]!.event }));
    const p = running('owner', P);
    const other = seedTask(store, p.root, { node: 'review', state: 'running' });
    const chat = attach('owner', P);
    const repo = new WakeRepo(store);
    const firstEvent = repo.pendingChanges('owner')[0]!.event;
    const [w1] = cut.poll(chat).wakes;
    assert.equal(w1!.text, `told ${p.task}`);
    assert.equal(repo.cursor('owner', P), firstEvent, 'the cursor moved only through the told change');
    const [w2] = cut.poll(chat, { ack: [w1!.id] }).wakes;
    assert.equal(w2!.text, `told ${other}`, 'the cut change comes next');
  });

  it('another account\'s changes never reach this account\'s chat', () => {
    const { task } = running('second', P);
    const mine = attach('owner', P);
    store.tasks.setState(task, 'done');
    assert.deepEqual(q.poll(mine), { wakes: [] });
    assert.equal(q.poll(attach('second', P)).wakes.length, 1);
  });

  it('the cursor moves past changes the renderer leaves out; each change reaches it once', () => {
    const seen: DigestChange[][] = [];
    const spy = new WakeQueue(store, (cs) => { seen.push([...cs]); return cs.some((c) => c.to === 'done') ? { text: 'x', roots: [1], through: cs.at(-1)!.event } : null; });
    const { task } = running('owner', P);
    const chat = attach('owner', P);
    assert.deepEqual(spy.poll(chat).wakes, []);
    assert.deepEqual(seen.map((cs) => cs.map((c) => c.to)), [['running']]);
    assert.deepEqual(spy.poll(chat).wakes, [], 'not passed again');
    assert.equal(seen.length, 1, 'no pending changes: the renderer is not called');
    store.tasks.setState(task, 'done');
    assert.equal(spy.poll(chat).wakes.length, 1);
    assert.deepEqual(seen.at(-1)!.map((c) => [c.task, c.to, c.project]), [[task, 'done', P]]);
  });
});

describe('fast-forward requests', () => {
  const ff = (root: number, account = 'owner') =>
    ({ account, project: P, root, target: 'main', head: 'a1b2c3d', checkout: '/w/scratch' });

  it('go to the newest chat in their project, resent until ff_done, never as wakes', () => {
    const { root } = running('owner', P);
    const elsewhere = attach('owner', Q);
    const chat = attach('owner', P);
    const newer = attach('owner', null);
    const id = q.requestFf(ff(root));

    assert.deepEqual(q.poll(elsewhere), { wakes: [] });
    assert.deepEqual(q.poll(newer), { wakes: [] }, 'no fallback outside the project');
    const want = { wakes: [], ff_requests: [{ id, project: P, target: 'main', head: 'a1b2c3d', checkout: '/w/scratch' }] };
    assert.deepEqual(q.poll(chat), want);
    assert.deepEqual(q.poll(chat), want, 'resent');

    assert.deepEqual(q.poll(chat, { ff_done: [{ id, outcome: 'ff', head: 'a1b2c3d' }] }), { wakes: [] });
    const row = new WakeRepo(store).getFf(id);
    assert.deepEqual([row?.outcome, row?.done_head, row?.done_at], ['ff', 'a1b2c3d', clock.now()]);
  });

  it('waits while no chat is in the project; another account\'s ff_done is ignored', () => {
    const { root } = running('owner', P);
    const id = q.requestFf(ff(root));
    const theirs = attach('second', P);
    assert.deepEqual(q.poll(theirs, { ff_done: [{ id, outcome: 'dirty' }] }), { wakes: [] });
    assert.equal(new WakeRepo(store).getFf(id)?.done_at, null);
    assert.equal(q.poll(attach('owner', P)).ff_requests?.length, 1);
  });
});

// 4b (DESIGN §2 chat sessions, §9 Fleet notices, §6 Who answers; owner 2026-11-06). Pinned:
//  N1. Only attachments with notices on (orchestrator mode or /fleet notify on, as the chat last reported at attach
//      or poll) are routes for digests; a chat with notices off polls and gets no digest, and the digest waits for
//      one with notices (nothing is lost). AttachmentRepo.setNotices(id, on) records a change.
//  N2. A pipeline created by a chat (pipelines.created_session) digests under its own key, (account, project,
//      creator), with its own cursor and its own held wake, so its changes are never mixed with other pipelines'.
//      Such a key goes to the newest live attachment of that session id, in any mode, before any other chat;
//      while none is live it is routed as N1 (in its project, else anywhere) and its changes still arrive.
//  N3. The renderer gets { account, project } for a plain key and { account, project, creator } for a creator's.
//  N4. A digest whose changes up to the render's `through` include a needs-approval line ends with APPROVE_NOTE,
//      whatever renderer wrote it: a permission ask is approved in the fleet web app, never with fleet_answer.
//  N5. (2026-11-11) A poll with `fresh` (poll_wakes: the poll that turns the chat's notices on) skips each key routed
//      to it that had no route before the toggle: its held wakes are acked and its cursor moves past its pending
//      changes, and none is delivered. A key routed somewhere before (its creator, another chat with notices) is
//      delivered as usual. Without `fresh` (setNotices directly) N1 holds: nothing is lost.
//  N6. (2026-11-11) skipBacklog(attachment) applies N5's skip once, outside a poll: attach calls it for a NEW session
//      (no earlier attachment row of that session id for the account) whose notices are on. A re-attach of the same
//      session (fleetd restart, 410) skips nothing. Pinned in test/socket/wakes.test.ts 'N6'.
describe('4b: who gets digests', () => {
  it('N5: the poll that turns notices on skips what no chat was receiving; later changes arrive', () => {
    const old = running('owner', P);
    const plain = attach('owner', P, { notices: false });
    store.tasks.setState(old.task, 'done');
    assert.deepEqual(q.poll(plain), { wakes: [] });
    store.attachments.setNotices(plain.id, true);
    assert.deepEqual(q.poll(store.attachments.get(plain.id)!, { fresh: true }), { wakes: [] }, 'the backlog is skipped');
    const next = running('owner', P);
    store.tasks.setState(next.task, 'failed', 'boom');
    assert.deepEqual(q.poll(store.attachments.get(plain.id)!).wakes.map((w) => w.roots), [[next.root]]);
  });

  it('N5: a key another chat with notices was receiving is still delivered when the toggle routes it here', () => {
    const p = running('owner', P);
    const elsewhere = attach('owner', Q);   // notices on, another project: P's route until a P chat has notices
    const plain = attach('owner', P, { notices: false });
    store.tasks.setState(p.task, 'done');
    store.attachments.setNotices(plain.id, true);
    assert.deepEqual(q.poll(store.attachments.get(plain.id)!, { fresh: true }).wakes.map((w) => w.roots), [[p.root]]);
    assert.deepEqual(q.poll(elsewhere).wakes, []);
  });

  it('N1: a chat with notices off gets no digest; it waits for one with notices; setNotices switches it', () => {
    const { root, task } = running('owner', P);
    const plain = attach('owner', P, { notices: false });
    store.tasks.setState(task, 'done');
    assert.deepEqual(q.poll(plain), { wakes: [] });
    store.attachments.setNotices(plain.id, true);
    const [w] = q.poll(store.attachments.get(plain.id)!).wakes;
    assert.deepEqual(w?.roots, [root], 'nothing was lost while it waited');
    store.attachments.setNotices(plain.id, false);
    const other = running('owner', P);
    store.tasks.setState(other.task, 'failed', 'boom');
    assert.deepEqual(q.poll(store.attachments.get(plain.id)!, { ack: [w!.id] }).wakes, []);
    assert.equal(q.poll(attach('owner', Q)).wakes.length, 1, 'a chat with notices elsewhere takes it');
  });

  it('N2: the creating chat gets its pipeline\'s digests in any mode, before a chat with notices in the project', () => {
    const mine = running('owner', P);
    createdBy(mine.root, 'sess-A');
    const theirs = running('owner', P);
    const a = attach('owner', Q, { notices: false, session: 'sess-A' });
    const b = attach('owner', P);
    store.tasks.setState(mine.task, 'done');
    store.tasks.setState(theirs.task, 'done');
    const toA = q.poll(a).wakes;
    const toB = q.poll(b).wakes;
    assert.deepEqual(toA.map((w) => w.roots), [[mine.root]], 'only its own pipeline');
    assert.deepEqual(toB.map((w) => w.roots), [[theirs.root]], 'the other pipeline, not the creator\'s');
  });

  it('N2: a creator that detaches leaves its undelivered changes and its held wake to a chat with notices', () => {
    const mine = running('owner', P);
    createdBy(mine.root, 'sess-A');
    const a = attach('owner', P, { notices: false, session: 'sess-A' });
    const b = attach('owner', P);
    store.tasks.setState(mine.task, 'needs-input', 'which db?');
    const [held] = q.poll(a).wakes;
    assert.ok(held);
    assert.deepEqual(q.poll(b).wakes, [], 'not while the creator is live');
    store.attachments.detach(a.id);
    assert.deepEqual(q.poll(b).wakes, [held], 'the unacked wake follows the route');
    const later = seedTask(store, mine.root, { node: 'review', state: 'running' });
    store.tasks.setState(later, 'done');
    const [next] = q.poll(b, { ack: [held.id] }).wakes;
    assert.deepEqual(next?.roots, [mine.root], 'changes after the detach arrive too');
  });

  it('N2: a re-attach under the same session id (fleetd restart, 410) still gets the creator\'s digests', () => {
    const mine = running('owner', null);
    createdBy(mine.root, 'sess-A');
    const first = attach('owner', P, { notices: false, session: 'sess-A' });
    store.attachments.expire(clock.now() + 1, 0);
    assert.equal(store.attachments.get(first.id)!.expired_at !== null, true);
    attach('owner', P);   // a chat with notices
    const again = attach('owner', P, { notices: false, session: 'sess-A' });
    store.tasks.setState(mine.task, 'done');
    assert.deepEqual(q.poll(again).wakes.map((w) => w.roots), [[mine.root]]);
  });

  it('N3: the renderer gets the creator in a creator\'s key', () => {
    const keys: unknown[] = [];
    const spy = new WakeQueue(store, ((_cs: unknown, k: unknown) => { keys.push(k); return null; }) as never);
    const mine = running('owner', P);
    createdBy(mine.root, 'sess-A');
    const plain = running('owner', P);
    const a = attach('owner', P, { session: 'sess-A' });
    store.tasks.setState(mine.task, 'done');
    store.tasks.setState(plain.task, 'done');
    spy.poll(a);
    const want = [{ account: 'owner', project: P }, { account: 'owner', project: P, creator: 'sess-A' }];
    assert.deepEqual(keys.map((k) => JSON.stringify(k)).sort(), want.map((k) => JSON.stringify(k)).sort());
  });

  it('N4: a needs-approval change\'s digest says where to approve, from either renderer', () => {
    const { task } = running('owner', P);
    const chat = attach('owner', P);
    store.tasks.setState(task, 'needs-approval', 'bash: npm publish');
    const [w] = q.poll(chat).wakes;
    assert.ok(w!.text.endsWith(APPROVE_NOTE));
    assert.match(APPROVE_NOTE, /web app/);
    assert.match(APPROVE_NOTE, /fleet_answer/);

    const haiku = new WakeQueue(store, (cs) => ({ text: 'Haiku says: an approval waits.', roots: [cs[0]!.root], through: cs.at(-1)!.event }));
    const other = running('owner', P);
    store.tasks.setState(other.task, 'needs-approval');
    const [h2] = haiku.poll(chat, { ack: [w!.id] }).wakes;
    assert.equal(h2!.text, `Haiku says: an approval waits.\n${APPROVE_NOTE}`);

    const done = running('owner', P);
    store.tasks.setState(done.task, 'done');
    const [h3] = q.poll(chat, { ack: [h2!.id] }).wakes;
    assert.ok(!h3!.text.includes(APPROVE_NOTE), 'no note without an approval');
  });
});

describe('3j: the key and the \'wait\' result (G487)', () => {
  type Key = { account: string; project: string | null };
  type R3j = (cs: readonly DigestChange[], key: Key) => { text: string; roots: number[]; through: number } | null | 'wait';
  const queueWith = (f: R3j): WakeQueue => new WakeQueue(store, f as never);

  it('W1: the renderer gets the key it renders', () => {
    const keys: Key[] = [];
    const spy = queueWith((cs, k) => { keys.push(k); return null; });
    const second = running('second', Q);
    store.tasks.setState(second.task, 'done');
    spy.poll(attach('second', Q));
    assert.deepEqual(keys, [{ account: 'second', project: Q }]);
  });

  it('W2: wait cuts nothing and moves no cursor; the changes come again, with the newer ones, then a wake is cut', () => {
    let answer: 'wait' | 'render' = 'wait';
    const seen: number[][] = [];
    const wq = queueWith((cs) => {
      seen.push(cs.map((c) => c.event));
      return answer === 'wait' ? 'wait' : { text: 'prepared', roots: [cs[0]!.root], through: cs.at(-1)!.event };
    });
    const { task } = running('owner', P);
    const other = seedTask(store, seedPipeline(store, { account: 'owner', project: P }), { node: 'review', state: 'running' });
    const chat = attach('owner', P);
    const repo = new WakeRepo(store);
    store.tasks.setState(task, 'done');
    const before = repo.cursor('owner', P);

    assert.deepEqual(wq.poll(chat), { wakes: [] });
    assert.equal(repo.cursor('owner', P), before, 'the cursor did not move');
    assert.deepEqual(repo.unacked('owner'), [], 'no wake row');
    store.tasks.setState(other, 'failed', 'boom');
    assert.deepEqual(wq.poll(chat), { wakes: [] });
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1]!.slice(0, seen[0]!.length), seen[0], 'the same changes again');
    assert.ok(seen[1]!.length > seen[0]!.length, 'with the newer one');

    answer = 'render';
    const [w] = wq.poll(chat).wakes;
    assert.equal(w?.text, 'prepared');
    assert.equal(repo.cursor('owner', P), seen[2]!.at(-1));
  });

  it('W3: a waiting key holds back only itself', () => {
    const wq = queueWith((cs, k) => (k.project === P ? 'wait' : { text: `told ${k.project}`, roots: [cs[0]!.root], through: cs.at(-1)!.event }));
    const p = running('owner', P);
    const q2 = running('owner', Q);
    const chat = attach('owner', P);           // P's route, and Q's fallback
    store.tasks.setState(p.task, 'done');
    store.tasks.setState(q2.task, 'done');
    const ws = wq.poll(chat).wakes;
    assert.equal(ws.length, 1);
    assert.equal(ws[0]!.text, `told ${Q}`);
    assert.deepEqual(ws[0]!.roots, [q2.root]);
  });
});
