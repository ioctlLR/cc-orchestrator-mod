// token (STEP-2-PLAN §3 Item 4 4f; G440; DESIGN §8 "`/fleet token` shows status and expiry only and never
// accepts a token"). The rules are in test/socket/token.test.ts's header (built in 4f; the STUB note here was
// obsolete). 4k registers it and takes `token` out of LATER_CALLS.

import type { AccountName } from '../../domain.ts';
import type { FleetConfig } from '../../config/types.ts';
import type { TokenStatus } from '../../anthropic/token.ts';
import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { peerAccount } from './common.ts';

export interface TokenDeps {
  config: () => FleetConfig;
  /** One account's status (4k: tokenStatus(paths, a, policy, clock.now(), { down })). */
  tokenStatus: (account: AccountName) => TokenStatus;
}

export type TokenReq = Record<string, never>;
export interface TokenRes { accounts: TokenStatus[] }

const schema = z.strictObject({});

export function tokenCall(deps: TokenDeps): CallSpec<TokenReq, TokenRes> {
  return {
    name: 'token',
    acting: true,
    schema: schema as unknown as z.ZodType<TokenReq>,
    handler: (_req, ctx) => {
      const account = peerAccount(ctx);
      const cfg = deps.config();
      const names = cfg.accounts.get(account)?.engineer === true ? [...cfg.accounts.keys()] : [account];
      return { accounts: names.sort().map((a) => deps.tokenStatus(a)) };
    },
  };
}
