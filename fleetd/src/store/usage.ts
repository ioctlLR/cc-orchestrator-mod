// UsageRepo: the `usage` table (STEP-1-PLAN.md §2.3, §3 3b last bullet; DESIGN §5 usage
// windows). The rules it implements are pinned in the header of test/store/usage.test.ts.
// The caller computes window_start; the store does not bucket.

import type { Store } from './store.ts';
import type { AccountName } from '../domain.ts';
import { row } from './json.ts';

export interface UsageRow {
  account: AccountName; model: string; span_s: number; window_start: number;
  input: number; output: number; cache_read: number; cache_write: number; weighted: number;
}

/** The key plus counts to add; a missing count adds 0. */
export interface NewUsage {
  account: AccountName; model: string; span_s: number; window_start: number;
  input?: number; output?: number; cache_read?: number; cache_write?: number; weighted?: number;
}

export class UsageRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Upsert: counts accumulate onto the row of the key. */
  add(u: NewUsage): void {
    this.store.db.prepare(
      `INSERT INTO usage (account, model, span_s, window_start, input, output, cache_read, cache_write, weighted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account, model, span_s, window_start) DO UPDATE SET
         input = input + excluded.input,
         output = output + excluded.output,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         weighted = weighted + excluded.weighted`,
    ).run(
      u.account, u.model, u.span_s, u.window_start,
      u.input ?? 0, u.output ?? 0, u.cache_read ?? 0, u.cache_write ?? 0, u.weighted ?? 0,
    );
  }

  get(account: AccountName, model: string, span_s: number, window_start: number): UsageRow | undefined {
    const r = row(
      this.store.db,
      'SELECT * FROM usage WHERE account = ? AND model = ? AND span_s = ? AND window_start = ?',
      account, model, span_s, window_start,
    );
    if (!r) return undefined;
    return {
      account: r.account as AccountName,
      model: r.model as string,
      span_s: r.span_s as number,
      window_start: r.window_start as number,
      input: r.input as number,
      output: r.output as number,
      cache_read: r.cache_read as number,
      cache_write: r.cache_write as number,
      weighted: r.weighted as number,
    };
  }

  /** weighted summed over models for the account's window; 0 if none. */
  weighted(account: AccountName, span_s: number, window_start: number): number {
    const r = row(
      this.store.db,
      'SELECT COALESCE(SUM(weighted), 0) AS w FROM usage WHERE account = ? AND span_s = ? AND window_start = ?',
      account, span_s, window_start,
    );
    return Number(r?.w ?? 0);
  }

  /** One rate-limit frame as the server sent it (SCHEMA_V12); rows older than RATE_KEEP_MS are pruned here. */
  addRate(r: { account: AccountName; status: string | null; resets_at: number | null; windows: unknown }): void {
    const at = this.store.clock.now();
    this.store.db.prepare('DELETE FROM anthropic_rate WHERE at < ?').run(at - RATE_KEEP_MS);
    this.store.db.prepare('INSERT INTO anthropic_rate (account, at, status, resets_at, windows) VALUES (?, ?, ?, ?, ?)')
      .run(r.account, at, r.status, r.resets_at, JSON.stringify(r.windows ?? {}));
  }

  /** Adds `usd` to the account's total for UTC day `day` (days since the epoch). */
  addSpend(account: AccountName, day: number, usd: number): void {
    this.store.db.prepare(
      'INSERT INTO anthropic_spend (account, day, usd) VALUES (?, ?, ?) ON CONFLICT(account, day) DO UPDATE SET usd = usd + excluded.usd',
    ).run(account, day, usd);
  }

  /** The account's total for UTC day `day`; 0 if none. */
  spend(account: AccountName, day: number): number {
    return Number(row(this.store.db, 'SELECT usd FROM anthropic_spend WHERE account = ? AND day = ?', account, day)?.usd ?? 0);
  }
}

/** How long anthropic_rate rows are kept: long enough to look back over a weekly window. */
const RATE_KEEP_MS = 30 * 86_400_000;
