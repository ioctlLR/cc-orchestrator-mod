// deny (STEP-1-PLAN §2.6, §3 6c; G15). Acting: it acts for the PEER's account (ctx.actingAccount),
// never the attachment's. Exactly one of { ask, notes? } | { check, notes? }. Rules:
// describe('deny (deny.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { assertPendingUserCheck, exactlyOne, guard, idSchema, peerAccount, strict } from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({ ask: idSchema.optional(), check: idSchema.optional(), notes: z.string().optional() })
  .refine(exactlyOne(['ask', 'check']), { message: 'exactly one of ask or check is required' });

type Req = z.infer<typeof schema>;

export function denyCall(deps: HandlerDeps): CallSpec<Req, Record<string, never>> {
  return {
    name: 'deny',
    acting: true,
    schema,
    handler: async (req, ctx) => {
      const by = peerAccount(ctx);

      if (req.ask !== undefined) {
        // The gate refuses unknown (404), settled (409) and unroutable (403) asks itself.
        await guard(() => deps.gate.deny(req.ask!, req.notes ?? 'denied', by));
        return {};
      }

      const task = assertPendingUserCheck(deps.store, req.check!, by);
      await guard(() => deps.engine.handle({ kind: 'user-check', task: task.id, decision: 'send-back', notes: req.notes, by }));
      return {};
    },
  };
}
