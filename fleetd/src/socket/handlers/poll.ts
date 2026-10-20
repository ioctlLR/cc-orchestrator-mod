// poll_wakes (STEP-1-PLAN §2.6; DESIGN §2 "An attachment is live while it polls", §11 channel 1):
// the liveness signal. Step 1 has no wakes yet, so it answers `{ wakes: [] }`.

import { z } from 'zod';

import type { BuiltinDeps, BuiltinSpec } from '../protocol.ts';

export interface PollRes { wakes: unknown[] }

export function pollCall(deps: BuiltinDeps): BuiltinSpec<Record<string, never>, PollRes> {
  return {
    name: 'poll_wakes',
    acting: false,
    envelope: true,
    schema: z.object({}),
    handler: (_req, ctx) => {
      deps.store.attachments.touch(ctx.attachment!.id, deps.clock.now());
      return { wakes: [] };
    },
  };
}
