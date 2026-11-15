// status (STEP-1-PLAN §2.6, §3 6c; G9). Not acting: it acts for the ATTACHMENT's account.
// Answers { account, dev, counts, running, queued, asks_pending, endpoint } for that account:
// counts has every TASK_STATES key, counting the node tasks of the account's OPEN pipelines (child
// pipelines included, as they carry the account) plus tasks finished in the last 24 h, and never a
// '@root' container nor a spawn or join step (each sits in running while its children work); running / queued mirror counts; asks_pending is the account's pending
// asks; unseen (G101) counts what `unseen` would list for the account, all pages, marking nothing seen; endpoint is the llama-router health exactly as `endpoints` gives this peer; dev is
// deps.dev; config_errors is the current config's errors (G3), shown only to an allowlisted peer
// (ctx.actingAccount set), like the router key status (G10): a fleet-uid peer's answer has no such
// key. pipelines (owner, 2026-11-08): the account's open pipelines, child pipelines included, by root, each with
// its project and its node tasks not yet finished, each with its `fn` and, for a ready task, its `state_reason`
// when set (2026-11-11: why it waits, e.g. the usage cap; only the scheduler writes it, never agent text). Rules: describe('status (status.ts)') in test/socket/handlers.test.ts and test/daemon/e2e.test.ts.

import { z } from 'zod';

import type { ConfigError } from '../../config/types.ts';
import { TASK_STATES, TERMINAL, type AccountName, type Fn, type TaskId, type TaskState } from '../../domain.ts';
import { accountProjectKeys } from '../../uplink/project.ts';
import { SeenRepo } from '../../store/seen.ts';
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
  /** G101: how many items `unseen` would list for the account (all pages); marks nothing seen. */
  unseen: number;
  /** The account's project keys, sorted (2026-11-15: a claude.ai chat has no other way to learn them). */
  projects: string[];
  /** Open pipelines by root; `parent_task` only on a spawned one; `active` its unfinished node tasks in pipeline order. */
  pipelines: { root: TaskId; template: string; project: string | null; parent_task?: TaskId;
    active: { task: TaskId; node: string; state: TaskState; fn: Fn | null; state_reason?: string }[] }[];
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
        unseen: new SeenRepo(deps.store).count(account),
        projects: accountProjectKeys(deps.config(), account),
        pipelines: deps.store.pipelines.open(account).map((p) => ({
          root: p.root, template: p.template, project: deps.store.tasks.get(p.root)?.project ?? null,
          ...(p.parent_task == null ? {} : { parent_task: p.parent_task }),
          active: deps.store.tasks.byRoot(p.root).filter((t) => t.node !== '@root' && !TERMINAL.has(t.state))
            .map((t) => ({ task: t.id, node: t.node, state: t.state, fn: t.fn,
              ...(t.state !== 'ready' || t.state_reason == null ? {} : { state_reason: t.state_reason }) })),
        })),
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
