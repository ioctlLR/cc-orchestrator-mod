// deny (STEP-1-PLAN §2.6, §3 6c; G15). Acting: it acts for the PEER's account (ctx.actingAccount),
// never the attachment's. Exactly one of { ask, notes? } | { check, notes?, dismiss_defects? }. Rules:
// describe('deny (deny.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { checkOptions } from './check-actions.ts';
import { assertPendingUserCheck, conflict, exactlyOne, guard, idSchema, peerAccount, strict } from './common.ts';
import { dismissRefusal, leavesSome } from '../../templates/delta.ts';
import type { HandlerDeps } from './index.ts';

// G81 (owner, 2026-11-15): `dismiss_defects` with a check at the user rung of an escalation from a QA defect round dismisses
// kept defects (delta.ts planDismissDefects): `true` all of them, or a list of fleetd's labels (["D2"]); `notes` is the
// reason, required. The labels are checked by delta.ts dismissRefusal (409 with its reason).
const schema = strict({ ask: idSchema.optional(), check: idSchema.optional(), notes: z.string().optional(),
  dismiss_defects: z.union([z.literal(true), z.array(z.string().min(1).max(20)).min(1).max(200)]).optional() })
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

      const task = assertPendingUserCheck(deps.store, req.check!, by, deps.config());
      const decision = req.dismiss_defects !== undefined ? 'dismiss-defects' : 'send-back';
      // The engine refuses these too; checked here so the person gets the reason (409), not a hidden 500.
      const opts = checkOptions(deps.store, task);
      const refused = opts.refused[decision];
      if (refused !== undefined) throw conflict(refused);
      const defects = Array.isArray(req.dismiss_defects) ? req.dismiss_defects : undefined;
      if (decision === 'dismiss-defects' && opts.escalation !== undefined) {
        const why = dismissRefusal(opts.escalation.revision, opts.escalation.rung, req.notes ?? '', defects)
          ?? (leavesSome(opts.escalation.revision, defects) ? opts.refused.accept ?? null : null);
        if (why !== null) throw conflict(why);
      }
      await guard(() => deps.engine.handle({ kind: 'user-check', task: task.id, decision, notes: req.notes, by, ...(defects ? { defects } : {}) }));
      return {};
    },
  };
}
