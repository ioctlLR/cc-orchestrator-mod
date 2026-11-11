// poll_wakes (STEP-4-PLAN §2.2, §3 F1; DESIGN §2 "An attachment is live while it polls", §11
// channel 1; G67, G68, G88, G102): the liveness signal, and the wake queue's delivery. The body is
// strict (a refused poll acks nothing and is not a poll); the handler marks the poll, then answers
// WakeQueue.poll. The rules are pinned in the header of test/socket/wakes.test.ts.

import { z } from 'zod';

import type { BuiltinDeps, BuiltinSpec } from '../protocol.ts';
import { FF_OUTCOMES, type FfOutcome } from '../../store/wakes.ts';
import { WakeQueue, type PollReply } from '../../wakes/queue.ts';

export interface PollWakesReq {
  ack?: number[] | undefined;
  ff_done?: { id: number; outcome: FfOutcome; head?: string | undefined }[] | undefined;
  /** 4b: the chat's notice state now; absent, unchanged. */
  notices?: boolean | undefined;
}

const id = z.number().int().positive();

const pollWakesSchema = z.strictObject({
  ack: z.array(id).optional(),
  ff_done: z.array(z.strictObject({ id, outcome: z.enum(FF_OUTCOMES), head: z.string().optional() })).optional(),
  notices: z.boolean().optional(),
});

export function pollWakesCall(deps: BuiltinDeps): BuiltinSpec<PollWakesReq, PollReply> {
  let queue: WakeQueue | undefined;
  return {
    name: 'poll_wakes',
    acting: false,
    envelope: true,
    schema: pollWakesSchema,
    handler: (req, ctx) => {
      const attachment = ctx.attachment!;
      deps.store.attachments.touch(attachment.id, deps.clock.now());
      // 4b: a toggle counts from this poll; the queue routes from the store's rows, so the new state is read there.
      const fresh = req.notices === true && !attachment.notices;   // N5: what no chat was receiving is skipped
      if (req.notices !== undefined && req.notices !== attachment.notices) deps.store.attachments.setNotices(attachment.id, req.notices);
      queue ??= new WakeQueue(deps.store, deps.wakeRenderer);
      return queue.poll(attachment, { ...req, fresh });
    },
  };
}
