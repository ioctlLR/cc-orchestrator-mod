// resume (STEP-2-PLAN §3 8b; DESIGN §5 Paused "/fleet resume releases them", "starts replacements from the
// handoffs" after a stop; §9 the owner's tools). Rules C1–C4: test/socket/scheduler-calls.test.ts. Not acting: the
// ATTACHMENT's account must be the engineer, as gc (G343, G394). Answers the scheduler's state after the call. Not in
// buildCalls: main.ts registers it with 8b's Scheduler.

import type { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { Scheduler, SchedulerState } from '../../scheduler/loop.ts';
import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, forbidden, guard, strict } from './common.ts';

const schema = strict({});

type Req = z.infer<typeof schema>;

export interface ResumeRes { state: SchedulerState }

export interface ResumeDeps {
  config: () => FleetConfig;
  scheduler: Pick<Scheduler, 'resume' | 'state'>;
}

export function resumeCall(deps: ResumeDeps): CallSpec<Req, ResumeRes> {
  return {
    name: 'resume',
    acting: false,
    schema,
    handler: async (_req, ctx) => {
      const account = attachmentAccount(ctx);
      if (deps.config().accounts.get(account)?.engineer !== true) throw forbidden('resume is the engineer\'s');
      return guard(() => {
        deps.scheduler.resume();
        return { state: deps.scheduler.state() };
      });
    },
  };
}
