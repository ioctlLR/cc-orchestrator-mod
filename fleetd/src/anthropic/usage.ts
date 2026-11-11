// 4g: usage windows, the model-id-to-weight-key mapping, server utilization, the pacing delay,
// and the slow-start, steering and hard-cap levers (STEP-2-PLAN.md §2.8 4g, §3 Item 4 4g,
// G437, G438; DESIGN §5 Anthropic levers 1-4, §12 accounts `anthropic`, endpoints `token_weight`).
// Pure code over the Store, the config snapshot and the clock. Every rule is pinned in the
// header of test/anthropic/usage.test.ts; read that first.

import type { Store } from '../store/store.ts';
import type { AnthropicLevers, FleetConfig, PolicyConfig } from '../config/types.ts';
import type { Clock } from '../util/clock.ts';
import type { AccountName } from '../domain.ts';
import type { Usage, RateLimit } from './frames.ts';   // 4b's frame types (§2.8 4b)

/** The lever thresholds (G438): PolicyConfig's `anthropic_levers` (config/types.ts, defaults in config/schemas.ts). */
export type { AnthropicLevers };
export const DEFAULT_LEVERS: AnthropicLevers = { slow: 0.8, steer: 0.9, cap: 1.0 };
export type PolicyWithLevers = PolicyConfig;

/** Below this level the pacing delay is `pacing.base_ms` (G438). */
export const PACING_KNEE = 0.5;

/**
 * G437: the weight key is the model id's second `-` field when the id starts with `claude-`
 * (`claude-haiku-5-5` → `haiku`), else the whole id; weight = weights[key].token_weight, or 1
 * when the key is not configured. weighted = (input + cacheWrite5m + cacheWrite1h + output
 * + 0.1 × cacheRead) × weight.
 */
export function weightedOf(u: Usage, weights: Record<string, { token_weight: number }>): { key: string; weighted: number } {
  const key = u.model.startsWith('claude-') ? (u.model.split('-')[1] ?? u.model) : u.model;
  const weight = Object.hasOwn(weights, key) ? weights[key]!.token_weight : 1;
  const weighted = (u.input + u.cacheWrite5m + u.cacheWrite1h + u.output + 0.1 * u.cacheRead) * weight;
  return { key, weighted };
}

interface ServerWindow { utilization?: number; resetsAt?: number }
type Anthropic = NonNullable<ReturnType<FleetConfig['accounts']['get']>>['anthropic'];

/** Bounds on the server windows kept per account (a new name past them caps the account). */
const MAX_WINDOW_NAMES = 32;
const MAX_NAME_LEN = 128;

/** One UTC day in ms (G461's day total). */
const DAY_MS = 86_400_000;

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const count = (x: unknown): number => (fin(x) && x > 0 ? x : 0);

export class AnthropicMeter {
  readonly #store: Store;
  readonly #config: () => FleetConfig;
  readonly #clock: Clock;
  readonly #server = new Map<AccountName, Map<string, ServerWindow>>();
  readonly #rejected = new Map<AccountName, number>();   // clear time C, ms
  readonly #last = new Map<AccountName, number>();       // rpm floor: time of the last scheduled answer
  readonly #starts = new Map<AccountName, number>();     // time of the last counted start
  readonly #onUsage: ((account: AccountName) => void) | undefined;

  /** `onUsage` (4k, G468): told of each usage fact recorded, so the API answering clears an api down state. */
  constructor(d: { store: Store; config: () => FleetConfig; clock: Clock; onUsage?: (account: AccountName) => void }) {
    this.#store = d.store;
    this.#config = d.config;
    this.#clock = d.clock;
    this.#onUsage = d.onUsage;
  }

  #acct(account: AccountName): Anthropic | undefined {
    return this.#config().accounts.get(account)?.anthropic as Anthropic | undefined;
  }

  #levers(): AnthropicLevers {
    const l = (this.#config().policy as PolicyWithLevers | undefined)?.anthropic_levers as Partial<AnthropicLevers> | undefined;
    return { slow: l?.slow ?? DEFAULT_LEVERS.slow, steer: l?.steer ?? DEFAULT_LEVERS.steer, cap: l?.cap ?? DEFAULT_LEVERS.cap };
  }

  #start(span: number, nowMs: number): number {
    const nowS = Math.floor(nowMs / 1000);
    return Math.floor(nowS / span) * span;
  }

  /** The end of the longest local window, or undefined when there is none. */
  #longestEnd(a: Anthropic, nowMs: number): number | undefined {
    let span = 0;
    for (const w of a.budget.windows) if (fin(w.span_s) && w.span_s > span) span = w.span_s;
    return span > 0 ? (this.#start(span, nowMs) + span) * 1000 : undefined;
  }

  /** Local ratio of a window; Infinity for a budget that cannot be read (never start). */
  #ratio(account: AccountName, w: { span_s: number; weighted_tokens: number }, nowMs: number): number {
    if (!fin(w.weighted_tokens) || w.weighted_tokens <= 0) return Infinity;
    const r = this.#store.usage.weighted(account, w.span_s, this.#start(w.span_s, nowMs)) / w.weighted_tokens;
    return Number.isNaN(r) ? Infinity : r;
  }

  #cap(account: AccountName, c: number): void {
    const old = this.#rejected.get(account);
    this.#rejected.set(account, old !== undefined && this.#clock.now() < old ? Math.max(old, c) : c);
  }

  /** Live server windows of the account (expired ones dropped). */
  #live(account: AccountName, nowMs: number): [string, ServerWindow][] {
    const m = this.#server.get(account);
    if (!m) return [];
    for (const [k, w] of m) if (w.resetsAt !== undefined && w.resetsAt * 1000 <= nowMs) m.delete(k);
    return [...m];
  }

  #rejection(account: AccountName, nowMs: number): number | undefined {
    const c = this.#rejected.get(account);
    if (c === undefined) return undefined;
    if (nowMs < c) return c;
    this.#rejected.delete(account);
    return undefined;
  }

  /** Upserts one usage row per configured window of the account (window_start in seconds). */
  record(account: AccountName, u: Usage): void {
    try {
      this.#onUsage?.(account);   // the API answered for the account (G468)
    } catch { /* the listener's own fault; the usage is still recorded */ }
    const a = this.#acct(account);
    if (!a) return;
    const now = this.#clock.now();
    const c: Usage = { ...u, input: count(u.input), output: count(u.output), cacheRead: count(u.cacheRead),
      cacheWrite5m: count(u.cacheWrite5m), cacheWrite1h: count(u.cacheWrite1h) };
    const weighted = count(weightedOf(c, this.#config().endpoints.anthropic.models).weighted);
    for (const w of a.budget.windows) {
      this.#store.usage.add({
        account, model: u.model, span_s: w.span_s, window_start: this.#start(w.span_s, now),
        input: c.input, output: c.output, cache_read: c.cacheRead, cache_write: c.cacheWrite5m + c.cacheWrite1h, weighted,
      });
    }
  }

  /** Merges the server's utilization per window name; a top-level `rejected` caps the account (R4's clear time). */
  rate(account: AccountName, r: RateLimit): void {
    const a = this.#acct(account);
    if (!a) return;
    const now = this.#clock.now();
    const wins: [string, { utilization?: unknown; resetsAt?: unknown }][] = [];
    if (r.windows !== null && typeof r.windows === 'object') {
      for (const [name, w] of Object.entries(r.windows)) {
        if (w !== null && typeof w === 'object') wins.push([name, w]);
      }
    }
    // The rejection first, independent of the window merge.
    // Kept as sent (SCHEMA_V12), so a cap can be diagnosed after the event; a store fault never blocks the meter.
    try {
      this.#store.usage.addRate({ account, status: typeof r.status === 'string' ? r.status : null,
        resets_at: fin(r.resetsAt) ? r.resetsAt : null, windows: Object.fromEntries(wins) });
    } catch { /* diagnosis only */ }
    if (r.status === 'rejected') {
      let c: number | undefined;
      if (fin(r.resetsAt)) c = r.resetsAt * 1000;
      else {
        for (const [, w] of wins) if (fin(w.resetsAt) && (c === undefined || w.resetsAt * 1000 > c)) c = w.resetsAt * 1000;
      }
      this.#cap(account, c ?? this.#longestEnd(a, now) ?? Infinity);
    }
    let m = this.#server.get(account);
    if (!m) { m = new Map(); this.#server.set(account, m); }
    for (const [name, w] of wins) {
      if (name.length > MAX_NAME_LEN || (!m.has(name) && m.size >= MAX_WINDOW_NAMES)) {
        this.#cap(account, this.#longestEnd(a, now) ?? Infinity);
        continue;
      }
      m.set(name, { utilization: fin(w.utilization) ? w.utilization : undefined, resetsAt: fin(w.resetsAt) ? w.resetsAt : undefined });
    }
  }

  /** u = max(local weighted / weighted_tokens per current window, server utilizations); Infinity while rejected. */
  level(account: AccountName): number {
    const a = this.#acct(account);
    if (!a) return 0;
    const now = this.#clock.now();
    if (this.#rejection(account, now) !== undefined) return Infinity;
    let u = 0;
    for (const w of a.budget.windows) {
      u = Math.max(u, this.#ratio(account, w, now));
    }
    for (const [, w] of this.#live(account, now)) if (w.utilization !== undefined) u = Math.max(u, w.utilization);
    return Number.isNaN(u) ? Infinity : u;
  }

  /** The delay before this hook answer or turn (G438), with the rpm floor; called once per answer. */
  pacingMs(account: AccountName): number {
    const a = this.#acct(account);
    if (!a) return 0;
    const now = this.#clock.now();
    const u = this.level(account);
    const { base_ms: base, max_ms: max } = a.pacing;
    let scaled: number;
    if (u < PACING_KNEE) scaled = base;
    else if (u < 1) scaled = Math.round(base + (max - base) * (u - 0.5) / 0.5);
    else scaled = max;
    const rpm = a.rate.rpm;
    if (!fin(rpm) || rpm <= 0) return scaled;
    const gap = 60000 / rpm;
    const last = this.#last.get(account);
    const result = Math.max(scaled, last === undefined ? 0 : last + gap - now);
    this.#last.set(account, now + result);
    return result;
  }

  /** G461, G466(4): one turn's cost in USD, added to the account's current UTC day total; canStart refuses while
   *  the total is ≥ the account's usd_per_day. A cost that is not a finite number ≥ 0 is ignored. */
  cost(account: AccountName, usd: number): void {
    if (!fin(usd) || usd < 0) return;
    if (!this.#acct(account)) return;
    this.#store.usage.addSpend(account, Math.floor(this.#clock.now() / DAY_MS), usd);
  }

  /** The account's cost total for the current UTC day, from the store (SCHEMA_V12), so a restart keeps it. */
  #spentToday(account: AccountName, nowMs: number): number {
    return this.#store.usage.spend(account, Math.floor(nowMs / DAY_MS));
  }

  /** u ≥ levers.steer: the TemplateEngine's `steering` dep. */
  steering(account: AccountName): boolean {
    if (!this.#acct(account)) return false;
    return this.level(account) >= this.#levers().steer;
  }

  /**
   * Unknown account (fail closed), rejection, hard cap, then slow start. An `ok` answer counts as
   * a start, so a caller calls it once per launch and only when it will launch on `ok`.
   */
  canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number } {
    const a = this.#acct(account);
    if (!a) return { ok: false, reason: `account ${account} is not configured` };
    const now = this.#clock.now();
    const c = this.#rejection(account, now);
    if (c !== undefined) {
      const r = `account ${account} is rate-limited by the server${Number.isFinite(c) ? ` until ${new Date(c).toISOString()}` : ''}`;
      return Number.isFinite(c) ? { ok: false, reason: r, until: c } : { ok: false, reason: r };
    }
    const perDay = a.budget.usd_per_day;
    if (fin(perDay) && this.#spentToday(account, now) >= perDay) {
      return { ok: false, reason: `account ${account} has spent its usd_per_day for today`,
        until: (Math.floor(now / DAY_MS) + 1) * DAY_MS };
    }
    const lv = this.#levers();
    const level = this.level(account);
    if (level >= lv.cap) {
      let until: number | undefined;
      let open = false;   // a cap with no usable clear time
      const note = (t: number | undefined): void => {
        if (t === undefined || !Number.isFinite(t)) open = true;
        else until = Math.max(until ?? 0, t);
      };
      for (const w of a.budget.windows) {
        if (this.#ratio(account, w, now) >= lv.cap) {
          note(fin(w.span_s) && w.span_s > 0 ? (this.#start(w.span_s, now) + w.span_s) * 1000 : undefined);
        }
      }
      for (const [, w] of this.#live(account, now)) {
        if (w.utilization !== undefined && w.utilization >= lv.cap) {
          note(w.resetsAt !== undefined ? w.resetsAt * 1000 : this.#longestEnd(a, now));
        }
      }
      // The clear time in the text too, so fleet_status says how long a ready task waits (2026-11-11).
      const reason = `account ${account} is at its usage cap${until === undefined || open ? '' : ` until ${new Date(until).toISOString()}`}`;
      return open || until === undefined ? { ok: false, reason } : { ok: false, reason, until };
    }
    const s = this.#starts.get(account);
    if (level >= lv.slow && s !== undefined && now < s + a.pacing.max_ms) {
      return { ok: false, reason: `account ${account} is in slow start`, until: s + a.pacing.max_ms };
    }
    this.#starts.set(account, now);
    return { ok: true };
  }
}
