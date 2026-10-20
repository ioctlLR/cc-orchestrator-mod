// grants (STEP-1-PLAN §2.6, §3 6c). Acting: it acts for the PEER's account (ctx.actingAccount),
// never the attachment's. Household-wide (no account filter). Rules: describe('grants (grants.ts)')
// in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import type { GrantRow } from '../../store/grants.ts';
import { peerAccount, strict } from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({ type: z.string().min(1).optional() });

type Req = z.infer<typeof schema>;

export function grantsCall(deps: HandlerDeps): CallSpec<Req, { grants: GrantRow[] }> {
  return {
    name: 'grants',
    acting: true,
    schema,
    handler: (req, ctx) => {
      // The peer's account: an acting call without one is refused (403).
      peerAccount(ctx);
      return { grants: deps.store.grants.active(req.type) };
    },
  };
}
