// answer (STEP-1-PLAN §2.6, §3 6c). Rules: describe('answer (answer.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, assertRoutedTo, conflict, guard, idSchema, notFound, strict, taskAndPipeline } from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({ question: idSchema, text: z.string().min(1) });

type Req = z.infer<typeof schema>;

export function answerCall(deps: HandlerDeps): CallSpec<Req, Record<string, never>> {
  return {
    name: 'answer',
    acting: false,
    schema,
    handler: async (req, ctx) => {
      const account = attachmentAccount(ctx);
      const cfg = deps.config();
      const question = deps.store.questions.get(req.question);
      if (!question) throw notFound(`question ${req.question}`);
      const { pipeline } = taskAndPipeline(deps.store, question.task);
      assertRoutedTo(cfg, pipeline, account);
      if (question.state !== 'open') throw conflict(`question ${req.question} is ${question.state}`);
      await guard(() => deps.engine.handle({ kind: 'answer', question: req.question, answer: req.text, by: 'user' }));
      return {};
    },
  };
}
