// cancel (STEP-1-PLAN §2.6, §3 6c). Rules: describe('cancel (cancel.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, assertPipelineAccount, badRequest, guard, idSchema, strict, taskAndPipeline } from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({ task: idSchema });

type Req = z.infer<typeof schema>;

export function cancelCall(deps: HandlerDeps): CallSpec<Req, Record<string, never>> {
  return {
    name: 'cancel',
    acting: false,
    schema,
    handler: async (req, ctx) => {
      const account = attachmentAccount(ctx);
      const { task, pipeline } = taskAndPipeline(deps.store, req.task);
      if (task.id !== task.root) throw badRequest('cancel takes a pipeline root');
      assertPipelineAccount(pipeline, account);
      await guard(() => deps.engine.handle({ kind: 'cancel', task: task.id }));
      return {};
    },
  };
}
