// Sub-item 7c: active time and its budget (STEP-2-PLAN §3 7c, §6 G52; DESIGN §4 Escalation ("Active time is the
// time the endpoint spends serving the task's requests plus the task's own tool runs; waiting for a lease, swaps,
// holds and parks do not count"), §5; BUILD-STATUS G210–G218, G260–G267 (5b's attempt ledger)). The backend rows use
// test/esa/backend-rig.ts (real store, engine, gate and recorder; fake ESA).
//
// Seams:
//   src/watch/active-time.ts (`impl`, pure):
//     activeMsOf(rows: readonly Pick<LedgerRow, 'kind' | 'started_at' | 'ended_at'>[]): number
//     activeBudgetMs(task: { budget_active_ms: number | null }, type: Pick<AgentType, 'active_ms'>,
//       policy: Pick<PolicyConfig, 'defaults'>): number
//   LedgerRepo.activeMs(attempt) (5b's) becomes activeMsOf(forAttempt(attempt)): one measure everywhere (G325).
//   tasks.budget_active_ms is nullable, stored only when fleet_assign or create_task gave active_ms (G326; the engine,
//   templates/engine.ts assign, and the column's readers).
//   The trip, in EsaBackend (beside 7b's wiring, sharing its stop): after each model_request and tool_result event,
//   once the recorder has written its span, activeMsOf(the attempt's ledger rows) against activeBudgetMs(spec.task,
//   spec.type, config().policy). The row's active_ms is written where the row ends (the engine's end-attempt op,
//   AttemptRepo.end).
//   §2.7's `ActiveTime { feed(e); ms(attempt) }` is superseded by G210: the ledger, not the event stream, is read, so
//   a replacement launch of the same attempt (relay, outage, restart) keeps the time already spent.
//
// Rules pinned here:
//   A1 Active time is the measure of the union of the attempt's closed `request` and `tool` spans [started_at,
//      ended_at]: overlapping spans (parallel tool calls, a summarizer request inside a tool run) count once, never
//      summed. Every request purpose counts (G52). Open rows (ended_at null) and spans that end before they start
//      add nothing; every other kind (hold, park, lease-wait, summarized, spill-overflow, spill-too-large) neither
//      adds nor subtracts. Rows of every session of the attempt count. Order does not matter.
//   A2 What the ledger holds makes the exclusions: a tool span is pi's duration_ms, which excludes the policy
//      hook's wait (G210: pi 1.3.0; so a pending verdict adds nothing); a hold, a park and a lease wait are their own
//      kinds; a swap happens while the lease is waited for (§5: the lease request makes the router swap).
//   A3 The budget (G326 ruling): an explicit fleet_assign / create_task active_ms (the task's budget_active_ms, stored
//      only when given and inherited by the pipeline's nodes) > the agent type's active_ms > policy.json's
//      defaults.active_ms.
//   A4 Past the budget (strictly greater) the attempt is stopped as a loop trip is (7b L2, L3: stopping, esa.stop
//      'model') and fails once with { kind: 'attempt-failed', failure: 'active-time', handoff: <the stop's> }.
//   A5 When the attempts row ends, by any path, attempts.active_ms is A1's measure of its ledger rows.
//   A6 The time already spent stays the attempt's: a relay (a new session) and a replacement launch (a new job, the
//      same attempts row) add to it. A trip while stopping (a loop, a second overrun) makes no second stop or failure.
//
// Left open: a tool run still in flight is not counted until its result (a hung tool is bounded by its own
// timeout); a swap inside a request span (the router loading after the grant) would count, and the ledger has no
// swap rows; a span recorded after the row ended (a stale job's late result) is not added to active_ms.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JobEvent, LeaseEvent } from 'external-subagents/core';
import { activeBudgetMs, activeMsOf } from '../../src/watch/active-time.ts';
import { LedgerRepo, type LedgerKind } from '../../src/store/ledger.ts';
import type { LaunchSpec } from '../../src/backends/types.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { replacementFor } from '../../src/esa/replace.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskId } from '../../src/domain.ts';
import { MODEL, launchTests, plain, rig, settle, testsSpec, type Launched, type Rig } from '../esa/backend-rig.ts';
import { cardAt, latest, run } from '../templates/harness-4d.ts';

type Row = { kind: LedgerKind; started_at: number; ended_at: number | null };
const span = (kind: LedgerKind, a: number, b: number | null): Row => ({ kind, started_at: a, ended_at: b });
const req = (a: number, b: number | null) => span('request', a, b);
const tool = (a: number, b: number | null) => span('tool', a, b);

describe('activeMsOf: the union of closed request and tool spans (A1)', () => {
  const rows: [string, Row[], number][] = [
    ['nothing', [], 0],
    ['one request', [req(0, 100)], 100],
    ['a request, then its tool run', [req(0, 100), tool(100, 150)], 150],
    ['gaps between spans are not active', [req(0, 10), tool(20, 30), req(50, 60)], 30],
    ['parallel tool runs are merged, not summed (120, not 220)', [tool(0, 100), tool(50, 120)], 120],
    ['a run inside another counts once', [tool(0, 100), tool(10, 20)], 100],
    ['identical spans count once', [tool(0, 100), tool(0, 100)], 100],
    ['a summarizer request inside a tool run counts once', [tool(0, 100), req(50, 80)], 100],
    ['three overlapping in a chain', [tool(0, 50), tool(40, 90), tool(80, 130), req(200, 210)], 140],
    ['touching spans join without overlap', [req(0, 50), tool(50, 100)], 100],
    ['open rows add nothing', [req(0, null), tool(10, null), req(100, 110)], 10],
    ['a span that ends before it starts adds nothing', [tool(100, 90), req(0, 10)], 10],
    ['holds, parks, lease waits and instants neither add nor subtract',
      [span('hold', 0, 1000), req(100, 200), span('park', 150, 5000), span('lease-wait', 0, 10_000),
        span('summarized', 300, 300), span('spill-overflow', 400, 400), span('spill-too-large', 500, 500), tool(6000, 6010)], 110],
    ['order does not matter', [tool(80, 130), req(200, 210), tool(0, 50), tool(40, 90)], 140],
  ];
  for (const [name, rs, ms] of rows) it(name, () => assert.equal(activeMsOf(rs), ms));
});

describe('activeBudgetMs: explicit > the type\'s > policy.json\'s (A3, G326)', () => {
  const policy = { defaults: { active_ms: 2_700_000 } };
  const rows: [string, number | null, number | undefined, number][] = [
    ['an explicit budget wins over the type\'s', 60_000, 1000, 60_000],
    ['an explicit budget wins over the type\'s, larger too', 5_000_000, 1000, 5_000_000],
    ['without one, the type\'s', null, 1000, 1000],
    ['without either, policy.json\'s', null, undefined, 2_700_000],
    ['an explicit budget with no type budget', 60_000, undefined, 60_000],
  ];
  for (const [name, task, type, want] of rows) {
    it(name, () => assert.equal(activeBudgetMs({ budget_active_ms: task }, type === undefined ? {} : { active_ms: type }, policy), want));
  }

  it('the engine stores a budget only when the request gave one, and the pipeline\'s nodes inherit it', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    assert.equal(spec.task.budget_active_ms, null, 'no active_ms in the assign: nothing stored');
    assert.equal(spec.type.active_ms, undefined, 'harness: the basic tree\'s test-writer');
    assert.equal(activeBudgetMs(spec.task, spec.type, r.h.cfg.policy), r.h.cfg.policy.defaults.active_ms);
    const given = await cardAt(r.h, 'tests', {}, { active_ms: 123_456 });
    assert.equal(latest(r.h.store, given, 'tests').budget_active_ms, 123_456);
  });
});

// ---- the backend: the trip (A4) and the row's active_ms (A5) ----

const T = Date.parse('2026-10-28T13:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
/** One JobEvent at an exact time (the fake's own driver ticks 1 ms per event). */
const at = (r: Rig, job: string, ms: number, body: Record<string, unknown> & { type: string }): void => {
  r.esa.emit('event', { job, session: 1, at: iso(ms), ...body } as JobEvent);
};
const request = (r: Rig, job: string, start: number, ms: number, purpose = 'worker'): void =>
  at(r, job, start + ms, { type: 'model_request', purpose, path: '/v1/chat/completions', status: 200, started_at: iso(start), duration_ms: ms, ttfb_ms: null });
/** A call through the gate (allowed), its result at `end` with pi's duration_ms. */
async function toolRun(r: Rig, job: string, callId: string, end: number, ms: number): Promise<void> {
  const c = r.esa.call(job, 'read', { path: `src/${callId}.ts` }, callId);
  assert.equal(await c.verdict, 'allow');
  at(r, job, end, { type: 'tool_result', tool: 'read', call_id: callId, result: { content: [] }, is_error: false, duration_ms: ms });
}
const failures = (r: Rig, task: TaskId): EngineEvent[] =>
  r.handled.filter((e) => e.kind === 'attempt-failed' && e.task === task).map((e) => plain(e));
const stops = (r: Rig) => r.esa.calls.filter((c) => c.m === 'stop');

/** Launch the tests task with these budgets; `task` is written to the row (null: none given). */
async function withBudget(o: { type?: number; task?: number | null; policy?: number }): Promise<{ r: Rig; l: Launched }> {
  const r = rig();
  const { spec } = await testsSpec(r);
  r.h.store.tasks.update(spec.task.id, { budget_active_ms: o.task ?? null } as unknown as Partial<TaskRow>);
  if (o.policy !== undefined) r.h.cfg.policy.defaults.active_ms = o.policy;
  const task = r.h.store.tasks.get(spec.task.id)!;
  const type = o.type === undefined ? spec.type : { ...spec.type, active_ms: o.type };
  r.handled.splice(0);
  const handle = await r.backend.launch({ ...spec, task, type });
  const delegated = r.esa.delegated.at(-1)!;
  return { r, l: { cardRoot: spec.task.root, task, attemptId: spec.attemptId, spec: { ...spec, task, type }, handle, job: delegated.job, delegated } };
}

/** esa.stop held until release(); records the call as the fake does. */
function holdStop(r: Rig): { release: () => Promise<void> } {
  let open!: () => void;
  const gate = new Promise<void>((res) => { open = res; });
  r.esa.stop = async (id: string, opts?: { handoff?: 'model' | 'file' }) => {
    r.esa.calls.push({ m: 'stop', id, opts });
    await gate;
    return { job: id, handoff: 'the held handoff', snapshot: r.esa.snap(id, 'stopped') };
  };
  return { release: async () => { open(); await settle(); } };
}
const reasonOf = (v: unknown): string =>
  (typeof v === 'object' && v !== null && (v as { deny?: unknown }).deny === true ? String((v as { reason?: unknown }).reason) : '');

describe('past the budget the attempt fails active-time (A4, A5)', () => {
  it('A4: at the budget nothing; past it one stop "model" and one attempt failure with the stop\'s handoff', async () => {
    const { r, l } = await withBudget({ type: 50 });
    request(r, l.job, T, 30);
    await toolRun(r, l.job, 'a', T + 50, 20);
    await settle();
    assert.equal(stops(r).length, 0, '50 ms is not past 50');
    assert.deepEqual(failures(r, l.task.id), []);
    request(r, l.job, T + 60, 1);
    await settle();
    assert.deepEqual(stops(r), [{ m: 'stop', id: l.job, opts: { handoff: 'model' } }]);
    assert.deepEqual(failures(r, l.task.id),
      [{ kind: 'attempt-failed', task: l.task.id, failure: 'active-time', handoff: 'the stop handoff' }]);
    const row = r.h.store.attempts.get(l.attemptId);
    assert.equal(row?.state, 'failed');
    assert.equal(row?.failure, 'active-time');
    assert.equal(row?.active_ms, 51, 'A5');
    request(r, l.job, T + 100, 500);
    await settle();
    assert.equal(failures(r, l.task.id).length, 1, 'once');
    assert.equal(stops(r).length, 1);
  });

  it('A1, A5: parallel tool runs are merged: 41 ms, not 80, stays under 50; the row ends with 41', async () => {
    const { r, l } = await withBudget({ type: 50 });
    const a = r.esa.call(l.job, 'read', { path: 'src/p.ts' }, 'c-p');
    const b = r.esa.call(l.job, 'read', { path: 'src/q.ts' }, 'c-q');
    assert.equal(await a.verdict, 'allow');
    assert.equal(await b.verdict, 'allow');
    at(r, l.job, T + 40, { type: 'tool_result', tool: 'read', call_id: 'c-p', result: { content: [] }, is_error: false, duration_ms: 40 });
    at(r, l.job, T + 41, { type: 'tool_result', tool: 'read', call_id: 'c-q', result: { content: [] }, is_error: false, duration_ms: 40 });
    await settle();
    assert.equal(stops(r).length, 0);
    assert.deepEqual(failures(r, l.task.id), []);
    r.esa.end(l.job, 'done', { ended_by: 'no_result', handoff: 'h' });
    await settle();
    const row = r.h.store.attempts.get(l.attemptId);
    assert.equal(row?.failure, 'no_result', 'harness: the ending failed the attempt');
    assert.equal(row?.active_ms, 41, 'A5: the union, at an ending that is not the trip');
    const ledger = new LedgerRepo(r.h.store);
    assert.equal(ledger.activeMs(l.attemptId), activeMsOf(ledger.forAttempt(l.attemptId)), 'G325: one measure');
    assert.equal(ledger.activeMs(l.attemptId), 41);
  });

  it('A2: holds, parks, lease waits and a pending verdict add nothing', async () => {
    const { r, l } = await withBudget({ type: 50 });
    const H = 3_600_000;
    at(r, l.job, T, { type: 'hold', keep_lease: false });
    at(r, l.job, T + 1, { type: 'held', keep_lease: false });
    at(r, l.job, T + H, { type: 'hold_released' });
    at(r, l.job, T + H + 1, { type: 'policy_parked', tool: 'bash', call_id: 'c-park' });
    at(r, l.job, T + 2 * H, { type: 'policy_verdict', tool: 'bash', call_id: 'c-park', allow: false, reason: 'denied by the owner' });
    r.pool.emit('waiting', MODEL, { type: 'waiting', position: 2 } as LeaseEvent);
    r.h.clock.advance(H);
    r.pool.emit('granted', MODEL);
    await toolRun(r, l.job, 'slow', T + 4 * H, 5);   // its verdict waited hours; pi's duration_ms is the run's 5 ms
    request(r, l.job, T + 4 * H + 10, 10);
    await settle();
    assert.equal(stops(r).length, 0, 'hours of holds, parks, waits and a pending verdict: 15 ms active');
    assert.deepEqual(failures(r, l.task.id), []);
    r.esa.end(l.job, 'done', { ended_by: 'no_result', handoff: 'h' });
    await settle();
    assert.equal(r.h.store.attempts.get(l.attemptId)?.active_ms, 15);
  });

  it('A3: the explicit budget, else the type\'s, else policy.json\'s (G326)', async () => {
    const rows: [string, { type?: number; task?: number | null; policy?: number }, boolean][] = [
      ['explicit 50 over the type\'s 1000: trips', { task: 50, type: 1000 }, true],
      ['explicit 1000 over the type\'s 50: does not', { task: 1000, type: 50 }, false],
      ['no explicit, the type\'s 50: trips', { task: null, type: 50, policy: 1000 }, true],
      ['no explicit, the type\'s 1000 over policy\'s 50: does not', { task: null, type: 1000, policy: 50 }, false],
      ['neither, policy.json\'s 50: trips', { task: null, policy: 50 }, true],
    ];
    for (const [name, o, trips] of rows) {
      const { r, l } = await withBudget(o);
      request(r, l.job, T, 51);
      await settle();
      assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), trips ? ['active-time'] : [], name);
    }
  });

  it('A6: a relay keeps the time spent: 30 in session 1, 30 in session 2 is 60, past 50', async () => {
    const { r, l } = await withBudget({ type: 50 });
    request(r, l.job, T, 30);
    await settle();
    at(r, l.job, T + 100, { type: 'session_start', conversation_id: 'cv-relay' });
    r.esa.emit('event', { job: l.job, session: 2, at: iso(T + 230), type: 'model_request', purpose: 'worker',
      path: '/v1/chat/completions', status: 200, started_at: iso(T + 200), duration_ms: 30, ttfb_ms: null } as JobEvent);
    await settle();
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['active-time']);
  });

  it('A6: a replacement launch keeps the time spent: 30 before the outage, 30 after is 60, past 50', async () => {
    const { r, l } = await withBudget({ type: 50 });
    request(r, l.job, T, 30);
    await settle();
    r.esa.end(l.job, 'failed', { ended_by: 'error', error: { class: 'router', message: 'router unreachable' }, handoff: 'h-outage' });
    await settle();
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'running', 'harness: an outage keeps the row');
    assert.deepEqual(await run(r.h, l.task.id), { attempt: l.spec.attemptN, replacement: true }, 'harness: a replacement claim');
    const f = replacementFor(r.h.store, l.task.id);
    const spec: LaunchSpec = { ...l.spec, task: r.h.store.tasks.get(l.task.id)!, attemptId: f.attemptId, attemptN: f.attemptN,
      replacement: true, ...(f.handoff !== undefined ? { handoff: f.handoff } : {}) };
    const before = r.esa.delegated.length;
    await r.backend.launch(spec);
    const job = r.esa.delegated[before]!.job;
    request(r, job, T + 1000, 30);
    await settle();
    assert.deepEqual(stops(r).map((c) => c.id), [job], 'the replacement job is stopped');
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['active-time']);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.active_ms, 60, 'A5 over both jobs');
  });

  it('A6: after the trip a read is denied; a loop trip and a second overrun while stopping add no stop or failure', async () => {
    const { r, l } = await withBudget({ type: 50 });
    const stop = holdStop(r);
    request(r, l.job, T, 51);
    await settle();
    assert.equal(stops(r).length, 1);
    assert.match(reasonOf(await r.esa.run(l.job, 'read', { path: 'src/a.ts' })), /only fleet_handoff is allowed/);
    for (let i = 0; i < 3; i++) await r.esa.run(l.job, 'read', { path: 'src/a.ts' });   // three alike: the sequence rule
    request(r, l.job, T + 100, 500);
    await settle();
    assert.equal(stops(r).length, 1, 'one stop');
    assert.deepEqual(failures(r, l.task.id), [], 'none before the stop returns');
    await stop.release();
    assert.deepEqual(failures(r, l.task.id),
      [{ kind: 'attempt-failed', task: l.task.id, failure: 'active-time', handoff: 'the held handoff' }]);
  });

  it('A5: the row ends with its active time also when a handoff ends it', async () => {
    const r = rig();
    const l = await launchTests(r);
    request(r, l.job, T, 70);
    await toolRun(r, l.job, 'h', T + 100, 30);
    const handoffArgs = { outcome: 'done', summary: 'Tests written.', citations: [{ header: 'the tests', citations: [{ path: 'src/a.ts', lines: [[1, 2]] }] }] };
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', handoffArgs), 'allow');
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_handoff', result: handoffArgs });
    await settle();
    const row = r.h.store.attempts.get(l.attemptId);
    assert.equal(row?.state, 'done', 'harness: the handoff ended the row');
    assert.equal(row?.active_ms, 70 + 30 + 5, 'A1: the request, the read and the fleet_handoff call\'s 5 ms (the fake\'s duration)');
    assert.equal(latest(r.h.store, l.cardRoot, 'tests').id, l.task.id, 'harness: the same tests task');
  });
});
