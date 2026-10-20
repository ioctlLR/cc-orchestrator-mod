// EndpointRepo (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §5 endpoints, §8 observations and the swap
// log, G23).
//
// Pinned (the plan is silent):
// - setState(e, s, reason?, message?) returns true when the endpoint had no row, or its state
//   or reason changed; then `since` = clock.now(). A message-only change returns false but the
//   message is stored. updated_at = clock.now() on every call. A missing reason is null.
// - Methods added beside §2.3's: observations(e, sinceAt?): { at, kind, body }[] (at >= sinceAt,
//   ordered by at, then id; body parsed), modelStats(model): ModelStats row | undefined.
// - observe stamps at = clock.now().
// - swapStart returns the swap id; swapEnd sets ended_at; openSwaps(e) lists that endpoint's
//   swaps with ended_at null, ordered by started_at, then id.
// - setModelStats merges the given fields into the model's row (creating it), updated_at = now.
// - Step 2 sub-item 0c (STEP-2-PLAN §3 "0c"; DESIGN §5 "Swap log": the attempts held and waiting):
//   a swap row is opened at the first loading poll, before the loaded model is known, and the
//   scheduler fills its lists. So: NewSwap.model_loaded and SwapRow.model_loaded are string | null
//   (null while open). swapEnd(id, at, fill?) with fill { model_left, model_loaded } also sets
//   those two columns (without fill they are left as they are; the unknown/already-ended throws
//   stand either way). setSwapAttempts(id, held, waiting) replaces both JSON lists (not a merge),
//   on any existing row, open or ended; it throws on an unknown swap; openSwaps returns them
//   parsed.
// - Ruled 2026-10-20 at the 0c test review (overturning step 1 7b's "no row on a failed load"):
//   a failed load ENDS its row, which is never deleted: ended_at set, model_loaded left null.
//   There is no swapDrop; a swap row is never removed. An ended row with model_loaded null is a
//   failed load, and setSwapAttempts on it still works.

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

describe('endpoints.setState', () => {
  it('returns changed only on a state or reason change', () => {
    const e = 'llama-router';
    assert.equal(store.endpoints.state(e), undefined);
    assert.equal(store.endpoints.setState(e, 'up'), true);              // first sighting
    clock.advance(10);
    assert.equal(store.endpoints.setState(e, 'up'), false);
    assert.equal(store.endpoints.state(e)?.since, T0);
    assert.equal(store.endpoints.state(e)?.updated_at, T0 + 10);

    clock.advance(10);
    assert.equal(store.endpoints.setState(e, 'down', 'unreachable', 'ECONNREFUSED'), true);
    const down = store.endpoints.state(e);
    assert.ok(down);
    assert.equal(down.endpoint, e);
    assert.equal(down.state, 'down');
    assert.equal(down.reason, 'unreachable');
    assert.equal(down.message, 'ECONNREFUSED');
    assert.equal(down.since, T0 + 20);

    clock.advance(10);
    assert.equal(store.endpoints.setState(e, 'down', 'unreachable', 'timeout'), false);  // message only
    assert.equal(store.endpoints.state(e)?.message, 'timeout');
    assert.equal(store.endpoints.state(e)?.since, T0 + 20);

    clock.advance(10);
    assert.equal(store.endpoints.setState(e, 'down', 'http_500'), true);                 // reason
    assert.equal(store.endpoints.state(e)?.since, T0 + 40);
    assert.equal(store.endpoints.setState(e, 'config_error', 'http_500'), true);         // state
    assert.equal(store.endpoints.setState(e, 'up'), true);
    assert.equal(store.endpoints.state(e)?.reason, null);
  });

  it('keeps one row per endpoint', () => {
    store.endpoints.setState('llama-router', 'up');
    store.endpoints.setState('anthropic', 'config_error', 'no_token');
    assert.equal(store.endpoints.state('llama-router')?.state, 'up');
    assert.equal(store.endpoints.state('anthropic')?.reason, 'no_token');
  });
});

describe('endpoints observations', () => {
  it('observe appends timestamped observations, read back per endpoint', () => {
    store.endpoints.observe('llama-router', 'router', { status: 'ok' });
    clock.advance(5000);
    store.endpoints.observe('llama-router', 'status', { models: { 'flash-next': { slots: null } } });
    store.endpoints.observe('other', 'router', {});
    assert.deepEqual(store.endpoints.observations('llama-router'), [
      { at: T0, kind: 'router', body: { status: 'ok' } },
      { at: T0 + 5000, kind: 'status', body: { models: { 'flash-next': { slots: null } } } },
    ]);
    assert.deepEqual(
      store.endpoints.observations('llama-router', T0 + 1).map((o: { kind: string }) => o.kind),
      ['status'],
    );
  });
});

describe('endpoints swap log', () => {
  it('swapStart / swapEnd / openSwaps', () => {
    const s1 = store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '0', model_left: 'flash-next', model_loaded: 'coder', at: T0 + 1 });
    const s2 = store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '1', model_left: null, model_loaded: 'vision', at: T0 + 2 });
    store.endpoints.swapStart({ endpoint: 'elsewhere', gpu: '0', model_left: null, model_loaded: 'x', at: T0 });

    const open = store.endpoints.openSwaps('llama-router');
    assert.deepEqual(open.map((s: { id: number }) => s.id), [s1, s2]);
    const first = open[0];
    assert.ok(first);
    assert.equal(first.gpu, '0');
    assert.equal(first.model_left, 'flash-next');
    assert.equal(first.model_loaded, 'coder');
    assert.equal(first.started_at, T0 + 1);
    assert.equal(first.ended_at, null);
    assert.equal(open[1]?.model_left, null);

    store.endpoints.swapEnd(s1, T0 + 90_000);
    assert.deepEqual(store.endpoints.openSwaps('llama-router').map((s: { id: number }) => s.id), [s2]);
    store.endpoints.swapEnd(s2, T0 + 95_000);
    assert.deepEqual(store.endpoints.openSwaps('llama-router'), []);
  });

  it('swapEnd throws on an unknown swap and the second time; the first ended_at stays', () => {
    const s = store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '0', model_left: null, model_loaded: 'x', at: T0 });
    assert.throws(() => store.endpoints.swapEnd(s + 100, T0 + 1), /unknown swap/);
    store.endpoints.swapEnd(s, T0 + 5);
    assert.throws(() => store.endpoints.swapEnd(s, T0 + 9), /already ended/);
    const row = store.db.prepare('SELECT ended_at FROM swaps WHERE id = ?').get(s) as { ended_at: number };
    assert.equal(row.ended_at, T0 + 5);
  });
});

describe('endpoints swap log: open rows and the scheduler\'s lists (0c)', () => {
  const E = 'llama-router';
  const raw = (id: number) => store.db.prepare('SELECT * FROM swaps WHERE id = ?').get(id) as Record<string, unknown> | undefined;

  it('swapStart with model_loaded null opens a row; swapEnd with a fill sets model_left and model_loaded', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: 'flash-next', model_loaded: null, at: T0 + 1 });
    const [open] = store.endpoints.openSwaps(E);
    assert.ok(open);
    assert.equal(open.id, id);
    assert.equal(open.model_loaded, null);
    assert.equal(open.model_left, 'flash-next');
    assert.deepEqual(open.held, []);
    assert.deepEqual(open.waiting, []);
    store.endpoints.swapEnd(id, T0 + 9_000, { model_left: null, model_loaded: 'coder' });
    assert.deepEqual(store.endpoints.openSwaps(E), []);
    const r = raw(id);
    assert.equal(r?.model_loaded, 'coder');
    assert.equal(r?.model_left, null);
    assert.equal(r?.ended_at, T0 + 9_000);
  });

  it('swapEnd without a fill leaves model_left and model_loaded as they were', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: 'a', model_loaded: 'b', at: T0 });
    store.endpoints.swapEnd(id, T0 + 5);
    assert.equal(raw(id)?.model_left, 'a');
    assert.equal(raw(id)?.model_loaded, 'b');
  });

  it('swapEnd with a fill still throws on an unknown swap and on an ended one, changing nothing', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: null, model_loaded: null, at: T0 });
    assert.throws(() => store.endpoints.swapEnd(id + 100, T0 + 1, { model_left: null, model_loaded: 'x' }), /unknown swap/);
    store.endpoints.swapEnd(id, T0 + 5, { model_left: null, model_loaded: 'x' });
    assert.throws(() => store.endpoints.swapEnd(id, T0 + 9, { model_left: 'y', model_loaded: 'z' }), /already ended/);
    assert.equal(raw(id)?.model_loaded, 'x');
    assert.equal(raw(id)?.model_left, null);
    assert.equal(raw(id)?.ended_at, T0 + 5);
  });

  it('a failed load: an open row ended with no fill keeps model_loaded null, stays in the table, and takes setSwapAttempts', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: 'a', model_loaded: null, at: T0 });
    store.endpoints.setSwapAttempts(id, [1], [2]);
    store.endpoints.swapEnd(id, T0 + 4_000);
    assert.deepEqual(store.endpoints.openSwaps(E), []);
    const r = raw(id);
    assert.ok(r, 'never deleted');
    assert.equal(r.ended_at, T0 + 4_000);
    assert.equal(r.model_loaded, null);
    assert.equal(r.held, '[1]');
    assert.equal(r.waiting, '[2]');
    store.endpoints.setSwapAttempts(id, [1, 3], []);
    assert.deepEqual(JSON.parse(raw(id)?.held as string), [1, 3]);
    assert.equal(raw(id)?.waiting, '[]');
    assert.equal(raw(id)?.ended_at, T0 + 4_000);
  });

  it('setSwapAttempts replaces both lists (not a merge), stored as JSON and read back parsed', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: null, model_loaded: null, at: T0 });
    store.endpoints.setSwapAttempts(id, [1, 2], [3]);
    assert.deepEqual(store.endpoints.openSwaps(E)[0]?.held, [1, 2]);
    assert.deepEqual(store.endpoints.openSwaps(E)[0]?.waiting, [3]);
    store.endpoints.setSwapAttempts(id, [4], []);
    assert.deepEqual(store.endpoints.openSwaps(E)[0]?.held, [4]);
    assert.deepEqual(store.endpoints.openSwaps(E)[0]?.waiting, []);
    assert.equal(raw(id)?.held, '[4]');
    assert.equal(raw(id)?.waiting, '[]');
  });

  it('setSwapAttempts works on an ended row too; throws on an unknown swap', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: null, model_loaded: 'b', at: T0 });
    store.endpoints.swapEnd(id, T0 + 1);
    store.endpoints.setSwapAttempts(id, [9], [10]);
    assert.equal(raw(id)?.held, '[9]');
    assert.equal(raw(id)?.waiting, '[10]');
    assert.throws(() => store.endpoints.setSwapAttempts(id + 100, [], []), /unknown swap/);
  });
});

describe('endpoints model stats', () => {
  it('setModelStats merges partial updates', () => {
    assert.equal(store.endpoints.modelStats('flash-next'), undefined);
    store.endpoints.setModelStats('flash-next', { load_ms_ewma: 42_000 });
    clock.advance(7);
    store.endpoints.setModelStats('flash-next', { decode_tok_s: 55.5, prefill_tok_s: 900 });
    const m = store.endpoints.modelStats('flash-next');
    assert.ok(m);
    assert.equal(m.model, 'flash-next');
    assert.equal(m.load_ms_ewma, 42_000);
    assert.equal(m.decode_tok_s, 55.5);
    assert.equal(m.prefill_tok_s, 900);
    assert.equal(m.updated_at, T0 + 7);
  });
});
