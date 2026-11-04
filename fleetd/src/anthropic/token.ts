// token (STEP-2-PLAN §2.8 4f, §3 Item 4 4f; G440; DESIGN §8, §12): an account's Anthropic token file,
// <config>/accounts/<account>.token, read at each launch, and its status. STUB: the rules are pinned in
// test/anthropic/token.test.ts's header; the implementation replaces the bodies below.

import type { AccountName } from '../domain.ts';
import type { PolicyConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';

/** setup-token's one-year life: expiresAt = the file's mtime + this (G440). */
export const TOKEN_LIFE_MS = 365 * 24 * 60 * 60 * 1000;

export interface TokenStatus {
  account: AccountName;
  /** The file passes the file checks (link, type, owner, mode); its content is checked at launch. */
  present: boolean;
  setAt?: number;
  expiresAt?: number;
  expiring: boolean;
  down?: string;
  /** The file check (link, type, owner, mode) a file that exists fails; present is then false. Content is
   * not checked here (readToken does, at launch). Proposed in 4f's tests. */
  refused?: TokenRefusal;
}

export type TokenRefusal = 'symlink' | 'not-regular' | 'owner' | 'mode' | 'empty' | 'malformed';

/** A token file larger than this is refused 'malformed' (a real token is about 100 bytes). */
export const TOKEN_FILE_MAX_BYTES = 4096;

/** A token file fleetd will not use: the owner issue `token-file:<account>`, and no launch. Never holds the token. */
export class TokenFileError extends Error {
  readonly account: AccountName;
  readonly reason: TokenRefusal;
  readonly issue: string;

  constructor(account: AccountName, reason: TokenRefusal, message: string) {
    super(message);
    this.name = 'TokenFileError';
    this.account = account;
    this.reason = reason;
    this.issue = `token-file:${account}`;
  }
}

export interface TokenOpts {
  /** fleetd's uid, the file's required owner (default process.getuid()). */
  uid?: number;
}

/** The token, read now (never cached, never logged); undefined when the file is missing; TokenFileError when refused. */
export function readToken(_p: Pick<Paths, 'configDir'>, _account: AccountName, _o: TokenOpts = {}): string | undefined {
  throw new Error('not implemented');
}

/** The file's status, from lstat only (G440); `down` is the account's Anthropic down state, passed through. */
export function tokenStatus(_p: Pick<Paths, 'configDir'>, _account: AccountName, _policy: Pick<PolicyConfig, 'token_expiry_warn_days'>,
  _now: number, _o: TokenOpts & { down?: string } = {}): TokenStatus {
  throw new Error('not implemented');
}
