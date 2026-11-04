// token (STEP-2-PLAN §3 Item 4 4f; G440; DESIGN §8 "`/fleet token` shows status and expiry only and never
// accepts a token"). STUB: the rules are in test/socket/token.test.ts's header. 4k registers it and takes
// `token` out of LATER_CALLS.

import type { AccountName } from '../../domain.ts';
import type { FleetConfig } from '../../config/types.ts';
import type { TokenStatus } from '../../anthropic/token.ts';
import type { CallSpec } from '../protocol.ts';

export interface TokenDeps {
  config: () => FleetConfig;
  /** One account's status (4k: tokenStatus(paths, a, policy, clock.now(), { down })). */
  tokenStatus: (account: AccountName) => TokenStatus;
}

export type TokenReq = Record<string, never>;
export interface TokenRes { accounts: TokenStatus[] }

export function tokenCall(_deps: TokenDeps): CallSpec<TokenReq, TokenRes> {
  throw new Error('not implemented');
}
