// AttemptRepo (STEP-1-PLAN.md §2.3: "start, end, addSession, recordToolCall, failedCount";
// columns of `attempts`, `sessions`, `tool_calls`; DESIGN §0 attempt, §6 Replacement, G29).
//
// Methods chosen:
//   start(a: { task, endpoint, model, account, agent_type_def, template_def }): number
//       -- attempt id; n = 1 + the task's highest n; state 'running'; started_at now.
//          Throws while another attempt of the task is still running.
//   get(id): AttemptRow | undefined            -- JSON columns parsed
//   byTask(task): AttemptRow[]                 -- ordered by n
//   end(id, r: { state: 'done' | 'failed' | 'cancelled'; outcome?; ended_by?; error_class?;
//                failure?; handoff?; active_ms? }): void   -- ended_at now; throws unless running
//   failedCount(task): number                  -- attempts with state 'failed' only
//   addSession(attempt, s: { esa_job?, engine_session_id?, conversation_id? }): number
//       -- session id; seq = 1 + the attempt's highest seq; started_at now
//   endSession(id): void                       -- ended_at now
//   sessions(attempt): SessionRow[]            -- ordered by seq
//   recordToolCall(c: { attempt, session?, tool, input, verdict, reason?, rule?, result?, is_error? }): number
//       -- rule (10a, schema v7): the evaluator's or gate's rule id; the row's rule is string | null
//       -- seq = 1 + the attempt's highest seq; started_at now
//   toolCalls(attempt): ToolCallRow[]          -- ordered by seq; input/result parsed; is_error
//                                                 a boolean (false when not given)
// Pinned: a park, a requeue after an outage or restart (G29) and a replacement session do not
// end the attempt; only end(state 'failed') counts toward max_attempts (§0).
// attempts.task has no FK, so task ids here are plain numbers.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

function begin(task: number): number {
  return store.attempts.start({
    task, endpoint: 'llama-router', model: 'flash-next', account: 'owner',
    agent_type_def: { name: 'tester', profile: 'code' }, template_def: { name: 'software' },
  });
}

describe('attempts', () => {
  it('start numbers attempts per task and records what was in force', () => {
    clock.advance(5);
    const a1 = begin(7);
    const other = begin(8);
    const row = store.attempts.get(a1);
    assert.ok(row);
    assert.equal(row.task, 7);
    assert.equal(row.n, 1);
    assert.equal(row.state, 'running');
    assert.equal(row.endpoint, 'llama-router');
    assert.equal(row.model, 'flash-next');
    assert.equal(row.account, 'owner');
    assert.deepEqual(row.agent_type_def, { name: 'tester', profile: 'code' });
    assert.deepEqual(row.template_def, { name: 'software' });
    assert.equal(row.started_at, T0 + 5);
    assert.equal(row.ended_at, null);
    assert.equal(store.attempts.get(other)?.n, 1);

    store.attempts.end(a1, { state: 'failed', outcome: 'gave-up' });
    const a2 = begin(7);
    assert.equal(store.attempts.get(a2)?.n, 2);
    assert.deepEqual(store.attempts.byTask(7).map((r: { id: number }) => r.id), [a1, a2]);
  });

  it('start refuses a second running attempt of the same task', () => {
    begin(7);
    assert.throws(() => begin(7));
  });

  it('end records the result once; ending again throws', () => {
    const a = begin(7);
    clock.advance(1000);
    store.attempts.end(a, {
      state: 'failed', outcome: 'gave-up', ended_by: 'fleetd', error_class: 'loop',
      failure: { kind: 'loop', detail: 'ngram' }, handoff: { note: 'tried x' }, active_ms: 900,
    });
    const row = store.attempts.get(a);
    assert.ok(row);
    assert.equal(row.state, 'failed');
    assert.equal(row.outcome, 'gave-up');
    assert.equal(row.ended_by, 'fleetd');
    assert.equal(row.error_class, 'loop');
    assert.deepEqual(row.failure, { kind: 'loop', detail: 'ngram' });
    assert.deepEqual(row.handoff, { note: 'tried x' });
    assert.equal(row.active_ms, 900);
    assert.equal(row.ended_at, T0 + 1000);
    assert.throws(() => store.attempts.end(a, { state: 'done' }));
  });

  it('failedCount counts only failed attempts (§0: parks and replacement sessions do not count)', () => {
    assert.equal(store.attempts.failedCount(7), 0);
    const a1 = begin(7);
    store.attempts.addSession(a1, { esa_job: 'job-1' });
    store.attempts.addSession(a1, { esa_job: 'job-2' });          // a replacement session
    assert.equal(store.attempts.failedCount(7), 0);
    store.attempts.end(a1, { state: 'failed' });
    const a2 = begin(7);
    store.attempts.end(a2, { state: 'cancelled' });
    const a3 = begin(7);
    store.attempts.end(a3, { state: 'failed' });
    const a4 = begin(7);                                         // still running
    store.attempts.end(begin(8), { state: 'failed' });           // another task
    assert.equal(store.attempts.failedCount(7), 2);
    store.attempts.end(a4, { state: 'done' });
    assert.equal(store.attempts.failedCount(7), 2);
  });

  it('addSession keeps the ESA job id per session under one attempt (§6 Replacement)', () => {
    const a = begin(7);
    const s1 = store.attempts.addSession(a, { esa_job: 'job-1', engine_session_id: 'e1', conversation_id: 'c1' });
    clock.advance(60_000);
    store.attempts.endSession(s1);
    const s2 = store.attempts.addSession(a, { esa_job: 'job-2', engine_session_id: 'e2' });
    const ss = store.attempts.sessions(a);
    assert.equal(ss.length, 2);
    assert.deepEqual(
      ss.map((s: { id: number; seq: number; esa_job: string | null; attempt: number }) => [s.id, s.seq, s.esa_job, s.attempt]),
      [[s1, 1, 'job-1', a], [s2, 2, 'job-2', a]],
    );
    assert.equal(ss[0]?.engine_session_id, 'e1');
    assert.equal(ss[0]?.conversation_id, 'c1');
    assert.equal(ss[0]?.ended_at, T0 + 60_000);
    assert.equal(ss[1]?.ended_at, null);
    assert.equal(ss[1]?.started_at, T0 + 60_000);
    // Still one attempt.
    assert.equal(store.attempts.byTask(7).length, 1);
    assert.equal(store.attempts.get(a)?.n, 1);
  });

  it('recordToolCall logs calls in order per attempt with their verdict', () => {
    const a = begin(7);
    const s = store.attempts.addSession(a, { esa_job: 'job-1' });
    store.attempts.recordToolCall({ attempt: a, session: s, tool: 'Read', input: { file_path: '/w/a.ts' }, verdict: 'allow' });
    store.attempts.recordToolCall({
      attempt: a, session: s, tool: 'Bash', input: { command: 'git push' }, verdict: 'deny',
      reason: 'git push is fleetd\'s', is_error: true,
    });
    store.attempts.recordToolCall({ attempt: begin(8), tool: 'Read', input: {}, verdict: 'allow' });
    const calls = store.attempts.toolCalls(a);
    assert.deepEqual(
      calls.map((c: { seq: number; tool: string; verdict: string; session: number | null }) => [c.seq, c.tool, c.verdict, c.session]),
      [[1, 'Read', 'allow', s], [2, 'Bash', 'deny', s]],
    );
    assert.deepEqual(calls[1]?.input, { command: 'git push' });
    assert.equal(calls[1]?.reason, 'git push is fleetd\'s');
    assert.equal(calls[1]?.is_error, true);
    assert.equal(calls[0]?.is_error, false);
  });
});

describe('tool_calls.rule (10a)', () => {
  it('recordToolCall stores it; absent is null; filling a result keeps it', () => {
    const a = begin(7);
    store.attempts.recordToolCall({ attempt: a, tool: 'Read', input: {}, verdict: 'allow' });
    store.attempts.recordToolCall({ attempt: a, tool: 'Bash', input: {}, verdict: 'allow', rule: 'ask.bash-grey', call_id: 'c-2' });
    store.attempts.recordToolCall({ attempt: a, tool: 'Bash', input: {}, verdict: 'deny', reason: 'no', rule: 'git.denied' });
    assert.deepEqual(store.attempts.toolCalls(a).map((c) => c.rule), [null, 'ask.bash-grey', 'git.denied']);
    assert.equal(store.attempts.fillToolResult(a, 'c-2', { result: 'ok', is_error: false, ended_at: T0 + 1 }), 1);
    assert.equal(store.attempts.toolCalls(a)[1]?.rule, 'ask.bash-grey');
    assert.deepEqual(store.attempts.toolCallsLatest(a, 1).map((c) => c.rule), ['git.denied']);
  });
});

describe('attempts: unknown ids, once-only, absent links', () => {
  it('endSession throws on an unknown session and the second time; the first ended_at stays', () => {
    const a = begin(7);
    const s = store.attempts.addSession(a, { esa_job: 'job-1' });
    assert.throws(() => store.attempts.endSession(s + 100), /unknown session/);
    clock.advance(10);
    store.attempts.endSession(s);
    clock.advance(10);
    assert.throws(() => store.attempts.endSession(s), /already ended/);
    assert.equal(store.attempts.sessions(a)[0]?.ended_at, T0 + 10);
  });

  it('an absent esa_job or session is stored as NULL and read back as null', () => {
    const a = begin(7);
    store.attempts.addSession(a, {});
    store.attempts.recordToolCall({ attempt: a, tool: 'Read', input: {}, verdict: 'allow' });
    assert.equal(store.attempts.sessions(a)[0]?.esa_job, null);
    assert.equal(store.attempts.toolCalls(a)[0]?.session, null);
    const raw = store.db.prepare('SELECT esa_job FROM sessions WHERE attempt = ?').get(a) as { esa_job: unknown };
    assert.equal(raw.esa_job, null);
  });
});
