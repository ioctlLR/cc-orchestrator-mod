// AskRepo (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §6 grey zone, §0 ask, §9 aged asks raise issues).
//
// NewAsk: { task, attempt?, tool, input, input_key, scope_key, reason, routed_to }.
// Pinned (the plan is silent):
// - create sets state 'pending' and raised_at = clock.now().
// - pending(routedTo?) lists pending asks (all of them, or those routed to one account),
//   ordered by raised_at, then id.
// - answer sets state, scope (null when not given), answered_by, deny_reason, answered_at =
//   clock.now(); it throws unless the ask is pending (an ask is answered once, and a withdrawn
//   one cannot be answered).
// - withdraw moves a pending ask to 'withdrawn'; on an ask that is no longer pending it is a
//   no-op (an answer that got there first stands).
// - agedWithoutIssue(now, afterMs): pending, issue_raised_at null, and now - raised_at >= afterMs;
//   ordered by raised_at, then id. markIssueRaised(id, at) sets issue_raised_at.
// asks.task has no FK, so task ids here are plain numbers.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

function ask(routed_to: string, task = 1): number {
  return store.asks.create({
    task, attempt: 1, tool: 'Bash', input: { command: 'npm publish' }, input_key: '{"command":"npm publish"}',
    scope_key: 'npm publish', reason: 'grey: Bash:npm', routed_to,
  });
}

const ids = (rows: { id: number }[]): number[] => rows.map((r) => r.id);

describe('asks', () => {
  it('create then get: pending, raised now, input parsed', () => {
    clock.advance(3);
    const id = ask('owner');
    const a = store.asks.get(id);
    assert.ok(a);
    assert.equal(a.state, 'pending');
    assert.equal(a.task, 1);
    assert.equal(a.attempt, 1);
    assert.equal(a.tool, 'Bash');
    assert.deepEqual(a.input, { command: 'npm publish' });
    assert.equal(a.input_key, '{"command":"npm publish"}');
    assert.equal(a.scope_key, 'npm publish');
    assert.equal(a.reason, 'grey: Bash:npm');
    assert.equal(a.routed_to, 'owner');
    assert.equal(a.raised_at, T0 + 3);
    assert.equal(a.scope, null);
    assert.equal(a.answered_at, null);
    assert.equal(a.issue_raised_at, null);
    assert.equal(store.asks.get(999), undefined);
  });

  it('pending lists pending asks, all or by the account they are routed to, oldest first', () => {
    const o1 = ask('owner');
    clock.advance(1);
    const s1 = ask('second');
    clock.advance(1);
    const o2 = ask('owner');
    const done = ask('owner');
    store.asks.answer(done, { state: 'denied', by: 'owner' });
    const gone = ask('owner');
    store.asks.withdraw(gone);

    assert.deepEqual(ids(store.asks.pending('owner')), [o1, o2]);
    assert.deepEqual(ids(store.asks.pending('second')), [s1]);
    assert.deepEqual(ids(store.asks.pending()), [o1, s1, o2]);
    assert.deepEqual(ids(store.asks.pending('nobody')), []);
  });

  it('answer records the approval with its scope and time', () => {
    const id = ask('owner');
    clock.advance(7);
    store.asks.answer(id, { state: 'approved', scope: 'type', by: 'owner' });
    const a = store.asks.get(id);
    assert.ok(a);
    assert.equal(a.state, 'approved');
    assert.equal(a.scope, 'type');
    assert.equal(a.answered_by, 'owner');
    assert.equal(a.answered_at, T0 + 7);
    assert.equal(a.deny_reason, null);
  });

  it('answer records a denial with its reason', () => {
    const id = ask('owner');
    store.asks.answer(id, { state: 'denied', by: 'owner', deny_reason: 'not from a card' });
    const a = store.asks.get(id);
    assert.equal(a?.state, 'denied');
    assert.equal(a?.deny_reason, 'not from a card');
    assert.equal(a?.scope, null);
  });

  it('answer twice throws, and the first answer stands', () => {
    const id = ask('owner');
    store.asks.answer(id, { state: 'approved', scope: 'once', by: 'owner' });
    assert.throws(() => store.asks.answer(id, { state: 'denied', by: 'second' }));
    const a = store.asks.get(id);
    assert.equal(a?.state, 'approved');
    assert.equal(a?.answered_by, 'owner');
  });

  it('a withdrawn ask cannot be answered; withdrawing an answered ask changes nothing', () => {
    const w = ask('owner');
    store.asks.withdraw(w);
    assert.equal(store.asks.get(w)?.state, 'withdrawn');
    assert.throws(() => store.asks.answer(w, { state: 'approved', scope: 'once', by: 'owner' }));

    const ans = ask('owner');
    store.asks.answer(ans, { state: 'approved', scope: 'task', by: 'owner' });
    store.asks.withdraw(ans);
    assert.equal(store.asks.get(ans)?.state, 'approved');
  });

  it('agedWithoutIssue returns pending asks at least afterMs old with no issue raised yet', () => {
    const old = ask('owner');                 // raised T0
    clock.advance(1000);
    const edge = ask('owner');                // raised T0 + 1000
    clock.advance(1);
    const young = ask('second');              // raised T0 + 1001
    const answered = ask('owner');
    store.asks.answer(answered, { state: 'denied', by: 'owner' });
    const now = T0 + 2000;

    assert.deepEqual(ids(store.asks.agedWithoutIssue(now, 1000)), [old, edge]);
    assert.ok(!ids(store.asks.agedWithoutIssue(now, 1000)).includes(young));

    store.asks.markIssueRaised(old, now);
    assert.equal(store.asks.get(old)?.issue_raised_at, now);
    assert.deepEqual(ids(store.asks.agedWithoutIssue(now, 1000)), [edge]);
    assert.deepEqual(ids(store.asks.agedWithoutIssue(now + 1000, 1000)), [edge, young]);
  });
});
