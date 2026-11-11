// 4g: usage windows, weights, server utilization, pacing and the levers (STEP-2-PLAN.md §2.8 4g,
// §3 Item 4 4g, G437, G438; DESIGN §5 Anthropic levers 1-4, §12). Module: src/anthropic/usage.ts.
//
// Rules pinned here (the implementer follows these exactly):
//
// Units. clock.now() is epoch ms. Window starts are seconds: window_start = floor(now_s / span_s)
//   × span_s with now_s = floor(clock.now() / 1000). RateLimit.resetsAt and its windows' resetsAt
//   are Unix seconds. Every `until` the meter returns is ms (resetsAt × 1000).
//
// R1 weightedOf(u, weights) (G437):
//   key = the second '-'-separated field of u.model when u.model starts with 'claude-'
//         ('claude-opus-5-5' → 'opus', 'claude-haiku-4-5-20251001' → 'haiku'); otherwise u.model
//   weight = weights[key].token_weight, or 1 when weights has no such key
//   weighted = (input + cacheWrite5m + cacheWrite1h + output + 0.1 × cacheRead) × weight
//
// R2 record(account, u): for each window in config().accounts.get(account).anthropic.budget.windows,
//   store.usage.add({ account, model: u.model (the full id, not the key), span_s, window_start
//   (bucketed at clock.now()), input, output, cache_read: cacheRead,
//   cache_write: cacheWrite5m + cacheWrite1h, weighted: weightedOf(u, endpoints.anthropic.models).weighted }).
//   An account not in config: no rows, no throw.
//
// R3 level(account): u = the max of
//   - for each configured window: store.usage.weighted(account, span_s, current window_start) / weighted_tokens
//   - every server window's utilization kept from rate() (every window name counts; a window
//     whose resetsAt × 1000 ≤ now is dropped; a window with no resetsAt is kept until a later event
//     replaces it under the same name; a window without utilization is ignored)
//   - 0
//   and Infinity while a rejection is in force (R4). An account not in config: 0.
//
// "The end of the longest local window" at time t: for the configured window with the largest
//   span_s, (floor(t_s / span_s) × span_s + span_s) × 1000, in ms.
//
// R4 rate(account, r): per window name, the latest {utilization, resetsAt} replaces the earlier one;
//   names not in r are kept (the windows of every event, rejected or not, are merged this way).
//   'allowed_warning' behaves exactly as 'allowed'. A window's own status (even 'rejected') is
//   ignored: only the top-level r.status caps.
//   r.status === 'rejected': the account is capped until a clear time C, fixed when rate() is called:
//     C = r.resetsAt × 1000 when r.resetsAt is set;
//       else the latest resetsAt × 1000 among r.windows that have one;
//       else the end of the longest local window at the time of the call.
//   The rejection is in force while now < C. A later non-rejected event does not lift it; the clock
//   does. A rejection never fails open.
//
// R5 pacingMs(account) (G438), with levers from config: base = pacing.base_ms, max = pacing.max_ms
//   scaled = base                                          when u < 0.5
//          = round(base + (max − base) × (u − 0.5) / 0.5)  when 0.5 ≤ u < 1
//          = max                                           when u ≥ 1 (Infinity included)
//   rpm floor, only when anthropic.rate.rpm is set: gap = 60000 / rpm; the meter keeps, per account,
//   `last` = the time of the last answer it scheduled. result = max(scaled, last === undefined ? 0 :
//   last + gap − now) and then last = now + result. The floor is not capped by max. Without rpm the
//   meter keeps no state and returns scaled. An account not in config: 0 (it has no pacing to read;
//   canStart refuses it anyway, R7 0).
//
// R6 levers (G438): config().policy.anthropic_levers { slow, steer, cap }, each key defaulting to
//   0.8, 0.9, 1.0 when the object or the key is absent.
//   steering(account) = level ≥ steer. An account not in config: false.
//
// R7 canStart(account), checked in this order:
//   0. account not in config: { ok: false, reason } (fail closed), no `until`
//   a. rejection in force (R4): { ok: false, until: C }
//   b. level ≥ cap: { ok: false, until } where until is the latest of: for each configured window
//      whose local ratio ≥ cap, (window_start + span_s) × 1000; for each server window whose
//      utilization ≥ cap, its resetsAt × 1000, or, when it has no resetsAt, the end of the
//      longest local window now
//   c. level ≥ slow and a start was counted at time s with now < s + pacing.max_ms:
//      { ok: false, until: s + pacing.max_ms }
//   d. otherwise { ok: true }, and now is counted as the account's last start (every ok counts,
//      at any level). A refusal counts nothing.
//   Every refusal's reason contains the account name; the time it clears is carried in `until`,
//   and the reason's wording beyond the account name is not pinned. An ok answer is exactly
//   { ok: true }, with no other keys (deepStrictEqual).
//
// R8 every lookup is per account: usage, server windows, the rejection, the rpm floor and starts.
//
// R9 cost(account, usd) (G461, G466(4); added in 4h): each turn's cost is added to the account's total for the
//   current UTC day (day = floor(now / 86_400_000)). canStart refuses while that total is ≥ the account's
//   anthropic.budget.usd_per_day: { ok: false, reason naming the account, until: the next UTC midnight in ms }; a
//   new day starts the total at 0; with usd_per_day unset nothing is refused for cost. A cost that is not a
//   finite number ≥ 0 is ignored. Per account (R8). The total lives in the store (anthropic_spend, SCHEMA_V12), so a
//   new meter over the same store (a restart of fleetd) keeps it (2026-11-11).
//
// R10 (2026-11-11) rate(account, r) of a configured account appends one anthropic_rate row (at = clock.now(), status,
//   resets_at, the windows as sent, as JSON) before anything else, so a cap can be diagnosed after the event; rows
//   older than 30 days are pruned at each append. A restart does not reload them (the server windows stay in memory).
//
// The config is hand-built: the meter reads only accounts.get(name).anthropic, endpoints.anthropic.models
// and policy.anthropic_levers.

// Fail-closed inputs (describe "fail-closed inputs" at the end): a resetsAt counts only when it is a
//   finite number; with no usable clear time a rejection is C = Infinity (capped, no `until` key); a
//   utilization that is not finite is ignored and level never returns NaN (Infinity instead); window
//   entries that are not objects are skipped and the rejection is recorded regardless; weighted_tokens
//   <= 0 gives ratio Infinity; a rejection's C only grows while in force; record() clamps token counts
//   to finite non-negative numbers; at most 32 window names of at most 128 characters are kept per
//   account, a new name past either bound caps the account until the end of the longest local window;
//   rpm <= 0 is unset; rate() for an account not in config is a no-op.
//
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AnthropicMeter, weightedOf } from '../../src/anthropic/usage.ts';
import type { Usage, RateLimit } from '../../src/anthropic/frames.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import { FakeClock } from '../helpers/clock.ts';
import { memoryStore, T0 } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

// T0 = 1_700_000_000_000 ms = 1_700_000_000 s.
// span 3600:   window_start 1_699_999_200, ends 1_700_002_800 (T0 + 2_800_000 ms)
// span 18000:  window_start 1_699_992_000, ends 1_700_010_000 (T0 + 10_000_000 ms)

const WEIGHTS = { opus: { token_weight: 5 }, fable: { token_weight: 5 }, sonnet: { token_weight: 1 }, haiku: { token_weight: 0.2 } };

function usage(p: Partial<Usage> & { model: string }): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messageId: 'msg_1', ...p };
}

interface AcctSpec {
  windows: { span_s: number; weighted_tokens: number }[];
  pacing?: { base_ms: number; max_ms: number };
  rpm?: number;
  usd_per_day?: number;
}

/** A FleetConfig with only the fields the meter reads. */
function config(accts: Record<string, AcctSpec>, levers?: Record<string, number>): FleetConfig {
  const accounts = new Map();
  for (const [name, a] of Object.entries(accts)) {
    accounts.set(name, {
      name,
      anthropic: {
        rate: a.rpm === undefined ? {} : { rpm: a.rpm },
        budget: { windows: a.windows, ...(a.usd_per_day !== undefined ? { usd_per_day: a.usd_per_day } : {}) },
        pacing: a.pacing ?? { base_ms: 0, max_ms: 30000 },
      },
    });
  }
  return {
    accounts,
    endpoints: { anthropic: { backend: 'claude', auth: 'oauth-token', models: { opus: { token_weight: 1 }, haiku: { token_weight: 0.2 } } } },
    policy: levers === undefined ? {} : { anthropic_levers: levers },
  } as unknown as FleetConfig;
}

// One window of 1000 weighted tokens and opus weight 1: record(input: N) → level N / 1000.
const ONE = { windows: [{ span_s: 3600, weighted_tokens: 1000 }] };

let store: Store;
let clock: FakeClock;
let cfg: FleetConfig;
let meter: AnthropicMeter;

function make(c: FleetConfig): void {
  cfg = c;
  meter = new AnthropicMeter({ store, config: () => cfg, clock });
}

/** Spend `input` opus tokens (weight 1) on `account` now. */
function spend(account: string, input: number): void {
  meter.record(account, usage({ model: 'claude-opus-5-5', input }));
}

beforeEach(() => { clock = new FakeClock(T0); store = memoryStore(clock); });
afterEach(() => store.close());

const near = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≉ ${b}`);

describe('R1 weightedOf: key by prefix, weight, formula', () => {
  const rows: { name: string; u: Usage; key: string; weighted: number }[] = [
    { name: 'opus, every field', u: usage({ model: 'claude-opus-5-5', input: 100, cacheWrite5m: 30, cacheWrite1h: 20, output: 50, cacheRead: 1000 }),
      key: 'opus', weighted: (100 + 30 + 20 + 50 + 100) * 5 },          // 1500
    { name: 'haiku, cache reads at a tenth', u: usage({ model: 'claude-haiku-5-5', input: 1000, output: 500, cacheRead: 2000 }),
      key: 'haiku', weighted: (1000 + 500 + 200) * 0.2 },               // 340
    { name: 'fable', u: usage({ model: 'claude-fable-5-1', output: 10 }), key: 'fable', weighted: 50 },
    { name: 'a dated id', u: usage({ model: 'claude-haiku-4-5-20251001', input: 10 }), key: 'haiku', weighted: 2 },
    { name: 'sonnet', u: usage({ model: 'claude-sonnet-5-5', input: 7 }), key: 'sonnet', weighted: 7 },
    { name: 'a claude- key not configured: weight 1', u: usage({ model: 'claude-mythos-1-0', input: 40 }), key: 'mythos', weighted: 40 },
    { name: 'no claude- prefix: the id is the key, weight 1', u: usage({ model: '<synthetic>', input: 3 }), key: '<synthetic>', weighted: 3 },
    { name: 'a bare alias that is configured', u: usage({ model: 'opus', input: 2 }), key: 'opus', weighted: 10 },
    { name: 'zero usage', u: usage({ model: 'claude-opus-5-5' }), key: 'opus', weighted: 0 },
  ];
  for (const r of rows) {
    it(r.name, () => {
      const got = weightedOf(r.u, WEIGHTS);
      assert.equal(got.key, r.key);
      near(got.weighted, r.weighted);
    });
  }
});

describe('R2 record: one row per configured window, bucketed in seconds', () => {
  it('upserts every window with the full model id, the cache-write sum and the weight', () => {
    make(config({ owner: { windows: [{ span_s: 3600, weighted_tokens: 1000 }, { span_s: 18000, weighted_tokens: 5000 }] } }));
    // haiku weight 0.2 in this config: (100 + 10 + 5 + 40 + 0.1 × 200) × 0.2 = 175 × 0.2 = 35
    const u = usage({ model: 'claude-haiku-5-5', input: 100, cacheWrite5m: 10, cacheWrite1h: 5, output: 40, cacheRead: 200 });
    meter.record('owner', u);
    for (const [span, start] of [[3600, 1_699_999_200], [18000, 1_699_992_000]] as const) {
      const row = store.usage.get('owner', 'claude-haiku-5-5', span, start);
      assert.ok(row, `row for span ${span}`);
      assert.equal(row.input, 100);
      assert.equal(row.output, 40);
      assert.equal(row.cache_read, 200);
      assert.equal(row.cache_write, 15);
      near(row.weighted, 35);
    }
  });

  it('accumulates within a window and opens a new row in the next', () => {
    make(config({ owner: ONE }));
    spend('owner', 100);
    clock.advance(2_799_999);              // still inside the 3600 s window
    spend('owner', 50);
    assert.equal(store.usage.get('owner', 'claude-opus-5-5', 3600, 1_699_999_200)?.input, 150);
    clock.advance(1);                      // now_s = 1_700_002_800: the next window
    spend('owner', 7);
    assert.equal(store.usage.get('owner', 'claude-opus-5-5', 3600, 1_700_002_800)?.input, 7);
    assert.equal(store.usage.get('owner', 'claude-opus-5-5', 3600, 1_699_999_200)?.input, 150);
  });

  it('an account not in config writes nothing and does not throw', () => {
    make(config({ owner: ONE }));
    spend('nobody', 100);
    assert.equal(store.usage.weighted('nobody', 3600, 1_699_999_200), 0);
  });
});

describe('R3 level: local ratio of the current window, max over windows', () => {
  const rows: { name: string; windows: AcctSpec['windows']; input: number; advance: number; level: number }[] = [
    { name: 'nothing spent', windows: ONE.windows, input: 0, advance: 0, level: 0 },
    { name: '800 of 1000', windows: ONE.windows, input: 800, advance: 0, level: 0.8 },
    { name: 'over the cap', windows: ONE.windows, input: 1500, advance: 0, level: 1.5 },
    { name: 'the max of two windows (600/1000, 600/4000)', windows: [{ span_s: 3600, weighted_tokens: 1000 }, { span_s: 18000, weighted_tokens: 4000 }],
      input: 600, advance: 0, level: 0.6 },
    { name: 'the max of two windows, the long one binding (600/2000, 600/400)', windows: [{ span_s: 3600, weighted_tokens: 2000 }, { span_s: 18000, weighted_tokens: 400 }],
      input: 600, advance: 0, level: 1.5 },
    { name: 'last ms of the window still counts', windows: ONE.windows, input: 500, advance: 2_799_999, level: 0.5 },
    { name: 'the next window starts empty', windows: ONE.windows, input: 500, advance: 2_800_000, level: 0 },
  ];
  for (const r of rows) {
    it(r.name, () => {
      make(config({ owner: { windows: r.windows } }));
      if (r.input > 0) spend('owner', r.input);
      clock.advance(r.advance);
      near(meter.level('owner'), r.level);
    });
  }

  it('an account not in config is 0', () => {
    make(config({ owner: ONE }));
    assert.equal(meter.level('nobody'), 0);
  });
});

describe('R4 rate: server utilization per window name', () => {
  const allowed = (windows: RateLimit['windows']): RateLimit => ({ status: 'allowed', windows });

  it('the measured A-S2 frame: seven_day 0.02', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'allowed', resetsAt: 1794168000,
      windows: { seven_day: { utilization: 0.02, resetsAt: 1794168000, status: 'allowed' } } });
    near(meter.level('owner'), 0.02);
  });

  const rows: { name: string; spent: number; events: RateLimit['windows'][]; advance: number; level: number }[] = [
    { name: 'server above local wins', spent: 300, events: [{ seven_day: { utilization: 0.85, resetsAt: 1_700_003_600 } }], advance: 0, level: 0.85 },
    { name: 'local above server wins', spent: 900, events: [{ seven_day: { utilization: 0.4, resetsAt: 1_700_003_600 } }], advance: 0, level: 0.9 },
    { name: 'every window name counts', spent: 0, events: [{ seven_day: { utilization: 0.3, resetsAt: 1_700_003_600 },
      seven_day_overage_included: { utilization: 0.7, resetsAt: 1_700_003_600 } }], advance: 0, level: 0.7 },
    { name: 'the latest value of a name replaces the earlier', spent: 0, events: [{ seven_day: { utilization: 0.9, resetsAt: 1_700_003_600 } },
      { seven_day: { utilization: 0.2, resetsAt: 1_700_003_600 } }], advance: 0, level: 0.2 },
    { name: 'a name absent from a later event is kept', spent: 0, events: [{ five_hour: { utilization: 0.6, resetsAt: 1_700_003_600 } },
      { seven_day: { utilization: 0.1, resetsAt: 1_700_003_600 } }], advance: 0, level: 0.6 },
    { name: 'a window without utilization is ignored', spent: 0, events: [{ seven_day: { resetsAt: 1_700_003_600, status: 'allowed' } }], advance: 0, level: 0 },
    { name: 'kept until 1 ms before its resetsAt', spent: 0, events: [{ seven_day: { utilization: 0.6, resetsAt: 1_700_003_600 } }], advance: 3_599_999, level: 0.6 },
    { name: 'dropped at its resetsAt', spent: 0, events: [{ seven_day: { utilization: 0.6, resetsAt: 1_700_003_600 } }], advance: 3_600_000, level: 0 },
  ];
  for (const r of rows) {
    it(r.name, () => {
      // an 18000 s window so the local spend survives the 3_600_000 ms advance in the last rows
      make(config({ owner: { windows: [{ span_s: 18000, weighted_tokens: 1000 }] } }));
      if (r.spent > 0) spend('owner', r.spent);
      for (const w of r.events) meter.rate('owner', allowed(w));
      clock.advance(r.advance);
      near(meter.level('owner'), r.level);
    });
  }

  it('rejected: level is Infinity until resetsAt, whatever later events say', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_600, windows: {} });
    assert.equal(meter.level('owner'), Infinity);
    meter.rate('owner', allowed({ seven_day: { utilization: 0.1, resetsAt: 1_700_003_600 } }));
    clock.advance(599_999);
    assert.equal(meter.level('owner'), Infinity);
    clock.advance(1);                      // now = 1_700_000_600_000
    near(meter.level('owner'), 0.1);
  });

  it('allowed_warning behaves as allowed (h-partial.jsonl: seven_day 0.81)', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'allowed_warning', resetsAt: 1_700_003_600,
      windows: { seven_day: { utilization: 0.81, resetsAt: 1_700_003_600, status: 'allowed_warning' } } });
    near(meter.level('owner'), 0.81);
    assert.equal(meter.steering('owner'), false);
    assert.deepEqual(meter.canStart('owner'), { ok: true });
  });

  it('a window\'s own rejected status is ignored: top-level allowed, five_hour rejected at 0.5', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'allowed', resetsAt: 1_700_003_600,
      windows: { five_hour: { utilization: 0.5, resetsAt: 1_700_003_600, status: 'rejected' } } });
    near(meter.level('owner'), 0.5);
    assert.deepEqual(meter.canStart('owner'), { ok: true });
  });

  it('rejected with no top-level resetsAt: the latest resetsAt among its windows', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', windows: {
      five_hour: { utilization: 0.3, resetsAt: 1_700_000_900 },
      seven_day: { utilization: 0.2, resetsAt: 1_700_001_200 },
      other: { utilization: 0.1 } } });              // no resetsAt: no part in C
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) assert.equal(got.until, 1_700_001_200_000);
    clock.advance(1_199_999);
    assert.equal(meter.level('owner'), Infinity);
    clock.advance(1);                                // now = C: lifted; both timed windows dropped, `other` kept
    near(meter.level('owner'), 0.1);
  });

  it('rejected with no resetsAt anywhere: the end of the longest local window', () => {
    make(config({ owner: { windows: [{ span_s: 3600, weighted_tokens: 1000 }, { span_s: 18000, weighted_tokens: 1000 }] } }));
    meter.rate('owner', { status: 'rejected', windows: { five_hour: { utilization: 1.0 } } });
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) { assert.equal(got.until, 1_700_010_000_000); assert.match(got.reason, /owner/); }
    clock.advance(9_999_999);
    assert.equal(meter.level('owner'), Infinity);
  });

  it('a server window with no resetsAt is kept until replaced; its cap clears at the end of the longest local window', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'allowed', windows: { five_hour: { utilization: 1.0 } } });
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) assert.equal(got.until, 1_700_002_800_000);
    clock.advance(50_000_000);
    near(meter.level('owner'), 1.0);
    meter.rate('owner', { status: 'allowed', windows: { five_hour: { utilization: 0.2 } } });
    near(meter.level('owner'), 0.2);
  });

  it('the h-rate-rejected.jsonl frame: windows merged, capped until 1794200400 s, level 0.4 after', () => {
    const line = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'anthropic', 'h-rate-rejected.jsonl'), 'utf8')
      .split('\n').find((l) => l.includes('"rate_limit_event"'));
    assert.ok(line);
    const info = JSON.parse(line).rate_limit_info;   // { status, resetsAt, unifiedWindows: { five_hour 1 rejected, seven_day 0.4 allowed } }
    const r: RateLimit = { status: info.status, resetsAt: info.resetsAt, windows: info.unifiedWindows };
    clock = new FakeClock(1_794_190_000_000);        // 10_400 s before the fixture's resetsAt
    make(config({ owner: ONE }));
    meter.rate('owner', r);
    assert.equal(meter.level('owner'), Infinity);
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) assert.equal(got.until, 1_794_200_400_000);
    clock.advance(10_400_000);                       // now = 1_794_200_400_000: lifted, five_hour dropped
    near(meter.level('owner'), 0.4);                 // seven_day (resetsAt 1794600000) kept from the rejected event
    assert.deepEqual(meter.canStart('owner'), { ok: true });
  });
});

describe('R5 pacingMs: base below 0.5, linear to max at 1.0', () => {
  const rows: { pacing: { base_ms: number; max_ms: number }; input: number; ms: number }[] = [
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 0, ms: 0 },
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 499, ms: 0 },
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 500, ms: 0 },
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 750, ms: 15000 },
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 900, ms: 24000 },
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 1000, ms: 30000 },
    { pacing: { base_ms: 0, max_ms: 30000 }, input: 2000, ms: 30000 },
    { pacing: { base_ms: 1000, max_ms: 5000 }, input: 100, ms: 1000 },
    { pacing: { base_ms: 1000, max_ms: 5000 }, input: 600, ms: 1800 },     // 1000 + 4000 × 0.2
    { pacing: { base_ms: 1000, max_ms: 5000 }, input: 875, ms: 4000 },     // 1000 + 4000 × 0.75
    { pacing: { base_ms: 1000, max_ms: 7000 }, input: 501, ms: 1012 },     // 1000 + 6000 × 0.002 = 1012
    { pacing: { base_ms: 0, max_ms: 1000 }, input: 5005, ms: 1000 },
  ];
  for (const r of rows) {
    it(`base ${r.pacing.base_ms}, max ${r.pacing.max_ms}, u ${r.input / 1000} → ${r.ms}`, () => {
      make(config({ owner: { ...ONE, pacing: r.pacing } }));
      if (r.input > 0) spend('owner', r.input);
      assert.equal(meter.pacingMs('owner'), r.ms);
    });
  }

  it('rounds to whole ms (base 0, max 1000, u 0.5005 → 1)', () => {
    make(config({ owner: { windows: [{ span_s: 3600, weighted_tokens: 10000 }], pacing: { base_ms: 0, max_ms: 1000 } } }));
    spend('owner', 5005);                  // 0 + 1000 × 0.001 = 1
    assert.equal(meter.pacingMs('owner'), 1);
  });

  it('a rejection paces at max', () => {
    make(config({ owner: { ...ONE, pacing: { base_ms: 0, max_ms: 30000 } } }));
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_600, windows: {} });
    assert.equal(meter.pacingMs('owner'), 30000);
  });

  it('without rpm, repeated calls at one instant all return the scaled value', () => {
    make(config({ owner: { ...ONE, pacing: { base_ms: 1000, max_ms: 5000 } } }));
    assert.deepEqual([meter.pacingMs('owner'), meter.pacingMs('owner'), meter.pacingMs('owner')], [1000, 1000, 1000]);
  });

  it('an account not in config: 0', () => {
    make(config({ owner: { ...ONE, pacing: { base_ms: 1000, max_ms: 5000 } } }));
    assert.equal(meter.pacingMs('nobody'), 0);
  });
});

describe('R5 pacingMs: the rpm floor spaces one account\'s answers 60000 / rpm apart', () => {
  // Each step: advance, then call pacingMs once. `last` after each call = now + result.
  const rows: { name: string; rpm: number; pacing: { base_ms: number; max_ms: number }; input: number;
    steps: { advance: number; ms: number }[] }[] = [
    { name: 'rpm 60, u 0: gap 1000', rpm: 60, pacing: { base_ms: 0, max_ms: 30000 }, input: 0, steps: [
      { advance: 0, ms: 0 },        // first answer: no floor; last = T0
      { advance: 0, ms: 1000 },     // T0 + 1000 − T0; last = T0 + 1000
      { advance: 0, ms: 2000 },     // T0 + 2000 − T0; last = T0 + 2000
      { advance: 5000, ms: 0 },     // T0 + 3000 − T0 − 5000 < 0; last = T0 + 5000
      { advance: 400, ms: 600 },    // T0 + 6000 − T0 − 5400; last = T0 + 6000
    ] },
    { name: 'rpm 50: gap 1200', rpm: 50, pacing: { base_ms: 0, max_ms: 30000 }, input: 0, steps: [
      { advance: 0, ms: 0 }, { advance: 0, ms: 1200 }, { advance: 1200, ms: 1200 }, { advance: 3600, ms: 0 },
    ] },
    { name: 'the scaled delay wins when larger', rpm: 60, pacing: { base_ms: 0, max_ms: 30000 }, input: 750, steps: [
      { advance: 0, ms: 15000 },    // last = T0 + 15000
      { advance: 0, ms: 16000 },    // T0 + 16000 − T0 > 15000; last = T0 + 16000
      { advance: 20000, ms: 15000 },// floor 0 (T0 + 17000 − T0 − 20000 < 0), scaled 15000
    ] },
    { name: 'the floor is not capped by max_ms', rpm: 60, pacing: { base_ms: 0, max_ms: 500 }, input: 1000, steps: [
      { advance: 0, ms: 500 },      // last = T0 + 500
      { advance: 0, ms: 1500 },     // T0 + 500 + 1000 − T0; last = T0 + 1500
    ] },
  ];
  for (const r of rows) {
    it(r.name, () => {
      make(config({ owner: { ...ONE, pacing: r.pacing, rpm: r.rpm } }));
      if (r.input > 0) spend('owner', r.input);
      const got: number[] = [];
      for (const s of r.steps) { clock.advance(s.advance); got.push(meter.pacingMs('owner')); }
      assert.deepEqual(got, r.steps.map((s) => s.ms));
    });
  }
});

describe('R6 steering: level ≥ steer (default 0.9)', () => {
  const rows: { name: string; levers?: Record<string, number>; input: number; steering: boolean }[] = [
    { name: 'default, u 0', input: 0, steering: false },
    { name: 'default, u 0.899', input: 899, steering: false },
    { name: 'default, u 0.9', input: 900, steering: true },
    { name: 'default, u 1.2', input: 1200, steering: true },
    { name: 'steer 0.5, u 0.5', levers: { steer: 0.5 }, input: 500, steering: true },
    { name: 'steer 0.5, u 0.499', levers: { steer: 0.5 }, input: 499, steering: false },
    { name: 'levers without steer: default 0.9, u 0.85', levers: { slow: 0.1 }, input: 850, steering: false },
  ];
  for (const r of rows) {
    it(r.name, () => {
      make(config({ owner: ONE }, r.levers));
      if (r.input > 0) spend('owner', r.input);
      assert.equal(meter.steering('owner'), r.steering);
    });
  }

  it('a rejection steers', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_600, windows: {} });
    assert.equal(meter.steering('owner'), true);
  });

  it('an account not in config: false', () => {
    make(config({ owner: ONE }));
    assert.equal(meter.steering('nobody'), false);
  });
});

describe('R7 canStart: hard cap (default 1.0)', () => {
  const rows: { name: string; levers?: Record<string, number>; windows: AcctSpec['windows']; input: number;
    server?: RateLimit['windows']; ok: boolean; until?: number }[] = [
    { name: 'u 0.999: allowed', windows: ONE.windows, input: 999, ok: true },
    { name: 'u 1.0: capped until the 3600 s window ends', windows: ONE.windows, input: 1000, ok: false, until: 1_700_002_800_000 },
    { name: 'two windows over: the later end', windows: [{ span_s: 3600, weighted_tokens: 1000 }, { span_s: 18000, weighted_tokens: 1000 }],
      input: 1000, ok: false, until: 1_700_010_000_000 },
    { name: 'only the long window over: its end', windows: [{ span_s: 3600, weighted_tokens: 5000 }, { span_s: 18000, weighted_tokens: 1000 }],
      input: 1000, ok: false, until: 1_700_010_000_000 },
    { name: 'server utilization 1.0: its resetsAt', windows: ONE.windows, input: 0,
      server: { seven_day: { utilization: 1.0, resetsAt: 1_700_500_000 } }, ok: false, until: 1_700_500_000_000 },
    { name: 'server and local both over: the later', windows: ONE.windows, input: 1000,
      server: { seven_day: { utilization: 1.0, resetsAt: 1_700_001_000 } }, ok: false, until: 1_700_002_800_000 },
    { name: 'cap 0.6, u 0.6', levers: { cap: 0.6 }, windows: ONE.windows, input: 600, ok: false, until: 1_700_002_800_000 },
    { name: 'cap 0.6, u 0.599, slow 0.9: allowed', levers: { cap: 0.6, slow: 0.9 }, windows: ONE.windows, input: 599, ok: true },
  ];
  for (const r of rows) {
    it(r.name, () => {
      make(config({ owner: { windows: r.windows } }, r.levers));
      if (r.input > 0) spend('owner', r.input);
      if (r.server) meter.rate('owner', { status: 'allowed', windows: r.server });
      const got = meter.canStart('owner');
      assert.equal(got.ok, r.ok);
      if (!got.ok) {
        assert.equal(got.until, r.until);
        assert.match(got.reason, /owner/);
      }
    });
  }

  it('an account not in config: refused (fail closed), the reason names it, no until', () => {
    make(config({ owner: ONE }));
    const got = meter.canStart('nobody');
    assert.equal(got.ok, false);
    if (!got.ok) { assert.match(got.reason, /nobody/); assert.equal(got.until, undefined); }
  });

  it('the cap clears when its window ends', () => {
    make(config({ owner: ONE }));
    spend('owner', 1000);
    clock.advance(2_799_999);
    assert.equal(meter.canStart('owner').ok, false);
    clock.advance(1);
    assert.deepEqual(meter.canStart('owner'), { ok: true });
  });

  it('rejected: refused until resetsAt × 1000, then allowed', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_600, windows: {} });
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) { assert.equal(got.until, 1_700_000_600_000); assert.match(got.reason, /owner/); }
    clock.advance(600_000);
    assert.deepEqual(meter.canStart('owner'), { ok: true });
  });
});

describe('R7 canStart: slow start (default 0.8), one start per pacing.max_ms', () => {
  // pacing.max_ms 30000 throughout. Each step: advance, optionally spend, then canStart.
  const rows: { name: string; levers?: Record<string, number>; steps: { advance: number; spend?: number; ok: boolean; until?: number }[] }[] = [
    { name: 'below slow: every start allowed', steps: [
      { advance: 0, spend: 799, ok: true }, { advance: 0, ok: true }, { advance: 1, ok: true },
    ] },
    { name: 'at slow: the second start waits max_ms from the first', steps: [
      { advance: 0, spend: 800, ok: true },                      // counted at T0
      { advance: 0, ok: false, until: T0 + 30000 },
      { advance: 29999, ok: false, until: T0 + 30000 },
      { advance: 1, ok: true },                                  // counted at T0 + 30000
      { advance: 1, ok: false, until: T0 + 60000 },
    ] },
    { name: 'a start below slow counts once the level rises', steps: [
      { advance: 0, ok: true },                                  // u 0, counted at T0
      { advance: 10, spend: 850, ok: false, until: T0 + 30000 },
    ] },
    { name: 'a refusal counts nothing', steps: [
      { advance: 0, spend: 800, ok: true },
      { advance: 20000, ok: false, until: T0 + 30000 },
      { advance: 10000, ok: true },
    ] },
    { name: 'slow 0.5 from policy', levers: { slow: 0.5 }, steps: [
      { advance: 0, spend: 500, ok: true }, { advance: 0, ok: false, until: T0 + 30000 },
    ] },
  ];
  for (const r of rows) {
    it(r.name, () => {
      make(config({ owner: ONE }, r.levers));
      for (const s of r.steps) {
        clock.advance(s.advance);
        if (s.spend) spend('owner', s.spend);
        const got = meter.canStart('owner');
        assert.equal(got.ok, s.ok);
        if (!got.ok) {
          assert.equal(got.until, s.until);
          assert.match(got.reason, /owner/);
        }
      }
    });
  }
});

describe('R8 per account', () => {
  it('one account\'s usage, rate, rejection, rpm floor and starts leave the other untouched', () => {
    make(config({ owner: { ...ONE, rpm: 60 }, second: { ...ONE, rpm: 60 } }));
    spend('owner', 850);
    meter.rate('owner', { status: 'allowed', windows: { seven_day: { utilization: 0.95, resetsAt: 1_700_003_600 } } });
    assert.equal(meter.canStart('owner').ok, true);
    assert.equal(meter.canStart('owner').ok, false);
    assert.equal(meter.pacingMs('owner'), 27000);           // u 0.95: round(30000 × 0.45 / 0.5); first answer, no floor
    near(meter.level('second'), 0);
    assert.equal(meter.steering('second'), false);
    assert.equal(meter.pacingMs('second'), 0);              // second's first answer: no floor
    assert.deepEqual(meter.canStart('second'), { ok: true });
    assert.deepEqual(meter.canStart('second'), { ok: true });
    meter.rate('second', { status: 'rejected', resetsAt: 1_700_000_600, windows: {} });
    near(meter.level('owner'), 0.95);
  });
});

describe('fail-closed inputs', () => {
  const bad = (x: unknown): number => x as number;

  it('a non-finite top-level resetsAt falls through to the window resetsAt', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', resetsAt: bad(NaN), windows: { a: { resetsAt: 1_700_001_000 } } });
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) assert.equal(got.until, 1_700_001_000_000);
  });

  it('a rejection with no usable clear time is capped for good, with no until', () => {
    make({ ...config({ owner: ONE }), accounts: new Map([['owner', { name: 'owner', anthropic: { rate: {}, budget: { windows: [] }, pacing: { base_ms: 0, max_ms: 1 } } }]]) } as unknown as FleetConfig);
    meter.rate('owner', { status: 'rejected', resetsAt: bad('x'), windows: {} });
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) { assert.equal('until' in got, false); assert.match(got.reason, /owner/); }
    clock.advance(1e12);
    assert.equal(meter.level('owner'), Infinity);
  });

  it('a non-finite utilization is ignored', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'allowed', windows: { a: { utilization: bad(NaN) }, b: { utilization: bad('0.9') }, c: { utilization: bad(Infinity) } } });
    assert.equal(meter.level('owner'), 0);
  });

  it('window entries that are not objects are skipped and the rejection still caps', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_600, windows: { a: null, b: 5, c: 'x' } as unknown as RateLimit['windows'] });
    assert.equal(meter.level('owner'), Infinity);
    meter.rate('owner', { status: 'allowed', windows: null as unknown as RateLimit['windows'] });
    assert.equal(meter.level('owner'), Infinity);
  });

  it('weighted_tokens <= 0 never starts', () => {
    for (const wt of [0, -5, NaN]) {
      make(config({ owner: { windows: [{ span_s: 3600, weighted_tokens: wt }] } }));
      assert.equal(meter.level('owner'), Infinity);
      assert.equal(meter.canStart('owner').ok, false);
    }
  });

  it('a rejection\'s clear time only grows while in force', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_600, windows: {} });
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_100, windows: {} });
    const got = meter.canStart('owner');
    if (!got.ok) assert.equal(got.until, 1_700_000_600_000);
    meter.rate('owner', { status: 'rejected', resetsAt: 1_700_000_900, windows: {} });
    const got2 = meter.canStart('owner');
    if (!got2.ok) assert.equal(got2.until, 1_700_000_900_000);
  });

  it('record clamps NaN and negative counts; a negative never reduces a total', () => {
    make(config({ owner: ONE }));
    spend('owner', 100);
    meter.record('owner', usage({ model: 'claude-opus-5-5', input: -50, output: bad(NaN), cacheRead: bad(-Infinity), cacheWrite5m: bad(Infinity) }));
    const row = store.usage.get('owner', 'claude-opus-5-5', 3600, 1_699_999_200);
    assert.equal(row?.input, 100);
    assert.equal(row?.output, 0);
    assert.equal(row?.cache_write, 0);
    near(meter.level('owner'), 0.1);
  });

  it('more than 32 window names caps the account until the end of the longest local window', () => {
    make(config({ owner: ONE }));
    for (let i = 0; i < 32; i++) meter.rate('owner', { status: 'allowed', windows: { [`w${i}`]: { utilization: 0.1, resetsAt: 1_700_500_000 } } });
    assert.equal(meter.level('owner') < 1, true);
    meter.rate('owner', { status: 'allowed', windows: { w0: { utilization: 0.2, resetsAt: 1_700_500_000 } } });   // existing name: fine
    assert.equal(meter.level('owner') < 1, true);
    meter.rate('owner', { status: 'allowed', windows: { extra: { utilization: 0.1 } } });
    assert.equal(meter.level('owner'), Infinity);
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) assert.equal(got.until, 1_700_002_800_000);
  });

  it('a window name over 128 characters caps the account the same way', () => {
    make(config({ owner: ONE }));
    meter.rate('owner', { status: 'allowed', windows: { ['x'.repeat(129)]: { utilization: 0.1 } } });
    const got = meter.canStart('owner');
    assert.equal(got.ok, false);
    if (!got.ok) assert.equal(got.until, 1_700_002_800_000);
  });

  it('rpm <= 0 is unset; rate() for an unconfigured account is a no-op', () => {
    make(config({ owner: { ...ONE, rpm: 0, pacing: { base_ms: 10, max_ms: 100 } } }));
    assert.deepEqual([meter.pacingMs('owner'), meter.pacingMs('owner')], [10, 10]);
    meter.rate('nobody', { status: 'rejected', windows: {} });
    assert.equal(meter.level('nobody'), 0);
  });
});

describe('R9 cost and usd_per_day (G461, G466(4))', () => {
  // T0 = 1_700_000_000_000 ms: its UTC day starts at 1_699_920_000_000 and the next at 1_700_006_400_000.
  const NEXT_DAY = 1_700_006_400_000;
  const BIG = { windows: [{ span_s: 3600, weighted_tokens: 1e12 }] };

  it('the day total per account; canStart refuses at usd_per_day, naming the account, until the next UTC midnight', () => {
    make(config({ owner: { ...BIG, usd_per_day: 1 }, second: { ...BIG, usd_per_day: 1 } }));
    meter.cost('owner', 0.4);
    meter.cost('owner', 0.5);
    assert.deepStrictEqual(meter.canStart('owner'), { ok: true }, '0.9 < 1');
    meter.cost('owner', 0.1);
    const r = meter.canStart('owner');
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.reason.includes('owner'));
    assert.ok(!r.ok && r.until === NEXT_DAY, `until ${!r.ok ? r.until : ''}`);
    assert.deepStrictEqual(meter.canStart('second'), { ok: true }, 'per account');
  });

  it('a new UTC day starts the total again', () => {
    make(config({ owner: { ...BIG, usd_per_day: 1 } }));
    meter.cost('owner', 2);
    assert.equal(meter.canStart('owner').ok, false);
    clock.advance(NEXT_DAY - T0 - 1);
    assert.equal(meter.canStart('owner').ok, false, 'still the same day');
    clock.advance(1);
    assert.deepStrictEqual(meter.canStart('owner'), { ok: true });
    meter.cost('owner', 0.5);
    assert.deepStrictEqual(meter.canStart('owner'), { ok: true }, 'the new day counts from 0');
  });

  it('usd_per_day unset: nothing is refused for cost', () => {
    make(config({ owner: BIG }));
    meter.cost('owner', 1e9);
    assert.deepStrictEqual(meter.canStart('owner'), { ok: true });
  });

  it('the total survives a new meter over the same store (a restart)', () => {
    make(config({ owner: { ...BIG, usd_per_day: 1 } }));
    meter.cost('owner', 1);
    make(cfg);
    assert.equal(meter.canStart('owner').ok, false);
  });

  it('R10: each rate frame of a configured account is kept in anthropic_rate; 30-day-old rows are pruned', () => {
    make(config({ owner: BIG }));
    meter.rate('owner', { status: 'allowed', windows: { five_hour: { utilization: 0.5, resetsAt: 1_700_010_000 } } });
    clock.advance(31 * 86_400_000);
    meter.rate('owner', { status: 'rejected', resetsAt: 1_702_700_000, windows: {} });
    meter.rate('nobody', { status: 'rejected', windows: {} });
    const rows = store.db.prepare('SELECT account, at, status, resets_at, windows FROM anthropic_rate ORDER BY id').all();
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { account: 'owner', at: clock.now(), status: 'rejected', resets_at: 1_702_700_000, windows: '{}' },
    ]);
  });

  it('a cost that is not a finite number >= 0 is ignored; an unknown account is a no-op', () => {
    make(config({ owner: { ...BIG, usd_per_day: 1 } }));
    for (const bad of [Number.NaN, Infinity, -5]) meter.cost('owner', bad);
    assert.deepStrictEqual(meter.canStart('owner'), { ok: true });
    assert.doesNotThrow(() => meter.cost('nobody', 1));
  });
});
