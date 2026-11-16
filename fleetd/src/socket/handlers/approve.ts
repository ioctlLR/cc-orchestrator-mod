// approve (STEP-1-PLAN §2.6, §3 6c; DESIGN §9 `/fleet approve`, §4 Merge, §6 Approval scope; G15).
// Acting: it acts for the PEER's account (ctx.actingAccount), never the attachment's.
// Exactly one of { ask, scope? } | { spec } | { check }. Rules: describe('approve') in
// test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { checkOptions } from './check-actions.ts';
import {
  askScopeSchema, assertPendingUserCheck, assertPipelineAccount, conflict, exactlyOne, guard, idSchema,
  notFound, peerAccount, strict,
} from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({
  ask: idSchema.optional(),
  scope: askScopeSchema.optional(),
  spec: idSchema.optional(),
  check: idSchema.optional(),
})
  .refine(exactlyOne(['ask', 'spec', 'check']), { message: 'exactly one of ask, spec or check is required' })
  .refine((o) => o.scope === undefined || o.ask !== undefined, { message: 'scope goes with ask only' });

type Req = z.infer<typeof schema>;

export function approveCall(deps: HandlerDeps): CallSpec<Req, Record<string, never>> {
  return {
    name: 'approve',
    acting: true,
    schema,
    handler: async (req, ctx) => {
      const by = peerAccount(ctx);

      if (req.ask !== undefined) {
        // The gate refuses unknown (404), settled (409) and unroutable (403) asks itself.
        await guard(() => deps.gate.approve(req.ask!, req.scope ?? 'once', by));
        return {};
      }

      if (req.spec !== undefined) {
        const pipeline = deps.store.pipelines.get(req.spec);
        if (!pipeline) throw notFound(`pipeline ${req.spec}`);
        assertPipelineAccount(pipeline, by);
        if (pipeline.state !== 'open') throw conflict(`pipeline ${pipeline.root} is ${pipeline.state}`);
        await guard(() => deps.engine.approveAhead(pipeline.root, by));
        return {};
      }

      const task = assertPendingUserCheck(deps.store, req.check!, by, deps.config());
      // The engine refuses an accept it cannot route; checked here so the person gets the reason (409), not a hidden 500.
      const refused = checkOptions(deps.store, task).refused.accept;
      if (refused !== undefined) throw conflict(refused);
      await guard(() => deps.engine.handle({ kind: 'user-check', task: task.id, decision: 'accept', by }));
      return {};
    },
  };
}
