// Sub-item 4k: an Anthropic account's down state (G439) and the token-expiry check (G440). STUB: the types are the
// seam; nothing is implemented. The contract, rule by rule, is the header of test/anthropic/down.test.ts.
//
// AnthropicDowns holds, per account and in memory only, why its Anthropic launches are refused: `api` (the API could
// not be reached; backoff 1, 2, 4, 8, 16, then 30 min, the next launch after it being the probe), `rate` (a rejected
// rate limit until its time, which may be Infinity: G460's "never open", held as a number here and never
// serialised), `auth` and `config` (cleared when the token file's mtime changes, or by a restart). ClaudeBackend's and
// haiku()'s `down` dep is `report`; the scheduler's `anthropicDown` dep is `reason`; tokenStatus's `down` is `reason`.
// A restart forgets every state (a new AnthropicDowns).

import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import type { IssueSpec } from '../templates/ports.ts';
import type { Clock } from '../util/clock.ts';
import type { AnthropicDown } from './backend.ts';

/** G439's api backoff: the first down waits this long, doubling to API_BACKOFF_MAX_MS. */
export const API_BACKOFF_BASE_MS = 60_000;
export const API_BACKOFF_MAX_MS = 30 * 60_000;
/** G440: the token-expiry check runs at start and then this often. */
export const TOKEN_EXPIRY_CHECK_MS = 24 * 60 * 60 * 1000;

/** The wait after the n-th consecutive api down (n ≥ 1): 1, 2, 4, 8, 16, 30, 30 … min. */
export function apiBackoffMs(_n: number): number {
  throw new Error('apiBackoffMs: not implemented (4k stub)');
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

export class AnthropicDowns {
  constructor(_d: AnthropicDownsDeps) {}

  /** ClaudeBackend's and haiku()'s `down`. */
  report(_account: AccountName, _why: AnthropicDown): void {
    throw new Error('AnthropicDowns.report: not implemented (4k stub)');
  }

  /** The API answered for the account (a usage fact or a result): an api down clears and its backoff resets. */
  up(_account: AccountName): void {
    throw new Error('AnthropicDowns.up: not implemented (4k stub)');
  }

  /** The account's down state now, or undefined when its launches may go (an api probe that is due counts as up). */
  state(_account: AccountName): DownState | undefined {
    throw new Error('AnthropicDowns.state: not implemented (4k stub)');
  }

  /** state(account)?.reason. */
  reason(_account: AccountName): string | undefined {
    throw new Error('AnthropicDowns.reason: not implemented (4k stub)');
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

/** G440: for each account whose token is expiring, the engineer's issue `token-expiry:<account>` (once per account). */
export function checkTokenExpiry(_d: TokenExpiryDeps): void {
  throw new Error('checkTokenExpiry: not implemented (4k stub)');
}

/** checkTokenExpiry now, then every TOKEN_EXPIRY_CHECK_MS on the clock, until stop(). */
export function startTokenExpiryChecks(_d: TokenExpiryDeps): { stop(): void } {
  throw new Error('startTokenExpiryChecks: not implemented (4k stub)');
}
