// Active time and its budget (STEP-2-PLAN §3 7c; DESIGN §4 Escalation, §5; G52, G210, G325, G326). Pure. The rules
// are pinned in the header of test/watch/active-time.test.ts (A1–A6).
//
//   activeMsOf(rows)   the measure of the union of the closed request and tool spans: overlapping spans (parallel
//                      tool runs, a summarizer request inside a tool run) count once. Every other kind (hold, park,
//                      lease-wait, the instants) is ignored, as are open rows and spans ending before they start.
//                      The one measure of active time (G325): LedgerRepo.activeMs, the attempts row's active_ms, the
//                      backend's budget check and the loop detector's no-progress backstop all read it.
//   activeBudgetMs     the task's explicit budget (fleet_assign / create_task active_ms), else the agent type's
//                      active_ms, else policy.json's defaults.active_ms (G326).

import type { AgentType, PolicyConfig } from '../config/types.ts';
import type { LedgerRow } from '../store/ledger.ts';

export function activeMsOf(rows: readonly Pick<LedgerRow, 'kind' | 'started_at' | 'ended_at'>[]): number {
  const spans: [number, number][] = [];
  for (const r of rows) {
    if (r.kind !== 'request' && r.kind !== 'tool') continue;
    if (r.ended_at === null || !Number.isFinite(r.started_at) || !Number.isFinite(r.ended_at)) continue;
    if (r.ended_at <= r.started_at) continue;
    spans.push([r.started_at, r.ended_at]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] | undefined;
  for (const s of spans) {
    if (cur !== undefined && s[0] <= cur[1]) {
      if (s[1] > cur[1]) cur[1] = s[1];
      continue;
    }
    if (cur !== undefined) total += cur[1] - cur[0];
    cur = [s[0], s[1]];
  }
  if (cur !== undefined) total += cur[1] - cur[0];
  return total;
}

export function activeBudgetMs(task: { budget_active_ms: number | null }, type: Pick<AgentType, 'active_ms'>,
  policy: { defaults: Pick<PolicyConfig['defaults'], 'active_ms'> }): number {
  return task.budget_active_ms ?? type.active_ms ?? policy.defaults.active_ms;
}
