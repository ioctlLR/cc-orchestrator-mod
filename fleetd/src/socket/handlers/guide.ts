// guide (STEP-2-PLAN §3 8c, G56; DESIGN §0 guidance, §9 /fleet guide). Rules: describe('guide (guide.ts)')
// in test/socket/handlers-step2.test.ts. The pipeline's account or the engineer (the attachment's account);
// `pipeline` names a pipeline root (unknown 404, a non-root task 400, as cancel); a closed or cancelled
// pipeline 409; text non-empty and at most GUIDE_MAX_BYTES UTF-8 bytes. The note is appended to the root
// task's notes under `guide` ({ at, by, text }, other keys kept); not `guidance`, which ladder.ts uses for a
// rung's notes (G342). No template in use has a guidance node, so no task is created and the engine gets no
// event. Who reads the notes is open (G56).

import { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { AccountName } from '../../domain.ts';
import type { Store } from '../../store/store.ts';
import type { CallSpec } from '../protocol.ts';
import {
  attachmentAccount, assertPipelineOrEngineer, badRequest, conflict, idSchema, strict, taskAndPipeline,
} from './common.ts';

export const GUIDE_MAX_BYTES = 8192;
/** A root holds at most this many guide notes (409 past it). */
export const GUIDE_MAX_NOTES = 32;
/** A root's guide notes' texts total at most this many UTF-8 bytes (409 past it). */
export const GUIDE_MAX_TOTAL_BYTES = 64 * 1024;

const schema = strict({
  pipeline: idSchema,
  text: z.string().min(1).refine((s) => Buffer.byteLength(s, 'utf8') <= GUIDE_MAX_BYTES, {
    message: `at most ${GUIDE_MAX_BYTES} UTF-8 bytes`,
  }),
});

type Req = z.infer<typeof schema>;

function textBytes(g: unknown): number {
  const t = (g as { text?: unknown } | null)?.text;
  return typeof t === 'string' ? Buffer.byteLength(t, 'utf8') : 0;
}

export interface GuideNote { at: number; by: AccountName; text: string }

export function guideCall(deps: { store: Store; config: () => FleetConfig }): CallSpec<Req, Record<string, never>> {
  return {
    name: 'guide',
    acting: false,
    schema,
    handler: (req, ctx) => {
      const account = attachmentAccount(ctx);
      const { task, pipeline } = taskAndPipeline(deps.store, req.pipeline);
      if (task.id !== task.root) throw badRequest('guide takes a pipeline root');
      assertPipelineOrEngineer(deps.config(), pipeline, account);
      if (pipeline.state !== 'open') throw conflict(`pipeline ${pipeline.root} is ${pipeline.state}`);
      deps.store.tx(() => {
        const cur = deps.store.tasks.get(task.id)!.notes;
        const notes: Record<string, unknown> = cur !== null && typeof cur === 'object' && !Array.isArray(cur)
          ? { ...(cur as Record<string, unknown>) } : {};
        const list: unknown[] = Array.isArray(notes.guide) ? notes.guide : [];
        if (list.length >= GUIDE_MAX_NOTES) throw conflict(`pipeline ${pipeline.root} has ${GUIDE_MAX_NOTES} guide notes, the most it keeps`);
        const total = list.reduce<number>((n, g) => n + textBytes(g), 0) + Buffer.byteLength(req.text, 'utf8');
        if (total > GUIDE_MAX_TOTAL_BYTES) throw conflict(`pipeline ${pipeline.root}'s guide notes would pass ${GUIDE_MAX_TOTAL_BYTES} bytes`);
        const note: GuideNote = { at: deps.store.clock.now(), by: account, text: req.text };
        notes.guide = [...list, note];
        deps.store.tasks.update(task.id, { notes });
      });
      return {};
    },
  };
}
