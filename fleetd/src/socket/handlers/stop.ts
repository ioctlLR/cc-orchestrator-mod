// stop (STEP-2-PLAN §3 8b; DESIGN §5 Paused "/fleet stop stops launches and stops every local job with a handoff
// (X9)"; §9 the owner's tools). Rules C1–C4: test/socket/scheduler-calls.test.ts. Acting, no envelope (2026-11-15, so `fleet stop` works
// from a terminal): the PEER's account must be the engineer, as gc (G343, G394). Answers at once with the state and how many jobs the scheduler
// began stopping: a 'model' handoff can take minutes and every socket call is short (DESIGN §11 channel 1). Not in
// buildCalls: main.ts registers it with 8b's Scheduler.

import type { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { Scheduler, SchedulerState } from '../../scheduler/loop.ts';
import type { CallSpec } from '../protocol.ts';
import { forbidden, peerAccount, guard, strict } from './common.ts';

const schema = strict({});

type Req = z.infer<typeof schema>;

export interface StopRes {
  state: SchedulerState;
  /** The live local jobs the call began stopping (their handoffs and requeues follow). */
  stopping: number;
}

export interface StopDeps {
  config: () => FleetConfig;
  scheduler: Pick<Scheduler, 'stop' | 'state'>;
}

export function stopCall(deps: StopDeps): CallSpec<Req, StopRes> {
  return {
    name: 'stop',
    acting: true,
    envelope: false,
    schema,
    handler: async (_req, ctx) => {
      const account = peerAccount(ctx);
      if (deps.config().accounts.get(account)?.engineer !== true) throw forbidden('stop is the engineer\'s');
      return guard(() => {
        const stopping = deps.scheduler.stop();
        return { state: deps.scheduler.state(), stopping };
      });
    },
  };
}
