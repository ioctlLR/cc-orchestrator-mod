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
// - Issue chats (kind 'issue') never receive a digest or a fast-forward: fleetd writes into an
//   issue chat's own session socket about its one issue (DESIGN §9); a general digest there would
//   break "one issue, one chat". (DESIGN §2's "newest live chat anywhere" read as terminal chats;
//   ruling accepted 2026-10-20.)
// - routeFf: the newest chat attached in `project` only; with none it waits (the fast-forward
//   runs in that project's checkout, DESIGN §4 Merge; G68 "newest live terminal chat in the project").

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { routeDigest, routeFf, type RouteCandidate } from '../../src/wakes/route.ts';

const P = 'local/afward/scratch';
const Q = 'github/o/other';

const chat = (id: string, project: string | null, at: number): RouteCandidate =>
  ({ id, project, kind: 'chat', attached_at: at });
const issueChat = (id: string, project: string | null, at: number): RouteCandidate =>
  ({ id, project, kind: 'issue', attached_at: at });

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

test('issue chats never receive a digest, newest or not', () => {
  assert.equal(routeDigest([issueChat('i', P, 999)], P), undefined);
  assert.equal(routeDigest([issueChat('i', null, 999)], null), undefined);
  assert.equal(routeDigest([issueChat('i', P, 999), chat('a', Q, 1)], P), 'a', 'falls back past the issue chat');
  assert.equal(routeDigest([issueChat('i', P, 999), chat('a', P, 1)], P), 'a');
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

test('a fast-forward never falls back outside its project, and never to an issue chat', () => {
  assert.equal(routeFf([chat('c', Q, 900), chat('d', null, 950)], P), undefined);
  assert.equal(routeFf([issueChat('i', P, 999)], P), undefined);
  assert.equal(routeFf([issueChat('i', P, 999), chat('a', P, 1)], P), 'a');
  assert.equal(routeFf([], P), undefined);
});
