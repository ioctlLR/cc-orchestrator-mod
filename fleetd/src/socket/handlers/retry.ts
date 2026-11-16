// retry (STEP-1-PLAN §2.6, §3 6c). Rules: describe('retry (retry.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, assertPipelineOrEngineer, conflict, guard, idSchema, strict, taskAndPipeline } from './common.ts';
import { RETRYABLE_STATES } from '../../templates/states.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({ task: idSchema });

type Req = z.infer<typeof schema>;

export function retryCall(deps: HandlerDeps): CallSpec<Req, Record<string, never>> {
  return {
    name: 'retry',
    acting: false,
    schema,
    handler: async (req, ctx) => {
      const account = attachmentAccount(ctx);
      const cfg = deps.config();
      const { task, pipeline } = taskAndPipeline(deps.store, req.task);
      assertPipelineOrEngineer(cfg, pipeline, account);
      if (!RETRYABLE_STATES.has(task.state)) throw conflict(`task ${task.id} is ${task.state}, not retryable`);
      await guard(() => deps.engine.handle({ kind: 'retry', task: task.id, by: account }));
      return {};
    },
  };
}
