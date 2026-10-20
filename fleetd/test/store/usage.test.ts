// UsageRepo (STEP-1-PLAN.md §2.3 `usage` columns, §3 3b last bullet; DESIGN §5 Anthropic
// usage windows per account, model and window).
//
// Methods chosen:
//   add(u: { account, model, span_s, window_start, input?, output?, cache_read?, cache_write?,
//            weighted? }): void   -- upsert: counts add to the row of (account, model, span_s,
//                                    window_start); a missing count adds 0
//   get(account, model, span_s, window_start): UsageRow | undefined
//   weighted(account, span_s, window_start): number   -- weighted summed over models; 0 if none
// The caller (step 2's stream-json reader) computes window_start; the store does not bucket.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let store: Store;

beforeEach(() => { store = memoryStore(); });
afterEach(() => store.close());

const W = 1_700_000_000;   // a window start (the caller's unit)

describe('usage', () => {
  it('add accumulates per (account, model, span_s, window_start)', () => {
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W,
      input: 100, output: 20, cache_read: 1000, cache_write: 50, weighted: 1.5 });
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W,
      input: 10, output: 2, cache_read: 0, cache_write: 5, weighted: 0.25 });
    assert.deepEqual(store.usage.get('owner', 'opus', 18000, W), {
      account: 'owner', model: 'opus', span_s: 18000, window_start: W,
      input: 110, output: 22, cache_read: 1000, cache_write: 55, weighted: 1.75,
    });
  });

  it('each key part separates rows', () => {
    const base = { input: 1, output: 1, cache_read: 0, cache_write: 0, weighted: 1 };
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W, ...base });
    store.usage.add({ account: 'second', model: 'opus', span_s: 18000, window_start: W, ...base });
    store.usage.add({ account: 'owner', model: 'haiku', span_s: 18000, window_start: W, ...base });
    store.usage.add({ account: 'owner', model: 'opus', span_s: 604800, window_start: W, ...base });
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W + 18000, ...base });
    for (const [a, m, s, w] of [
      ['owner', 'opus', 18000, W], ['second', 'opus', 18000, W], ['owner', 'haiku', 18000, W],
      ['owner', 'opus', 604800, W], ['owner', 'opus', 18000, W + 18000],
    ] as const) {
      assert.equal(store.usage.get(a, m, s, w)?.input, 1, `${a} ${m} ${s} ${w}`);
    }
    assert.equal(store.usage.get('owner', 'sonnet', 18000, W), undefined);
  });

  it('a missing count adds 0', () => {
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W, input: 5, weighted: 2 });
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W, output: 3 });
    const row = store.usage.get('owner', 'opus', 18000, W);
    assert.equal(row?.input, 5);
    assert.equal(row?.output, 3);
    assert.equal(row?.cache_read, 0);
    assert.equal(row?.weighted, 2);
  });

  it('weighted sums one account\'s window across models', () => {
    store.usage.add({ account: 'owner', model: 'opus', span_s: 18000, window_start: W, weighted: 3 });
    store.usage.add({ account: 'owner', model: 'haiku', span_s: 18000, window_start: W, weighted: 0.5 });
    store.usage.add({ account: 'second', model: 'opus', span_s: 18000, window_start: W, weighted: 100 });
    store.usage.add({ account: 'owner', model: 'opus', span_s: 604800, window_start: W, weighted: 100 });
    assert.equal(store.usage.weighted('owner', 18000, W), 3.5);
    assert.equal(store.usage.weighted('owner', 18000, W + 18000), 0);
  });
});
