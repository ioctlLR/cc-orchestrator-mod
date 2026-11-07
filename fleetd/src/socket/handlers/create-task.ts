// create_task (STEP-1-PLAN §2.6, §3 6c; DESIGN §10 fleet_assign; G9). Not acting: it acts for the
// ATTACHMENT's account. Rules: describe('create_task') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { AssignRequest } from '../../templates/engine.ts';
import { CallError, type CallSpec } from '../protocol.ts';
import {
  assertPipelineAccount, attachmentAccount, attachmentOf, exactlyOne, forbidden, guard, idSchema, notFound, strict,
  taskAndPipeline,
} from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({
  project: z.string().min(1).optional(),
  template: z.string().min(1).optional(),
  task: z.string().min(1).optional(),
  input: z.unknown(),
  deps: z.array(idSchema).optional(),
  priority: z.number().int().optional(),
  judge: z.enum(['project', 'general']).optional(),
  max_attempts: z.number().int().positive().optional(),
  rounds: z.partialRecord(z.enum(['test', 'review', 'qa']), z.number().int().nonnegative()).optional(),
  active_ms: z.number().int().positive().optional(),
})
  .refine((o) => 'input' in o && o.input !== undefined, { message: 'input is required' })
  .refine(exactlyOne(['template', 'task']), { message: 'exactly one of template or task is required' });

type Req = z.infer<typeof schema>;

export function createTaskCall(deps: HandlerDeps): CallSpec<Req, { root: number }> {
  return {
    name: 'create_task',
    acting: false,
    schema,
    handler: (req, ctx) => {
      const account = attachmentAccount(ctx);
      const cfg = deps.config();
      const project = req.project ?? attachmentOf(ctx).project ?? null;

      // 404s first: project, template / agent type, deps.
      const projectCfg = project === null ? undefined : cfg.projects.get(project);
      if (project !== null && !projectCfg) throw notFound(`project ${project}`);
      if (req.template !== undefined && !cfg.templates.has(req.template)) throw notFound(`template ${req.template}`);
      if (req.task !== undefined && !cfg.agents.has(req.task)) throw notFound(`agent type ${req.task}`);
      for (const d of req.deps ?? []) if (!deps.store.tasks.get(d)) throw notFound(`dep ${d}`);

      // Then the account (G9): the project must be the attachment's account's, whether it came
      // from the body or from the chat's cwd.
      if (projectCfg && projectCfg.account !== account) throw forbidden(`project ${project} belongs to another account`);
      // Every launch in a project starts from its merge target; without one, every launch fails (2026-11-06), so refuse here.
      if (projectCfg && projectCfg.merge?.target === undefined) {
        throw new CallError('bad_request', `project ${project} has no merge.json (its merge target); add one before assigning work there`);
      }
      // A dep must be a task of the attachment's account too: a caller cannot hang work on another account's.
      for (const d of req.deps ?? []) assertPipelineAccount(taskAndPipeline(deps.store, d).pipeline, account);

      // 4b: the creating chat gets this pipeline's digests first while live (DESIGN §2; fleet_assign's reply promises it).
      // Only a stored attachment is a chat: the uplink's (the connector's) is made per call and attaches nothing.
      const chat = deps.store.attachments.get(attachmentOf(ctx).id);
      const assign: AssignRequest = { account, project, input: req.input, created_by: account };
      if (chat !== undefined) assign.created_session = chat.session_id;
      if (req.template !== undefined) assign.template = req.template;
      if (req.task !== undefined) assign.task = req.task;
      if (req.deps !== undefined) assign.deps = req.deps;
      if (req.priority !== undefined) assign.priority = req.priority;
      if (req.judge !== undefined) assign.judge = req.judge;
      if (req.max_attempts !== undefined) assign.max_attempts = req.max_attempts;
      if (req.rounds !== undefined) assign.rounds = req.rounds;
      if (req.active_ms !== undefined) assign.active_ms = req.active_ms;
      return guard(() => ({ root: deps.engine.assign(assign) }));
    },
  };
}
