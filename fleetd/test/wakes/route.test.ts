// F1 routing (STEP-4-PLAN §3 F1; DESIGN §2 chat sessions; G68). Pure: no store, no clock.
//
// Seams, src/wakes/route.ts (Claude's, STEP-4-PLAN §5):
//   import type { AttachmentRow } from '../store/attachments.ts';
//   export type RouteCandidate = Pick<AttachmentRow, 'id' | 'project' | 'kind' | 'attached_at'>;
//   /** Where a digest of a pipeline in `project` (null: the pipeline has no project) goes. */
//   export function routeDigest(live: readonly RouteCandidate[], project: ProjectKey | null): string | undefined;
//   /** Where a fast-forward request for `project` goes. */
//   export function routeFf(live: readonly RouteCandidate[], project: ProjectKey): string | undefined;
//
// `live` is ONE account's live attachments (the caller filters by account and liveness); the
// functions return an attachment id, or undefined when the item must wait.
//
// Pins:
// - newest = greatest attached_at; a tie goes to the greater id (string order), as
//   AttachmentRepo.newestLive orders (attached_at DESC, id DESC). Input order never matters.
// - routeDigest: the newest chat attached in `project`, else the newest chat anywhere (any project,
//   or none), else undefined. A null project goes to the newest chat anywhere.
// - routeFf: the newest chat attached in `project` only; with none it waits (the fast-forward
//   runs in that project's checkout, DESIGN §4 Merge; G68 "newest live terminal chat in the project").

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { routeDigest, routeFf, type RouteCandidate } from '../../src/wakes/route.ts';

const P = 'local/afward/scratch';
const Q = 'github/o/other';

/** A chat that receives fleet notices (4b); `quiet` below is one that does not. */
const chat = (id: string, project: string | null, at: number): RouteCandidate =>
  ({ id, project, attached_at: at, notices: true, session_id: `s-${id}` });
const quiet = (id: string, project: string | null, at: number, session = `s-${id}`): RouteCandidate =>
  ({ id, project, attached_at: at, notices: false, session_id: session });

// 4b (DESIGN §2 chat sessions, §9 Fleet notices; owner 2026-11-06): RouteCandidate adds `notices` (orchestrator mode
// on, or /fleet notify on, as the chat last reported) and `session_id`; routeDigest(live, project, creator?) takes the
// session id of the chat that created the pipeline (null or absent: none).
// - Without a creator, or while no live attachment has its session id, only chats with notices count, by the rules
//   above; none with notices: the digest waits.
// - With a creator that is live: its newest attachment under that session id, in any mode and any project, before any
//   other chat.
// - routeFf is not a notice: it ignores `notices`.

test('4b: a chat without notices gets no digest; the newest chat with notices does', () => {
  const live = [chat('a', Q, 100), quiet('b', P, 900), quiet('c', null, 950)];
  assert.equal(routeDigest(live, P), 'a', 'the quiet chat in the project is passed over');
  assert.equal(routeDigest(live, null), 'a');
  assert.equal(routeDigest([quiet('b', P, 900)], P), undefined, 'only quiet chats: it waits');
});

test('4b: the creating chat gets its pipeline\'s digest in any mode, before any other chat, while live', () => {
  const live = [chat('a', P, 900), quiet('mine', Q, 100, 'sess-1'), chat('b', P, 950)];
  assert.equal(routeDigest(live, P, 'sess-1'), 'mine');
  assert.equal(routeDigest([quiet('old', Q, 100, 'sess-1'), quiet('new', Q, 200, 'sess-1')], P, 'sess-1'), 'new',
    'the newest attachment of that session');
  assert.equal(routeDigest(live, P, 'sess-gone'), 'b', 'creator not live: the usual route');
  assert.equal(routeDigest([quiet('x', P, 1)], P, 'sess-gone'), undefined, 'creator not live, no chat with notices: it waits');
  assert.equal(routeDigest(live, P, null), 'b');
});

test('4b: a fast-forward ignores notices', () => {
  assert.equal(routeFf([quiet('q', P, 100)], P), 'q');
});

test('a digest goes to the newest chat attached in its project', () => {
  const live = [chat('a', P, 100), chat('b', P, 300), chat('c', P, 200), chat('d', Q, 900)];
  assert.equal(routeDigest(live, P), 'b');
  assert.equal(routeDigest([...live].reverse(), P), 'b', 'input order does not matter');
});

test('with no chat in the project, a digest goes to the newest chat anywhere', () => {
  const live = [chat('a', Q, 100), chat('b', null, 500), chat('c', Q, 300)];
  assert.equal(routeDigest(live, P), 'b');
});

test('a pipeline with no project goes to the newest chat anywhere', () => {
  const live = [chat('a', P, 100), chat('b', Q, 400), chat('c', null, 200)];
  assert.equal(routeDigest(live, null), 'b');
});

test('no live chat: a digest waits', () => {
  assert.equal(routeDigest([], P), undefined);
  assert.equal(routeDigest([], null), undefined);
});

test('a tie on attached_at goes to the greater id, whatever the order', () => {
  const live = [chat('att-1', P, 500), chat('att-3', P, 500), chat('att-2', P, 500)];
  assert.equal(routeDigest(live, P), 'att-3');
  assert.equal(routeDigest([...live].reverse(), P), 'att-3');
  assert.equal(routeDigest([chat('x-1', Q, 7), chat('x-2', null, 7)], P), 'x-2');
});

test('a fast-forward goes to the newest chat in its project', () => {
  const live = [chat('a', P, 100), chat('b', P, 200), chat('c', Q, 900), chat('d', null, 950)];
  assert.equal(routeFf(live, P), 'b');
});

test('a fast-forward never falls back outside its project', () => {
  assert.equal(routeFf([chat('c', Q, 900), chat('d', null, 950)], P), undefined);
  assert.equal(routeFf([], P), undefined);
});
