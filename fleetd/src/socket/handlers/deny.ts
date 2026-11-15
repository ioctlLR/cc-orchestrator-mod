// deny (STEP-1-PLAN §2.6, §3 6c; G15). Acting: it acts for the PEER's account (ctx.actingAccount),
// never the attachment's. Exactly one of { ask, notes? } | { check, notes?, dismiss_defects? }. Rules:
// describe('deny (deny.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { assertPendingUserCheck, exactlyOne, guard, idSchema, peerAccount, strict } from './common.ts';
import type { HandlerDeps } from './index.ts';

// G81 (owner, 2026-11-15): `dismiss_defects` with a check at the user rung of an escalation from a QA defect round dismisses
// the kept defects (delta.ts planDismissDefects); `notes` is the reason, required.
const schema = strict({ ask: idSchema.optional(), check: idSchema.optional(), notes: z.string().optional(), dismiss_defects: z.literal(true).optional() })
  .refine(exactlyOne(['ask', 'check']), { message: 'exactly one of ask or check is required' })
  .refine((o) => o.dismiss_defects === undefined || (o.check !== undefined && (o.notes ?? '').trim() !== ''),
    { message: 'dismiss_defects goes with check and needs notes (the reason)' });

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
      const decision = req.dismiss_defects === true ? 'dismiss-defects' : 'send-back';
      await guard(() => deps.engine.handle({ kind: 'user-check', task: task.id, decision, notes: req.notes, by }));
      return {};
    },
  };
}
