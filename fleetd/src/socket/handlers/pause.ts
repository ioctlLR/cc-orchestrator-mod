// pause (STEP-2-PLAN §3 8b; DESIGN §5 Paused "/fleet pause holds every local job, giving up its lease (X3), and
// stops launches"; §9 the owner's tools). Rules C1–C4: test/socket/scheduler-calls.test.ts. Acting, no envelope
// (2026-11-15, so `fleet pause` works from a terminal): the PEER's account must be the engineer, as gc (G343, G394: it acts household-wide). Answers the scheduler's
// state after the call (a stopped scheduler stays stopped). Not in buildCalls: main.ts registers it with 8b's Scheduler.

import type { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { Scheduler, SchedulerState } from '../../scheduler/loop.ts';
import type { CallSpec } from '../protocol.ts';
import { forbidden, peerAccount, guard, strict } from './common.ts';

const schema = strict({});

type Req = z.infer<typeof schema>;

export interface PauseRes { state: SchedulerState }

export interface PauseDeps {
  config: () => FleetConfig;
  scheduler: Pick<Scheduler, 'pause' | 'state'>;
}

export function pauseCall(deps: PauseDeps): CallSpec<Req, PauseRes> {
  return {
    name: 'pause',
    acting: true,
    envelope: false,
    schema,
    handler: async (_req, ctx) => {
      const account = peerAccount(ctx);
      if (deps.config().accounts.get(account)?.engineer !== true) throw forbidden('pause is the engineer\'s');
      return guard(() => {
        deps.scheduler.pause();
        return { state: deps.scheduler.state() };
      });
    },
  };
}
