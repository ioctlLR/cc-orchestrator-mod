// An ESA job's ending as the engine event it means (STEP-2-PLAN §2.2 "Ending map", §3 1c; DESIGN §2a X6, R3,
// R11; §4 Escalation; §5 Endpoint outage). Pure. The table is pinned in test/esa/backend-endings.test.ts (N1):
//
//   result + fleet_handoff   → handoff  { outcome, summary, citations, review? }  (the call's arguments)
//   result + fleet_escalate  → escalate { reason, citations }
//   no_result, session_cap   → attempt-failed with that failure and the ending's handoff
//   error, class harness     → attempt-failed 'harness' with the ending's handoff
//   error, class router|auth → outage (no attempt used; the backend tells the monitor)
//   stop, cancel             → null (fleetd's own acts already moved the task)
//
// With `pinned` (the gate's pinned groups from the check that allowed the result call, G181) a handoff's or an
// escalation's citations are those, not the raw arguments. A handoff's next_steps has no place in the engine's
// event (G95). Left open by the plan and decided here: a result naming a tool fleetd did not offer, and an
// `error` with no class, are attempt failures of class harness (they use an attempt, as a dying process does).

import type { JobResult } from 'external-subagents/core';
import type { CitationGroup, Outcome, TaskId } from '../domain.ts';
import type { EngineEvent } from '../templates/engine.ts';
import { log } from '../util/log.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function failed(task: TaskId, failure: 'no_result' | 'session_cap' | 'harness', handoff: string | undefined): EngineEvent {
  return handoff === undefined ? { kind: 'attempt-failed', task, failure } : { kind: 'attempt-failed', task, failure, handoff };
}

export function endingToEvent(task: TaskId, r: JobResult, pinned?: CitationGroup[]): EngineEvent | null {
  switch (r.ended_by) {
    case 'result': {
      const tool = 'result_tool' in r ? r.result_tool : undefined;
      const args = 'result' in r && isRecord(r.result) ? r.result : {};
      const citations = pinned ?? (Array.isArray(args.citations) ? (args.citations as CitationGroup[]) : []);
      if (tool === 'fleet_handoff') {
        const ev: Extract<EngineEvent, { kind: 'handoff' }> = {
          kind: 'handoff', task, outcome: args.outcome as Outcome, summary: String(args.summary ?? ''), citations,
        };
        if (args.review === 'accept' || args.review === 'changes') ev.review = args.review;
        return ev;
      }
      if (tool === 'fleet_escalate') return { kind: 'escalate', task, reason: String(args.reason ?? ''), citations };
      log('warn', 'esa: a result from a tool fleetd did not offer; an attempt failure', { task, tool });
      return failed(task, 'harness', r.handoff);
    }
    case 'no_result':
    case 'session_cap':
      return failed(task, r.ended_by, r.handoff);
    case 'error':
      if (r.error?.class === 'router' || r.error?.class === 'auth') return { kind: 'outage', task };
      return failed(task, 'harness', r.handoff);
    case 'stop':
    case 'cancel':
      return null;
  }
}
