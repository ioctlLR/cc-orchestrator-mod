// unseen (STEP-4-PLAN.md §3 F2, §2.2; DESIGN §10 fleet_unseen, §2b Service; G62 as built in F4).
// What an item is and how the cursor moves is pinned in test/store/seen.test.ts; this file pins
// the call over the socket, through test/socket/handler-fakes.ts's harness (owner and second
// accounts, PEERS.owner / .second / .fleet).
//
// Seams the implementer provides:
//
//   // src/socket/handlers/unseen.ts
//   import type { UnseenPage } from '../../store/seen.ts';
//   export type UnseenRes = UnseenPage;   // { items: UnseenItem[]; more: boolean } (cap 100, seen.test.ts)
//   export function unseenCall(deps: Pick<HandlerDeps, 'store'>): CallSpec<Record<string, never>, UnseenRes>;
//     name 'unseen', acting false, schema strict({}) (common.ts), handler:
//     new SeenRepo(deps.store).take(attachmentAccount(ctx)), the page as it is.
//   // src/socket/handlers/index.ts: buildCalls(deps) includes unseenCall(deps).
//   // src/socket/protocol.ts: LATER_CALLS loses `unseen` (the parcel calls stay until F3).
//
// Pins:
// - It acts for the ATTACHMENT's account (common.ts rule 1), so an issue chat (fleetd's uid,
//   kind issue:<n>, account resolved from the issue by F4) reads the issue's account's items.
// - Each call returns the account's unseen items and moves the account's cursor: the second call
//   is empty, and so is a call from another chat of the same account (the cursor is per account,
//   not per attachment).
// - The other account's items never appear (DESIGN §3: parcels are the only path between accounts).
// - The reply is the SeenRepo page, { items, more } (at most 100 items; title on every item).
// - An unknown body key is 400 bad_request (strict schema; the envelope aside).
//
// Existing tests the implementer updates when `unseen` leaves LATER_CALLS:
// test/socket/protocol.test.ts 'calls registered for a later step' (its `listed` array).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { unseenCall } from '../../src/socket/handlers/unseen.ts';
import { buildCalls, type HandlerDeps } from '../../src/socket/handlers/index.ts';
import { LATER_CALLS } from '../../src/socket/protocol.ts';
import type { TaskId } from '../../src/domain.ts';
import { PEERS, type Reply } from '../helpers/socket-client.ts';
import { closeAllHandlerServers, pipeline, startHandlerServer, type HandlerHarness } from './handler-fakes.ts';

afterEach(closeAllHandlerServers);

const start = (): Promise<HandlerHarness> => startHandlerServer({ calls: (d) => [unseenCall(d)] });

function ok(r: Reply): any {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json?.ok, true, r.text);
  return r.json.data;
}

function completion(h: HandlerHarness, account: string, root: TaskId, text: string): void {
  h.clock.advance(10);
  h.store.issues.raise({ account, kind: 'completion', root, title: 'done', text });
}

function parcel(h: HandlerHarness, sender: string, recipient: string): number {
  h.clock.advance(10);
  return h.store.parcels.create({ sender, recipient, note: 'have a look', items: [{ kind: 'text', value: 'x' }] });
}

const texts = (d: any): string[] => (d.items as { text: string }[]).map((i) => i.text);

describe('unseen (unseen.ts)', () => {
  it('is registered as unseen, not acting, in buildCalls and no longer a later call', async () => {
    const h = await start();
    const spec = unseenCall(h.deps);
    assert.equal(spec.name, 'unseen');
    assert.equal(spec.acting, false);
    assert.ok(buildCalls(h.deps as unknown as HandlerDeps).some((c) => c.name === 'unseen'), 'buildCalls has unseen');
    assert.equal(Object.hasOwn(LATER_CALLS, 'unseen'), false, 'unseen is not in LATER_CALLS');
  });

  it("returns the attachment account's items, then nothing until something new", async () => {
    const h = await start();
    const root = pipeline(h.store, 'owner');
    completion(h, 'owner', root, 'build finished');
    h.clock.advance(10);
    const p = parcel(h, 'second', 'owner');
    const a = await h.attach();
    const d = ok(await h.callAs(a, 'unseen'));
    assert.deepEqual(Object.keys(d).sort(), ['items', 'more']);
    assert.equal(d.more, false);
    assert.deepEqual(d.items.map((i: any) => i.kind), ['completion', 'parcel']);
    assert.equal(d.items[0].text, 'build finished');
    assert.equal(d.items[0].root, root);
    assert.equal(d.items[0].title, 'done');
    assert.equal(d.items[1].parcel, p);
    assert.deepEqual(ok(await h.callAs(a, 'unseen')), { items: [], more: false });
    completion(h, 'owner', root, 'review finished');
    assert.deepEqual(texts(ok(await h.callAs(a, 'unseen'))), ['review finished']);
  });

  it('two chats of one account share the cursor', async () => {
    const h = await start();
    const root = pipeline(h.store, 'owner');
    completion(h, 'owner', root, 'done');
    const a = await h.attach();
    const b = await h.attach({ cwd: '/tmp' });
    assert.deepEqual(texts(ok(await h.callAs(a, 'unseen'))), ['done']);
    assert.deepEqual(ok(await h.callAs(b, 'unseen')), { items: [], more: false });
  });

  it("never shows the other account's items, and leaves the other account's cursor alone", async () => {
    const h = await start();
    const mine = pipeline(h.store, 'owner');
    const theirs = pipeline(h.store, 'second', 'github/o/nested');
    completion(h, 'second', theirs, 'theirs done');
    parcel(h, 'owner', 'second');
    completion(h, 'owner', mine, 'mine done');
    const owner = await h.attach();
    assert.deepEqual(texts(ok(await h.callAs(owner, 'unseen'))), ['mine done']);
    const second = await h.attach({ account: 'second' }, PEERS.second);
    const d = ok(await h.callAs(second, 'unseen', {}, PEERS.second));
    assert.deepEqual(d.items.map((i: any) => i.kind), ['completion', 'parcel']);
    assert.equal(d.items[0].text, 'theirs done');
  });

  it("an issue chat reads its issue's account's items", async () => {
    const h = await start();
    const theirs = pipeline(h.store, 'second', 'github/o/nested');
    completion(h, 'second', theirs, 'theirs done');
    const mine = pipeline(h.store, 'owner');
    completion(h, 'owner', mine, 'mine done');
    const issue = h.store.issues.open('second')[0]!.id;
    const chat = await h.attach({ account: undefined, kind: `issue:${issue}` }, PEERS.fleet);
    assert.deepEqual(texts(ok(await h.callAs(chat, 'unseen', {}, PEERS.fleet))), ['theirs done']);
  });

  it('an unknown body key is 400 bad_request', async () => {
    const h = await start();
    const a = await h.attach();
    const r = await h.callAs(a, 'unseen', { since: 0 });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.json?.error?.code, 'bad_request');
  });
});
