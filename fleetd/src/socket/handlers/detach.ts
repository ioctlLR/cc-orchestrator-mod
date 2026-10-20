// detach (STEP-1-PLAN §2.6; DESIGN §2): ends the envelope's attachment at once.

import { z } from 'zod';

import type { BuiltinDeps, BuiltinSpec } from '../protocol.ts';

export function detachCall(deps: BuiltinDeps): BuiltinSpec<Record<string, never>, Record<string, never>> {
  return {
    name: 'detach',
    acting: false,
    envelope: true,
    schema: z.object({}),
    handler: (_req, ctx) => {
      // The envelope has just found it live, in the same turn, so detach cannot see it detached.
      deps.store.attachments.detach(ctx.attachment!.id);
      return {};
    },
  };
}
