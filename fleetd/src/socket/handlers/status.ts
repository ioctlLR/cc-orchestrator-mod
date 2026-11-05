// status (STEP-1-PLAN §2.6, §3 6c; G9). Not acting: it acts for the ATTACHMENT's account.
// Answers { account, dev, counts, running, queued, asks_pending, endpoint } for that account:
// counts has every TASK_STATES key, counting the node tasks of the account's OPEN pipelines (child
// pipelines included, as they carry the account) plus tasks finished in the last 24 h, and never a
// '@root' container (which sits in running while open); running / queued mirror counts; asks_pending is the account's pending
// asks; endpoint is the llama-router health exactly as `endpoints` gives this peer; dev is
// deps.dev; config_errors is the current config's errors (G3), shown only to an allowlisted peer
// (ctx.actingAccount set), like the router key status (G10): a fleet-uid peer's answer has no such
// key. Rules: describe('status (status.ts)') in test/socket/handlers.test.ts and test/daemon/e2e.test.ts.

import { z } from 'zod';

import type { ConfigError } from '../../config/types.ts';
import { TASK_STATES, type AccountName, type TaskState } from '../../domain.ts';
import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, strict, visibleHealth, type VisibleHealth } from './common.ts';
import type { HandlerDeps } from './index.ts';

/** How long finished tasks of a closed pipeline stay in the counts. */
const FINISHED_WINDOW_MS = 24 * 60 * 60 * 1000;

const schema = strict({});

type Req = z.infer<typeof schema>;

export interface StatusRes {
  account: AccountName;
  dev: boolean;
  counts: Record<TaskState, number>;
  running: number;
  queued: number;
  asks_pending: number;
  endpoint: VisibleHealth;
  /** Allowlisted peers only. */
  config_errors?: ConfigError[];
  /** G500, only with deps.anthropicState: each Anthropic account (sorted), `down` absent while launches may go. */
  anthropic?: { account: AccountName; down?: { kind: string; reason: string; until?: number } }[];
}

export function statusCall(deps: HandlerDeps): CallSpec<Req, StatusRes> {
  return {
    name: 'status',
    acting: false,
    schema,
    handler: (_req, ctx) => {
      const account = attachmentAccount(ctx);

      // Node tasks of the account's pipelines, per state; '@root' containers are never counted.
      // Open pipelines' tasks, plus those finished in the last 24 h (the rest age out).
      const counts = Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as Record<TaskState, number>;
      Object.assign(counts, deps.store.tasks.countByState(account, deps.store.clock.now() - FINISHED_WINDOW_MS));

      const view = deps.monitor.view();
      const allowlisted = ctx.actingAccount !== undefined;
      return {
        account,
        dev: deps.dev,
        counts,
        running: counts.running,
        queued: counts.queued,
        asks_pending: deps.store.asks.pending(account).length,
        endpoint: visibleHealth(view.health, allowlisted),
        ...(deps.anthropicState === undefined ? {} : { anthropic: [...deps.config().accounts].filter(([, a]) => a.anthropic != null)
          .map(([name]) => name).sort().map((a) => {
            const s = deps.anthropicState!(a);
            const until = s?.until;   // Infinity (no clear time) is dropped, never serialised
            // G524: every account's chat sees every Anthropic down; reasons are fleetd-written and hold no secret (3b review).
            return { account: a, ...(s === undefined ? {} : { down: { kind: s.kind, reason: s.reason, ...(until !== undefined && Number.isFinite(until) ? { until } : {}) } }) };
          }) }),
        ...(allowlisted ? { config_errors: deps.config().errors.map((e) => ({ file: e.file, kind: e.kind, message: e.message })) } : {}),
      };
    },
  };
}
