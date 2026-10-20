// revoke (STEP-1-PLAN §2.6, §3 6c). Acting: it acts for the PEER's account (ctx.actingAccount),
// never the attachment's. Rules: describe('revoke (revoke.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { conflict, guard, idSchema, notFound, peerAccount, strict } from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({ grant: idSchema });

type Req = z.infer<typeof schema>;

export function revokeCall(deps: HandlerDeps): CallSpec<Req, Record<string, never>> {
  return {
    name: 'revoke',
    acting: true,
    schema,
    handler: async (req, ctx) => {
      const by = peerAccount(ctx);
      const grant = deps.store.grants.get(req.grant);
      if (!grant) throw notFound(`grant ${req.grant}`);
      if (grant.revoked_at !== null) throw conflict(`grant ${req.grant} is already revoked`);
      await guard(() => deps.store.grants.revoke(req.grant, by));
      return {};
    },
  };
}
