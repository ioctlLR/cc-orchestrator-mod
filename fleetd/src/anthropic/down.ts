// Sub-item 4k: an Anthropic account's down state (G439) and the token-expiry check (G440). The contract, rule by
// rule, is the header of test/anthropic/down.test.ts.
//
// AnthropicDowns holds, per account and in memory only, why its Anthropic launches are refused: `api` (the API could
// not be reached; backoff 1, 2, 4, 8, 16, then 30 min, the next launch after it being the probe), `rate` (a rejected
// rate limit until its time, which may be Infinity: G460's "never open", held as a number here and never
// serialised), `auth` and `config` (cleared when the token file's mtime changes, or by a restart). ClaudeBackend's and
// haiku()'s `down` dep is `report`; the scheduler's `anthropicDown` dep is `reason`; tokenStatus's `down` is `reason`.
// A restart forgets every state (a new AnthropicDowns).

import type { FleetConfig } from '../config/types.ts';
import { engineerOf } from '../config/engineer.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import type { IssueSpec } from '../templates/ports.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import type { AnthropicDown } from './backend.ts';
import { tokenStatus } from './token.ts';

/** G439's api backoff: the first down waits this long, doubling to API_BACKOFF_MAX_MS. */
export const API_BACKOFF_BASE_MS = 60_000;
export const API_BACKOFF_MAX_MS = 30 * 60_000;
/** G440: the token-expiry check runs at start and then this often. */
export const TOKEN_EXPIRY_CHECK_MS = 24 * 60 * 60 * 1000;

/** The wait after the n-th consecutive api down (n ≥ 1): 1, 2, 4, 8, 16, 30, 30 … min. */
export function apiBackoffMs(n: number): number {
  const k = Math.max(1, Math.floor(Number.isFinite(n) ? n : 1));
  if (k > 6) return API_BACKOFF_MAX_MS;
  return Math.min(API_BACKOFF_BASE_MS * 2 ** (k - 1), API_BACKOFF_MAX_MS);
}

export interface DownState {
  kind: AnthropicDown['kind'];
  /** The text the scheduler, the band and `fleet token` show; names the account; never "Infinity" or "null". */
  reason: string;
  since: number;
  /** api: when the probe may go; rate: when it clears (Infinity: until a restart or a later rate event). */
  until?: number;
}

export interface AnthropicDownsDeps {
  clock: Clock;
  config: () => FleetConfig;
  /** The engineer's issues: `anthropic-line:<account>` (config, G432), `token-auth:<account>` (auth, G436). */
  issues: { raiseIssue(i: IssueSpec): void };
  /** The account's token file mtime (tokenStatus's setAt), undefined with no usable file. */
  tokenSetAt: (account: AccountName) => number | undefined;
}

interface Held extends DownState {
  /** auth and config: the token file's mtime at the report (cleared once it differs). */
  setAt?: number | undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export class AnthropicDowns {
  readonly #d: AnthropicDownsDeps;
  readonly #held = new Map<AccountName, Held>();
  /** Consecutive api downs per account (reset by up()). */
  readonly #apiDowns = new Map<AccountName, number>();

  constructor(d: AnthropicDownsDeps) {
    this.#d = d;
  }

  /** ClaudeBackend's and haiku()'s `down`. */
  report(account: AccountName, why: AnthropicDown): void {
    const now = this.#d.clock.now();
    const name = `Anthropic account ${account}`;
    switch (why.kind) {
      case 'api': {
        // G498: one step per probe round; a report while the round's wait runs does not step.
        const h = this.#held.get(account);
        if (h?.kind === 'api' && h.until !== undefined && now < h.until) return;
        const n = (this.#apiDowns.get(account) ?? 0) + 1;
        this.#apiDowns.set(account, n);
        const until = now + apiBackoffMs(n);
        this.#held.set(account, { kind: 'api', since: now, until, reason: `${name} is down: ${why.reason} (the next probe at ${iso(until)})` });
        return;
      }
      case 'rate': {
        const until = typeof why.until === 'number' && !Number.isNaN(why.until) ? why.until : Infinity;
        const when = Number.isFinite(until) ? iso(until) : 'a restart or a later rate event';
        this.#held.set(account, { kind: 'rate', since: now, until, reason: `${name} is rate limited until ${when}` });
        return;
      }
      case 'auth':
      case 'config': {
        // One issue per down state: a repeat report while already down the same way raises none.
        const already = this.state(account)?.kind === why.kind;
        this.#held.set(account, { kind: why.kind, since: now, setAt: this.#d.tokenSetAt(account), reason: `${name} is down: ${why.reason}` });
        if (!already) this.#raise(account, why.kind, why.reason);
        return;
      }
    }
  }

  /** The API answered for the account (a usage fact or a result): an api down clears and its backoff resets. */
  up(account: AccountName): void {
    this.#apiDowns.delete(account);
    if (this.#held.get(account)?.kind === 'api') this.#held.delete(account);
  }

  /** The account's down state now, or undefined when its launches may go (an api probe that is due counts as up). */
  state(account: AccountName): DownState | undefined {
    const h = this.#held.get(account);
    if (h === undefined) return undefined;
    if (h.kind === 'api' || h.kind === 'rate') {
      if (h.until !== undefined && this.#d.clock.now() >= h.until) {
        this.#held.delete(account);   // api: the probe is due (the count stays until up()); rate: cleared
        return undefined;
      }
    } else if (this.#d.tokenSetAt(account) !== h.setAt) {
      this.#held.delete(account);     // `fleet token set` wrote the file again
      return undefined;
    }
    return { kind: h.kind, reason: h.reason, since: h.since, ...(h.until !== undefined ? { until: h.until } : {}) };
  }

  /** state(account)?.reason. */
  reason(account: AccountName): string | undefined {
    return this.state(account)?.reason;
  }

  #raise(account: AccountName, kind: 'auth' | 'config', reason: string): void {
    let engineer: AccountName | undefined;
    try {
      engineer = engineerOf(this.#d.config());
    } catch {
      engineer = undefined;
    }
    if (engineer === undefined) {
      log('warn', 'anthropic: no engineer account to tell of a down account', { account, kind });
      return;
    }
    const issue: IssueSpec = kind === 'auth'
      ? {
        account: engineer, kind: 'token-auth', standalone_key: `token-auth:${account}`,
        title: `the Anthropic token for account ${account} needs renewing`,
        text: `${reason}. Anthropic launches for ${account} wait until the token file changes: run \`fleet token set ${account}\`.`,
      }
      : {
        account: engineer, kind: 'anthropic-line', standalone_key: `anthropic-line:${account}`,
        title: `the Anthropic line for account ${account} failed its launch checks`,
        text: `${reason}. Anthropic launches for ${account} wait until the token file changes or fleetd restarts (G432).`,
      };
    try {
      this.#d.issues.raiseIssue(issue);
    } catch (e) {
      log('error', 'anthropic: raising a down account\'s issue failed', { account, kind, err: e instanceof Error ? e.message : String(e) });
    }
  }
}

export interface TokenExpiryDeps {
  paths: Pick<Paths, 'configDir'>;
  config: () => FleetConfig;
  clock: Clock;
  issues: { raiseIssue(i: IssueSpec): void };
  /** fleetd's uid (tokenStatus's owner check); default process.getuid(). */
  uid?: number;
}

/** G440: for each account whose token is expiring, the engineer's issue `token-expiry:<account>` (one issue per
 *  account, re-raised daily while expiring: each check adds an event to it). */
export function checkTokenExpiry(d: TokenExpiryDeps): void {
  const cfg = d.config();
  const engineer = engineerOf(cfg);
  const now = d.clock.now();
  for (const account of cfg.accounts.keys()) {
    let st;
    try {
      st = tokenStatus(d.paths, account, cfg.policy, now, d.uid !== undefined ? { uid: d.uid } : {});
    } catch (e) {
      log('warn', 'anthropic: the token-expiry check failed for an account', { account, err: e instanceof Error ? e.message : String(e) });
      continue;
    }
    if (!st.present || !st.expiring || st.expiresAt === undefined) continue;
    if (engineer === undefined) {
      log('warn', 'anthropic: a token is expiring and no engineer account is configured', { account });
      continue;
    }
    const past = now >= st.expiresAt;
    d.issues.raiseIssue({
      account: engineer, kind: 'token-expiry', standalone_key: `token-expiry:${account}`,
      title: `the Anthropic token for account ${account} ${past ? 'has likely expired' : 'expires soon'}`,
      text: `The token file for account ${account} was written ${iso(st.setAt ?? now)}; a setup-token lasts a year, so it `
        + `${past ? 'likely expired' : 'expires about'} ${iso(st.expiresAt)}. Make a new one with \`claude setup-token\` and `
        + `run \`fleet token set ${account}\`.`,
    });
  }
}

/** checkTokenExpiry now, then every TOKEN_EXPIRY_CHECK_MS on the clock, until stop(). */
export function startTokenExpiryChecks(d: TokenExpiryDeps): { stop(): void } {
  const run = (): void => {
    try {
      checkTokenExpiry(d);
    } catch (e) {
      log('error', 'anthropic: the token-expiry check failed', { err: e instanceof Error ? e.message : String(e) });
    }
  };
  run();
  let timer: ReturnType<Clock['setInterval']> | undefined = d.clock.setInterval(run, TOKEN_EXPIRY_CHECK_MS);
  return {
    stop(): void {
      if (timer !== undefined) d.clock.clearInterval(timer);
      timer = undefined;
    },
  };
}
