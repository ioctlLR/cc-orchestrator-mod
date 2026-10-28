// Wait messages and the p95 request duration (STEP-2-PLAN §3 8b; DESIGN §5 Wait classes "<name> is using the GPU;
// your work resumes by HH:mm", "These wait messages are issues (§9)"; §9 one issue per top-level pipeline; G58).
// Rules W1 and W2 are pinned in the header of test/scheduler/loop-holds.test.ts.
//
//   p95RequestMs   nearest-rank p95 of the closed 'request' ledger spans that ended within the last day (G389);
//                  P95_DEFAULT_MS with none
//   topRoot        up pipelines.parent_task to the pipeline that has none: a card's messages go on its spec's issue
//   waitIssue      the issue a WaitMessage raises: kind 'wait' on the recipient's top-level pipeline. 'held' names
//                  the holder (an account's first configured name) and, with a bound, the time as HH:MM local;
//                  'starting' and 'yield' carry no time (their `by` is now-relative, so a time would move every
//                  tick and say nothing). The wording is copy (DESIGN §5).

import type { FleetConfig } from '../config/types.ts';
import type { TaskId } from '../domain.ts';
import type { RaiseIssue } from '../store/issues.ts';
import { LedgerRepo } from '../store/ledger.ts';
import type { Store } from '../store/store.ts';
import type { WaitMessage } from './types.ts';

/** The p95 a plan uses before any request has been observed: one minute (a local request is seconds to a minute). */
export const P95_DEFAULT_MS = 60_000;

const DAY_MS = 86_400_000;

/** Nearest-rank p95 of the closed request spans that ended in (now − 24 h, now] (W2). */
export function p95RequestMs(store: Store, now: number): number {
  const ms = new LedgerRepo(store).closedDurations('request', now - DAY_MS, now);
  if (ms.length === 0) return P95_DEFAULT_MS;
  return ms[Math.ceil(0.95 * ms.length) - 1] as number;
}

/** The top-level pipeline above `root`: follow parent_task until a pipeline has none (or a link is missing). */
export function topRoot(store: Store, root: TaskId): TaskId {
  const seen = new Set<TaskId>();
  let cur = root;
  for (;;) {
    seen.add(cur);
    const parent = store.pipelines.get(cur)?.parent_task;
    if (parent === undefined || parent === null) return cur;
    const up = store.tasks.get(parent)?.root;
    if (up === undefined || seen.has(up)) return cur;
    cur = up;
  }
}

const hhmm = (at: number): string => new Date(at).toTimeString().slice(0, 5);

/** The issue a wait message raises (W1): the recipient's, on its top-level pipeline. */
export function waitIssue(m: WaitMessage, d: { store: Store; config: FleetConfig }): RaiseIssue & { root: TaskId } {
  const root = topRoot(d.store, m.root);
  const holder = m.holder === 'other' ? 'Another program' : (d.config.accounts.get(m.holder)?.names[0] ?? m.holder);
  let text: string;
  switch (m.kind) {
    case 'held':
      text = m.by === null
        ? `${holder} is using the GPU; your work resumes when a slot on its model frees up.`
        : `${holder} is using the GPU; your work resumes by ${hhmm(m.by)}.`;
      break;
    case 'starting':
      text = 'Your work begins in a moment.';
      break;
    case 'yield':
      text = 'Another program is using the GPU; your work resumes when it is done.';
      break;
  }
  const template = d.store.pipelines.get(root)?.template;
  return {
    account: m.account, kind: 'wait', root,
    title: template === undefined ? `Waiting for the GPU: pipeline ${root}` : `Waiting for the GPU: ${template}`,
    text,
  };
}
