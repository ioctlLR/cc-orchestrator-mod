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
