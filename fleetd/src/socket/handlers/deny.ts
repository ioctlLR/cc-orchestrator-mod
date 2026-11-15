// deny (STEP-1-PLAN §2.6, §3 6c; G15). Acting: it acts for the PEER's account (ctx.actingAccount),
// never the attachment's. Exactly one of { ask, notes? } | { check, notes?, dismiss_defects? }. Rules:
// describe('deny (deny.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { assertPendingUserCheck, conflict, exactlyOne, guard, idSchema, peerAccount, strict } from './common.ts';
import { dismissRefusal } from '../../templates/delta.ts';
import { recordOf } from '../../templates/ladder.ts';
import type { RevisionRecord } from '../../templates/routing.ts';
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

      const task = assertPendingUserCheck(deps.store, req.check!, by, deps.config());
      if (req.dismiss_defects === true) {
        // The engine refuses it too; checked here so the person gets the reason (409), not a hidden 500.
        let why: string | null = 'this check is not an escalation, so there are no kept defects to dismiss';
        try {
          const rec = recordOf(task);
          const esc = rec.kind === 'escalation' ? deps.store.escalations.get(rec.id) : undefined;
          if (esc !== undefined) {
            const notes = deps.store.tasks.get(deps.store.tasks.get(esc.task)?.root ?? esc.task)?.notes as { revision?: RevisionRecord } | null | undefined;
            why = dismissRefusal(notes?.revision, esc.rung, req.notes ?? '');
          }
        } catch { /* not a rung task: the default reason */ }
        if (why !== null) throw conflict(why);
      }
      const decision = req.dismiss_defects === true ? 'dismiss-defects' : 'send-back';
      await guard(() => deps.engine.handle({ kind: 'user-check', task: task.id, decision, notes: req.notes, by }));
      return {};
    },
  };
}
