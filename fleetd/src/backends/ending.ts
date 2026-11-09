// ending: an attempt's result event to the engine, with a fallback when the engine refuses it (owner, 2026-11-08).
// The backend has already ended the session when it sends a handoff, verdict, escalation or answer; if the engine
// then throws (pipeline 12: a send-back to "task 13"), nothing else would end the attempt, and the task stayed
// running with no process. So the attempt is failed as a harness failure instead, with the refusal as its handoff:
// under max_attempts the task is retried with that note, and at max (or on a rung) it goes to the user (ladder.ts
// isHarness), whose rung raises the issue.

import type { EngineEvent } from '../templates/engine.ts';

const RESULTS: ReadonlySet<EngineEvent['kind']> = new Set(['handoff', 'verdict', 'escalate', 'answer']);

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `onError(stage, err)`: 'event' when the engine refused `ev`, 'fallback' when failing the attempt failed too. */
export function deliverResult(engine: { handle(ev: EngineEvent): Promise<void> }, ev: EngineEvent,
  onError: (stage: 'event' | 'fallback', err: unknown) => void): void {
  const fallback = (err: unknown): void => {
    onError('event', err);
    if (!RESULTS.has(ev.kind) || !('task' in ev) || typeof ev.task !== 'number') return;
    const failed: EngineEvent = { kind: 'attempt-failed', task: ev.task, failure: 'harness',
      handoff: `fleetd could not act on this attempt's ${ev.kind}: ${errText(err)}` };
    let p: Promise<void>;
    try { p = engine.handle(failed); } catch (e) { p = Promise.reject(e); }
    p.catch((e: unknown) => onError('fallback', e));
  };
  try {
    engine.handle(ev).catch(fallback);
  } catch (err) {
    fallback(err);
  }
}
