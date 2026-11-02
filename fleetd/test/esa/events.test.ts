// Sub-item 5b: the event recorder (STEP-2-PLAN §2.1, §3 1c (built), 5b; read by 7b, 7c and 8b; DESIGN §0 attempt,
// session, hold, park, lease; §2a X2, X11, X12, R7, R14; §4 Escalation (active time), Loop detection; §5
// Conversation id, Leases, Swap log; §6 audit trail; §7; §8; BUILD-STATUS G52, G180, G184). Files: this (the
// recorder alone and through 1c's rig, test/esa/backend-rig.ts), test/store/manifests.test.ts (ManifestRepo),
// test/integration/esa-events.int.test.ts (R9, R12, R16 and the recorder against real ESA and pi).
//
// Seams ("+" = beyond the plan's 5b file list; G210 ledger, G211 call_id, G212 backend wiring):
//   src/esa/events.ts gains
//     export interface RecordCtx { attemptId: number; task: TaskId; model: string; artifactDir: string }
//     export class EventRecorder {
//       constructor(d: { store: Store });
//       begin(ctx: RecordCtx, at: number): void;            // the attempt is live (launch, before its delegate)
//       record(attemptId: number, ev: JobEvent): void;       // each JobEvent of its job, in order; never throws
//       lease(model: string, ev: LeaseEvent, at: number): void;   // the pool's facts (ESA emits none per job)
//       end(attemptId: number, at: number): void;            // over for fleetd: the ending, a retire, a failed launch
//     }
//   + src/store/ledger.ts and store migration 6 (test/store/schema.test.ts pins it; renumber if another lands
//     first): table attempt_ledger (id, attempt, session, kind, started_at, ended_at, call_id, detail JSON), indexed
//     on (attempt) and, for overlapping(), (kind, started_at); tool_calls gains call_id TEXT, indexed (attempt, call_id).
//       export type LedgerKind = 'request' | 'tool' | 'park' | 'hold' | 'lease-wait' | 'summarized' | 'spill-overflow';
//       export interface LedgerRow { id: number; attempt: number; session: number | null; kind: LedgerKind;
//         started_at: number; ended_at: number | null; call_id: string | null; detail: Record<string, unknown> }
//       export class LedgerRepo { constructor(store: Store);
//         add(r: { attempt: number; session?: number | null; kind: LedgerKind; started_at: number;
//           ended_at?: number | null; call_id?: string | null; detail?: Record<string, unknown> }): number;
//         forAttempt(attempt: number, kinds?: LedgerKind[]): LedgerRow[];          // by started_at, then id
//         activeMs(attempt: number): number;
//         overlapping(from: number, to: number, kinds: LedgerKind[]): LedgerRow[]; } // by attempt, started_at, id
//     Its other writers (open, close) are the implementer's.
//   + src/policy/gate.ts: check(ref, call, { signal, callId? }) writes callId into its tool_calls row. G184 needs
//     the key: the gate writes the row when the check settles, and a parallel batch settles in any order. AttemptRepo
//     gains call_id on NewToolCall/ToolCallRow and a method filling the result columns by (attempt, call_id).
//   + src/esa/backend.ts (before 7b's wiring): one EventRecorder from d.store; begin at launch (clock.now()); record
//     for every event of a bound attempt (replayed early ones included); lease for the pool's waiting, granted,
//     released, lost (clock.now()); end at the ending, a retire and a failed launch; call.call_id to gate.check. Its
//     own session_start addSession moves into the recorder (still one row: 1c's E1 holds).
//   A prototype of this seam (outside the checkout) passed this file, manifests.test.ts, schema.test.ts, the
//   integration file and 1c's tests unchanged.
//
// The ledger (R7): one row per span of an attempt. Times are ESA's (an event's `at`, a request's started_at); the
// pool's are fleetd's clock (both wall time in production). ended_at null = open.
//   request         [started_at, started_at + duration_ms]   detail { purpose, status, conversation_id }
//   tool            [at(result) − duration_ms, at(result)]   call_id, detail { tool }; none without duration_ms
//   park            [at(policy_parked), at(verdict | withdrawn)]   call_id, detail { tool, outcome: allow | deny |
//                   withdrawn, reason | why }
//   hold            [at(hold), at(hold_released)]   detail { keep_lease, held_at }
//   lease-wait      [model waiting (or the attempt becomes eligible while it waits), granted | released | lost |
//                   the attempt's hold or park opening | end]   detail { model, position, closed_by }
//   summarized, spill-overflow   instants (ended_at = started_at): { passes, input_tokens, path }, { path }
// 7c: active ms = activeMs(attempt) = Σ(ended_at − started_at) over closed request and tool rows of every purpose
// (G52). ActiveTime.feed sums the same WorkerEvents live and seeds from activeMs after a restart or for a
// replacement of the same attempt; at the end it writes attempts.active_ms. Nothing is subtracted: pi times only
// tool.execute (pi-agent-core 1.3.0 dist/agent-loop.js executePreparedToolCall starts its clock after
// beforeToolCall, where ESA's hook waits), so a pending verdict, a park or a hold is outside every tool span, and a
// blocked call has no duration_ms and no span (G214). Swap log (0c's setSwapAttempts, from 8b): held = the attempts
// of overlapping(swap.started_at, swap.ended_at ?? now, ['hold']), waiting = those of ['lease-wait'].
//
// Rules:
//   S1 session_start → a sessions row (esa_job, conversation_id, seq); a relay is a new row, new id, same attempt
//      (X11); a repeated session_start for one (job, session) adds none. S2 session_end sets that row's ended_at; a
//      second one is harmless; end() ends any still open. S3 a session_start gives the new row to the attempt's
//      manifests with no session (the first turn went with the delegate; ManifestRepo.attachSession).
//   T1 tool_result fills the gate's row of (attempt, call_id): result as given, is_error, ended_at = at(result),
//      session = the sessions row of (job, ev.session); no second row; a parallel batch's results in any order map
//      to their own rows. T2 a result with no gate row (pi refused it before the hook: spill overflow, unknown tool)
//      → one row, verdict 'engine', the tool_call's input, call_id. T3 the gate's row carries the call_id.
//   L1–L6 the ledger rows above (policy_check, text and thinking write none); each row's session the sessions row.
//   L5 lease-wait (G213): an attempt on the model with no open hold or park is eligible; it waits from the model's
//      `waiting`, or from begin / hold_released / the park's end while the model waits, until granted, released or
//      lost (closed_by that event's type), or until its own hold or policy_parked opens (closed_by 'hold' | 'park'),
//      so a wait never overlaps the attempt's hold or park span; one open wait per attempt; other models untouched.
//   L7 end() closes every open row (detail.closed_by 'end'), a lease wait included; record after end, or for an
//      attempt never begun, writes nothing; nothing throws out of record. L8 a second job of the same attempt (a
//      replacement, 5a) is new sessions rows, keyed by (job, session), also while the first is live; after end(), a
//      new begin() of the same attempt records again. W5 the backend's retire and failed launch end() the attempt.
//   A1 spilled → an artifacts row (task, name = the basename, path, kind 'spill', bytes, sha256 of the file); none
//      for a path outside the attempt's artifact dir, a symlink, a FIFO (never blocking) or a missing file.
//   A2 activeMs, A3 overlapping: as above; an open row overlaps everything after its start.
//   R14 summarize and rewrite requests are ledger rows like the worker's; the recorder adds no text or thinking
//      WorkerEvent for them or for `summarized`, so the loop detector's n-gram text never holds the summarizer's.
//
// Left open: a cap on tool_calls.result (a spilled result is already the stub); tool_calls.started_at is the gate's
// settle time, not the call's (a parked call's row starts at its verdict; the park span covers the gap; G215); a
// replacement's own numbering of its sessions (5a; here only (job, session) keys);
// a question's wait (waiting_input is a snapshot, not an event: 8b's); closing open rows at startup (8b, with G59);
// a `summarized` WorkerEvent; 7b's no-progress check must skip kind 'spill' artifacts (G216).
//
// Until EventRecorder, src/store/ledger.ts and src/store/manifests.ts exist this fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { JobEvent, LeaseEvent } from 'external-subagents/core';
import { EventRecorder, type RecordCtx } from '../../src/esa/events.ts';
import { LedgerRepo, type LedgerKind, type LedgerRow } from '../../src/store/ledger.ts';
import { ManifestRepo } from '../../src/store/manifests.ts';
import { granted, lost, released, waiting } from '../helpers/fake-shared-lease.ts';
import { ARTIFACT_MAX_BYTES } from '../../src/ports/artifacts.ts';
import { askParentToGroups } from '../../src/esa/questions.ts';
import { FILE, MODEL, launchTests, rig, settle, testsSpec, type Rig } from './backend-rig.ts';

const T = Date.parse('2026-10-28T09:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const JOB = 'j-rec';
type Body = Record<string, unknown> & { type: string };
const je = (at: number, b: Body, session = 1, job = JOB): JobEvent => ({ job, session, at: iso(at), ...b }) as JobEvent;

interface W { r: Rig; rec: EventRecorder; ledger: LedgerRepo; ctx: RecordCtx; feed: (at: number, b: Body, s?: number) => void }

/** A fresh attempt of a tests task (no launch), begun at T on MODEL with its own recorder. */
async function direct(r: Rig = rig(), model = MODEL, at = T, rec?: EventRecorder): Promise<W> {
  const { spec } = await testsSpec(r);
  const recorder = rec ?? new EventRecorder({ store: r.h.store });
  const ctx: RecordCtx = { attemptId: spec.attemptId, task: spec.task.id, model, artifactDir: r.dirs.artifacts };
  recorder.begin(ctx, at);
  return { r, rec: recorder, ledger: new LedgerRepo(r.h.store), ctx, feed: (t, b, s = 1) => recorder.record(ctx.attemptId, je(t, b, s)) };
}

type Span = [LedgerKind, number, number | null, string | null];
const spans = (l: LedgerRepo, attempt: number, kinds?: LedgerKind[]): Span[] =>
  l.forAttempt(attempt, kinds).map((x: LedgerRow): Span => [x.kind, x.started_at, x.ended_at, x.call_id]);
function has(o: Record<string, unknown> | undefined, sub: Record<string, unknown>, what: string): void {
  for (const [k, v] of Object.entries(sub)) assert.deepEqual(o?.[k], v, `${what}: detail.${k}`);
}
const callIds = (r: Rig, attempt: number) =>
  (r.h.store.db.prepare('SELECT call_id FROM tool_calls WHERE attempt = ? ORDER BY seq').all(attempt) as { call_id: string | null }[]).map((x) => x.call_id);
const req = (purpose: string, start: number, ms: number, status = 200, conversation = 'c-1'): Body =>
  ({ type: 'model_request', purpose, path: '/v1/chat/completions', status, started_at: iso(start), duration_ms: ms, ttfb_ms: 3, conversation_id: conversation });

type Want = [LedgerKind, number, number | null, string | null, Record<string, unknown>?];
const LEDGER: { rule: string; kinds: LedgerKind[]; steps: [number, Body][]; want: Want[] }[] = [
  { rule: 'L1 requests of every purpose: [started_at, + duration_ms]', kinds: ['request'], steps: [
    [T + 100, req('worker', T + 10, 80)], [T + 300, req('summarize', T + 200, 90, 200, 'c-sum')], [T + 400, req('rewrite', T + 350, 40, 500)]],
  want: [['request', T + 10, T + 90, null, { purpose: 'worker', status: 200, conversation_id: 'c-1' }],
    ['request', T + 200, T + 290, null, { purpose: 'summarize', conversation_id: 'c-sum' }],
    ['request', T + 350, T + 390, null, { purpose: 'rewrite', status: 500 }]] },
  { rule: 'L2 a tool span ends at its result and lasts duration_ms; none without one', kinds: ['tool'], steps: [
    [T + 1, { type: 'tool_call', tool: 'bash', call_id: 'a', input: { command: 'ls' } }],
    [T + 50, { type: 'tool_result', tool: 'bash', call_id: 'a', result: {}, is_error: false, duration_ms: 30 }],
    [T + 60, { type: 'tool_call', tool: 'bash', call_id: 'b', input: { command: 'rm -rf /' } }],
    [T + 61, { type: 'tool_result', tool: 'bash', call_id: 'b', result: {}, is_error: true }]],
  want: [['tool', T + 20, T + 50, 'a', { tool: 'bash' }]] },
  { rule: 'L3 hold to hold_released, held_at from held; a second hold and a stray release add nothing', kinds: ['hold'], steps: [
    [T + 10, { type: 'hold', keep_lease: false }], [T + 20, { type: 'held', keep_lease: false }], [T + 25, { type: 'hold', keep_lease: true }],
    [T + 40, { type: 'hold_released' }], [T + 45, { type: 'hold_released' }], [T + 50, { type: 'hold', keep_lease: true }]],
  want: [['hold', T + 10, T + 40, null, { keep_lease: false, held_at: T + 20 }], ['hold', T + 50, null, null, { keep_lease: true }]] },
  { rule: 'L4 park from policy_parked to its verdict or withdrawal; an unparked verdict and policy_check add nothing', kinds: ['park'], steps: [
    [T + 1, { type: 'policy_check', tool: 'bash', call_id: 'c1', input: {} }], [T + 30, { type: 'policy_parked', tool: 'bash', call_id: 'c1' }],
    [T + 90, { type: 'policy_verdict', tool: 'bash', call_id: 'c1', allow: true }],
    [T + 100, { type: 'policy_parked', tool: 'bash', call_id: 'c2' }], [T + 120, { type: 'policy_verdict', tool: 'bash', call_id: 'c2', allow: false, reason: 'no' }],
    [T + 130, { type: 'policy_parked', tool: 'write', call_id: 'c3' }], [T + 150, { type: 'policy_withdrawn', tool: 'write', call_id: 'c3', why: 'the call was aborted' }],
    [T + 160, { type: 'policy_check', tool: 'read', call_id: 'c4', input: {} }], [T + 161, { type: 'policy_verdict', tool: 'read', call_id: 'c4', allow: true }]],
  want: [['park', T + 30, T + 90, 'c1', { tool: 'bash', outcome: 'allow' }], ['park', T + 100, T + 120, 'c2', { outcome: 'deny', reason: 'no' }],
    ['park', T + 130, T + 150, 'c3', { tool: 'write', outcome: 'withdrawn', why: 'the call was aborted' }]] },
  { rule: 'L6 summarized and spill_overflow as instants; text and thinking write nothing', kinds: [], steps: [
    [T + 5, { type: 'text', delta: 'hello' }], [T + 6, { type: 'thinking', delta: 'hm' }],
    [T + 10, { type: 'summarized', passes: 2, input_tokens: 9000, path: '/esa/jobs/x/HANDOFF.md' }], [T + 20, { type: 'spill_overflow', path: '/t/a/read-x.txt' }]],
  want: [['summarized', T + 10, T + 10, null, { passes: 2, input_tokens: 9000, path: '/esa/jobs/x/HANDOFF.md' }],
    ['spill-overflow', T + 20, T + 20, null, { path: '/t/a/read-x.txt' }]] },
];

describe('the recorder alone (S, T2, L, A1, V)', () => {
  for (const c of LEDGER) {
    it(c.rule, async () => {
      const w = await direct();
      w.feed(T, { type: 'session_start', conversation_id: 'c-1' });
      for (const [at, b] of c.steps) w.feed(at, b);
      const rows = w.ledger.forAttempt(w.ctx.attemptId, c.kinds.length ? c.kinds : undefined);
      assert.deepEqual(rows.map((x: LedgerRow) => [x.kind, x.started_at, x.ended_at, x.call_id]), c.want.map((x) => x.slice(0, 4)));
      const s1 = w.r.h.store.attempts.sessions(w.ctx.attemptId)[0]!.id;
      c.want.forEach((x, i) => { has(rows[i]!.detail, x[4] ?? {}, `${x[0]} ${i}`); assert.equal(rows[i]!.session, s1); });
    });
  }

  it('S1–S3: a row per session, a relay a new id, duplicates none, ends recorded, manifests attached', async () => {
    const w = await direct();
    const repo = new ManifestRepo(w.r.h.store);
    const m1 = repo.record({ task: w.ctx.task, attempt: w.ctx.attemptId, groups: [] });
    w.feed(T + 1, { type: 'session_start', conversation_id: 'c-1' });
    w.feed(T + 2, { type: 'session_start', conversation_id: 'c-1' });
    w.feed(T + 3, { type: 'session_end', how: 'relay' });
    w.feed(T + 4, { type: 'session_end', how: 'relay' });
    const m2 = repo.record({ task: w.ctx.task, attempt: w.ctx.attemptId, groups: [] });
    w.feed(T + 5, { type: 'session_start', conversation_id: 'c-2' }, 2);
    w.feed(T + 9, req('worker', T + 6, 2, 200, 'c-2'), 2);
    const s = w.r.h.store.attempts.sessions(w.ctx.attemptId);
    assert.deepEqual(s.map((x) => [x.seq, x.esa_job, x.conversation_id]), [[1, JOB, 'c-1'], [2, JOB, 'c-2']]);
    assert.notEqual(s[0]!.ended_at, null);
    assert.equal(s[1]!.ended_at, null);
    assert.deepEqual([repo.get(m1)?.session, repo.get(m2)?.session], [s[0]!.id, s[1]!.id]);
    assert.equal(w.ledger.forAttempt(w.ctx.attemptId, ['request'])[0]?.session, s[1]!.id);
    w.rec.end(w.ctx.attemptId, T + 20);
    assert.notEqual(w.r.h.store.attempts.sessions(w.ctx.attemptId)[1]!.ended_at, null, 'end() ends an open session');
  });

  it('T2: a result with no gate row (refused before the hook) is one row, verdict engine, with the call\'s input', async () => {
    const w = await direct();
    w.feed(T, { type: 'session_start', conversation_id: 'c-1' });
    w.feed(T + 1, { type: 'tool_call', tool: 'read', call_id: 'r1', input: { path: '/t/a/read-x.txt' } });
    w.feed(T + 2, { type: 'tool_result', tool: 'read', call_id: 'r1', result: { content: [{ type: 'text', text: 'overflow' }] }, is_error: true });
    const rows = w.r.h.store.attempts.toolCalls(w.ctx.attemptId);
    assert.deepEqual(rows.map((x) => [x.tool, x.verdict, x.input, x.result, x.is_error, x.ended_at, x.session]),
      [['read', 'engine', { path: '/t/a/read-x.txt' }, { content: [{ type: 'text', text: 'overflow' }] }, true, T + 2,
        w.r.h.store.attempts.sessions(w.ctx.attemptId)[0]!.id]]);
    assert.equal(rows[0]!.rule, null, "10a: fleetd's policy did not decide it; the verdict counts it");
    assert.deepEqual(callIds(w.r, w.ctx.attemptId), ['r1']);
  });

  it('L5: a wait [10, 40] around a hold [20, 30] is two waits, closed_by hold, then granted; never overlapping', async () => {
    const w = await direct();
    w.rec.lease(MODEL, waiting(MODEL, 1), T + 10);
    w.feed(T + 20, { type: 'hold', keep_lease: false });
    w.feed(T + 30, { type: 'hold_released' });
    w.rec.lease(MODEL, granted(MODEL), T + 40);
    const rows = w.ledger.forAttempt(w.ctx.attemptId, ['lease-wait', 'hold']);
    assert.deepEqual(rows.map((x: LedgerRow) => [x.kind, x.started_at, x.ended_at]),
      [['lease-wait', T + 10, T + 20], ['hold', T + 20, T + 30], ['lease-wait', T + 30, T + 40]]);
    has(rows[0]!.detail, { closed_by: 'hold' }, 'the first wait');
    has(rows[2]!.detail, { closed_by: 'granted' }, 'the second wait');
  });

  it('L5: lease waits for each eligible attempt on the model, from waiting or eligibility, closed by the lease or its own hold or park', async () => {
    const r = rig();
    const a = await direct(r);
    const b = await direct(r, MODEL, T, a.rec);
    const c = await direct(r, 'Other-Model', T, a.rec);
    const lease = (ev: LeaseEvent, at: number) => a.rec.lease(MODEL, ev, at);
    a.feed(T + 5, { type: 'hold', keep_lease: false });
    lease(waiting(MODEL, 3), T + 10);
    lease(waiting(MODEL, 2), T + 15);
    a.feed(T + 20, { type: 'hold_released' });
    b.feed(T + 22, { type: 'hold', keep_lease: true });
    b.feed(T + 24, { type: 'hold_released' });
    const d = await direct(r, MODEL, T + 25, a.rec);
    lease(granted(MODEL), T + 30);
    lease(waiting(MODEL, 1), T + 40);
    lease(released(MODEL), T + 45);
    b.feed(T + 46, { type: 'policy_parked', tool: 'bash', call_id: 'p' });
    lease(waiting(MODEL, 1), T + 50);
    d.feed(T + 51, { type: 'policy_parked', tool: 'bash', call_id: 'q' });
    b.feed(T + 52, { type: 'policy_verdict', tool: 'bash', call_id: 'p', allow: true });
    d.feed(T + 53, { type: 'policy_verdict', tool: 'bash', call_id: 'q', allow: false, reason: 'no' });
    lease(lost(MODEL), T + 55);
    const waits = (x: W) => spans(a.ledger, x.ctx.attemptId, ['lease-wait']).map((s) => [s[1], s[2]]);
    assert.deepEqual(waits(a), [[T + 20, T + 30], [T + 40, T + 45], [T + 50, T + 55]], 'a: held at the first waiting');
    assert.deepEqual(waits(b), [[T + 10, T + 22], [T + 24, T + 30], [T + 40, T + 45], [T + 52, T + 55]], 'b: a hold inside a wait; parked at the third');
    assert.deepEqual(waits(d), [[T + 25, T + 30], [T + 40, T + 45], [T + 50, T + 51], [T + 53, T + 55]], 'd: begun while waiting; a park inside a wait');
    assert.deepEqual(waits(c), [], 'another model');
    const closedBy = (x: W) => a.ledger.forAttempt(x.ctx.attemptId, ['lease-wait']).map((y: LedgerRow) => y.detail.closed_by);
    assert.deepEqual(closedBy(b), ['hold', 'granted', 'released', 'lost']);
    assert.deepEqual(closedBy(d), ['granted', 'released', 'park', 'lost']);
    has(a.ledger.forAttempt(b.ctx.attemptId, ['lease-wait'])[0]?.detail, { model: MODEL, position: 3 }, 'b first wait');
    for (const x of [a, b, d]) {
      const rows = a.ledger.forAttempt(x.ctx.attemptId);
      for (const wt of rows.filter((y: LedgerRow) => y.kind === 'lease-wait')) {
        for (const o of rows.filter((y: LedgerRow) => y.kind === 'hold' || y.kind === 'park')) {
          assert.ok(!(wt.started_at < (o.ended_at ?? Infinity) && o.started_at < (wt.ended_at ?? Infinity)), `a wait overlaps a ${o.kind}`);
        }
      }
    }
  });

  it('L7: end closes every open row, a lease wait included; nothing after it, nothing for an attempt never begun, nothing throws', async () => {
    const w = await direct();
    const waiter = await direct(w.r, MODEL, T, w.rec);
    w.feed(T + 1, { type: 'hold', keep_lease: true });
    w.feed(T + 2, { type: 'policy_parked', tool: 'bash', call_id: 'p' });
    w.rec.lease(MODEL, waiting(MODEL, 1), T + 3);
    w.rec.end(w.ctx.attemptId, T + 500);
    w.rec.end(waiter.ctx.attemptId, T + 501);
    const rows = w.ledger.forAttempt(w.ctx.attemptId);
    assert.deepEqual(rows.map((x: LedgerRow) => [x.kind, x.ended_at]), [['hold', T + 500], ['park', T + 500]], 'held and parked: no lease wait');
    for (const x of rows) has(x.detail, { closed_by: 'end' }, x.kind);
    const wait = w.ledger.forAttempt(waiter.ctx.attemptId);
    assert.deepEqual(wait.map((x: LedgerRow) => [x.kind, x.started_at, x.ended_at]), [['lease-wait', T + 3, T + 501]]);
    has(wait[0]!.detail, { closed_by: 'end' }, 'the wait');
    w.feed(T + 600, { type: 'hold', keep_lease: false });
    w.feed(T + 601, req('worker', T + 600, 1));
    assert.equal(w.ledger.forAttempt(w.ctx.attemptId).length, 2, 'record after end writes nothing');
    const before = w.r.h.store.attempts.toolCalls(w.ctx.attemptId).length;
    assert.doesNotThrow(() => {
      w.rec.record(999_999, je(T, req('worker', T, 1)));
      w.rec.record(w.ctx.attemptId, { job: JOB, session: 1, at: 'not a time', type: 'model_request' } as unknown as JobEvent);
      w.rec.record(w.ctx.attemptId, je(T, { type: 'no-such-event' }));
      w.rec.end(999_999, T);
    });
    assert.equal(w.r.h.store.attempts.toolCalls(w.ctx.attemptId).length, before);
  });

  it('L8: a second job of the attempt is new sessions rows, live or after end(); a new begin() records again', async () => {
    const w = await direct();
    const id = w.ctx.attemptId;
    w.rec.record(id, je(T + 1, { type: 'session_start', conversation_id: 'c-a1' }, 1, 'j-a'));
    w.rec.record(id, je(T + 2, { type: 'session_start', conversation_id: 'c-b1' }, 1, 'j-b'));
    w.rec.record(id, je(T + 4, req('worker', T + 3, 1, 200, 'c-b1'), 1, 'j-b'));
    w.rec.end(id, T + 10);
    w.rec.begin(w.ctx, T + 20);
    w.rec.record(id, je(T + 21, { type: 'session_start', conversation_id: 'c-r1' }, 1, 'j-r'));
    w.rec.record(id, je(T + 23, req('worker', T + 22, 1, 200, 'c-r1'), 1, 'j-r'));
    const s = w.r.h.store.attempts.sessions(id);
    assert.deepEqual(s.map((x) => [x.seq, x.esa_job, x.conversation_id]), [[1, 'j-a', 'c-a1'], [2, 'j-b', 'c-b1'], [3, 'j-r', 'c-r1']]);
    assert.deepEqual(w.ledger.forAttempt(id, ['request']).map((x: LedgerRow) => [x.started_at, x.session]), [[T + 3, s[1]!.id], [T + 22, s[2]!.id]]);
    assert.equal(s[2]!.ended_at, null, 'the replacement\'s session is open');
  });

  it('A1: spilled → an artifacts row for a regular file in the artifact dir; nothing for anything else', async (t) => {
    const w = await direct();
    const dir = w.ctx.artifactDir;
    const body = 'x'.repeat(40) + '\n';
    const ok = path.join(dir, 'bash-call_9.txt');
    fs.writeFileSync(ok, body.repeat(500));
    const outside = path.join(w.r.dirs.exchange, 'read-o.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(dir, 'link.txt'));
    const spill = (p: string, at: number) => w.feed(at, { type: 'spilled', call_id: path.basename(p), path: p, lines: 500, tokens: 9000 });
    spill(ok, T + 1);
    spill(outside, T + 2);
    spill(path.join(dir, '..', 'exchange', 'read-o.txt'), T + 3);
    spill(path.join(dir, 'link.txt'), T + 4);
    spill(path.join(dir, 'gone.txt'), T + 5);
    let fifo = false;
    try { execFileSync('mkfifo', [path.join(dir, 'fifo.txt')]); fifo = true; } catch { t.diagnostic('mkfifo unavailable'); }
    if (fifo) spill(path.join(dir, 'fifo.txt'), T + 6);   // a blocking open would hang here
    const rows = w.r.h.store.artifacts.forTask(w.ctx.task);
    assert.deepEqual(rows.map((x) => [x.name, x.path, x.kind, x.bytes, x.sha256]), [['bash-call_9.txt', ok, 'spill', body.length * 500,
      crypto.createHash('sha256').update(body.repeat(500)).digest('hex')]]);
  });
});

describe('the ledger repo (A2, A3)', () => {
  it('A2: activeMs sums closed request and tool spans only', async () => {
    const w = await direct();
    const o = (await direct(w.r)).ctx.attemptId;
    const id = w.ctx.attemptId;
    const add = (kind: LedgerKind, s: number, e: number | null, attempt = id) => w.ledger.add({ attempt, kind, started_at: s, ended_at: e });
    add('request', 0, 100); add('tool', 100, 130); add('park', 130, 1130); add('hold', 0, 5000); add('lease-wait', 0, 9000);
    add('summarized', 10, 10); add('spill-overflow', 20, 20); add('request', 200, null); add('request', 0, 1000, o);
    assert.equal(w.ledger.activeMs(id), 130);
    assert.equal(w.ledger.activeMs(o), 1000);
    assert.throws(() => w.ledger.add({ attempt: 999_999, kind: 'request', started_at: 0, ended_at: 1 }), 'an unknown attempt');
  });

  it('A3: overlapping(from, to, kinds): started before `to`, ended after `from` or open; by attempt, then start', async () => {
    const w = await direct();
    const o = (await direct(w.r)).ctx.attemptId;
    const id = w.ctx.attemptId;
    const rows: [number, LedgerKind, number, number | null, boolean][] = [
      [id, 'hold', 0, 1000, false], [id, 'hold', 2000, 2500, false], [id, 'hold', 500, 1500, true], [id, 'hold', 1200, 1300, true],
      [id, 'hold', 1900, 2600, true], [id, 'hold', 0, 3000, true], [id, 'hold', 1500, null, true], [id, 'hold', 2000, null, false],
      [o, 'hold', 100, null, true], [o, 'lease-wait', 1200, 1300, false], [id, 'request', 1100, 1200, false],
    ];
    const ids = rows.map(([attempt, kind, s, e]) => w.ledger.add({ attempt, kind, started_at: s, ended_at: e }));
    const want = rows.map((x, i) => ({ x, id: ids[i]! })).filter((y) => y.x[4])
      .sort((p, q) => p.x[0] - q.x[0] || p.x[2] - q.x[2] || p.id - q.id).map((y) => y.id);
    assert.deepEqual(w.ledger.overlapping(1000, 2000, ['hold']).map((x: LedgerRow) => x.id), want);
    assert.ok(w.ledger.overlapping(1000, 2000, ['hold', 'lease-wait']).some((x: LedgerRow) => x.attempt === o && x.kind === 'lease-wait'));
    assert.deepEqual(w.ledger.forAttempt(id, ['hold']).map((x: LedgerRow) => x.started_at), [0, 0, 500, 1200, 1500, 1900, 2000, 2000]);
  });
});

describe('through the backend (W: wiring into src/esa/backend.ts)', () => {
  it('S1, S2, T1, T3: sessions per (job, session); the gate\'s rows filled by call id; the ending closes everything', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    const c = r.esa.call(l.job, 'read', { path: FILE });
    await c.verdict;
    const res = r.esa.result(l.job, 'read', c.callId, false);
    r.esa.event(l.job, { type: 'session_end', how: 'relay' });
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-2' }, 2);
    assert.notEqual(await r.esa.run(l.job, 'bash', { command: 'git commit -am x' }, { session: 2 }), 'allow', 'harness: a deny');
    await settle();
    const s = r.h.store.attempts.sessions(l.attemptId);
    assert.deepEqual(s.map((x) => [x.seq, x.esa_job, x.conversation_id]), [[1, l.job, 'c-1'], [2, l.job, 'c-2']]);
    const rows = r.h.store.attempts.toolCalls(l.attemptId);
    assert.equal(rows.length, 2, 'the gate\'s rows only');
    assert.deepEqual([rows[0]!.tool, rows[0]!.result, rows[0]!.is_error, rows[0]!.ended_at, rows[0]!.session],
      ['read', { content: [] }, false, Date.parse(res.at), s[0]!.id]);
    assert.deepEqual([rows[1]!.tool, rows[1]!.is_error, rows[1]!.session], ['bash', true, s[1]!.id]);
    assert.equal(callIds(r, l.attemptId)[0], c.callId);
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel' });
    await settle();
    assert.ok(r.h.store.attempts.sessions(l.attemptId).every((x) => x.ended_at !== null), 'sessions ended');
    assert.ok(new LedgerRepo(r.h.store).forAttempt(l.attemptId).every((x: LedgerRow) => x.ended_at !== null), 'no open span');
  });

  it('T1: three parallel reads answered b, a, c fill their own rows, matched by call id', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    // Distinct paths, so three alike never trip 7b's sequence rule; the rows are still matched by call id alone.
    const [a, b, c] = [r.esa.call(l.job, 'read', { path: FILE }), r.esa.call(l.job, 'read', { path: 'src/b.ts' }), r.esa.call(l.job, 'read', { path: 'src/c.ts' })];
    await Promise.all([a.verdict, b.verdict, c.verdict]);
    const out = (callId: string, text: string) => r.esa.event(l.job, { type: 'tool_result', tool: 'read', call_id: callId, result: { content: [{ type: 'text', text }] }, is_error: false, duration_ms: 2 });
    out(b.callId, 'b');
    out(a.callId, 'a');
    out(c.callId, 'c');
    await settle();
    const ids = callIds(r, l.attemptId);
    const rows = r.h.store.attempts.toolCalls(l.attemptId);
    const textOf = (id: string) => (rows[ids.indexOf(id)]!.result as { content: { text: string }[] }).content[0]!.text;
    assert.deepEqual([textOf(a.callId), textOf(b.callId), textOf(c.callId), rows.length], ['a', 'b', 'c', 3]);
    assert.deepEqual(ids, [a.callId, b.callId, c.callId], 'harness: the gate settled them in call order');
  });

  it('W5: a retire with an open hold, and a failed launch after an early hold, leave no open span or session', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    r.esa.event(l.job, { type: 'hold', keep_lease: false });
    r.h.store.attempts.end(l.attemptId, { state: 'failed' });   // the engine ended the attempt (a streak, a cancel)
    r.esa.emit('job', r.esa.snap(l.job, 'running'));            // the next snapshot retires it
    await settle();
    const ledger = new LedgerRepo(r.h.store);
    const open = (id: number) => [...ledger.forAttempt(id).filter((x: LedgerRow) => x.ended_at === null),
      ...r.h.store.attempts.sessions(id).filter((x) => x.ended_at === null)];
    assert.equal(ledger.forAttempt(l.attemptId, ['hold']).length, 1, 'harness: the hold was recorded');
    assert.deepEqual(open(l.attemptId), [], 'retired');

    const { spec } = await testsSpec(r);
    r.esa.duringDelegate = (job) => {
      r.esa.event(job, { type: 'session_start', conversation_id: 'c-f' });
      void r.esa.call(job, 'read', { path: FILE }).verdict;    // the hook binds the job early (G180)
      r.esa.event(job, { type: 'hold', keep_lease: true });
      throw new Error('delegate failed');
    };
    await assert.rejects(r.backend.launch(spec));
    await settle();
    assert.equal(ledger.forAttempt(spec.attemptId, ['hold']).length, 1, 'harness: the early hold was recorded');
    assert.equal(r.h.store.attempts.sessions(spec.attemptId).length, 1, 'harness: the early session');
    assert.deepEqual(open(spec.attemptId), [], 'a failed launch');
  });

  it('L5, A1, R14: the pool\'s waits, a spill and the summarizer reach the store through the backend', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    const t0 = r.h.clock.now();
    r.esa.leaseEsa.lease(MODEL).fire(waiting(MODEL, 2));
    r.h.clock.advance(1000);
    r.esa.leaseEsa.lease(MODEL).fire(granted(MODEL));
    const file = path.join(r.dirs.artifacts, 'bash-k.txt');
    fs.writeFileSync(file, 'big\n');
    r.esa.event(l.job, { type: 'spilled', call_id: 'k', path: file, lines: 2, tokens: 9000 });
    const n = r.worker.length;
    r.esa.event(l.job, req('summarize', Date.parse('2026-10-28T11:59:59.000Z'), 40, 200, 'c-sum'));   // before every rig `at`
    r.esa.event(l.job, { type: 'summarized', passes: 1, input_tokens: 5000, path: '/esa/jobs/x/HANDOFF.md' });
    await settle();
    const ledger = new LedgerRepo(r.h.store);
    assert.deepEqual(spans(ledger, l.attemptId, ['lease-wait']).map((x) => [x[1], x[2]]), [[t0, t0 + 1000]]);
    assert.deepEqual(ledger.forAttempt(l.attemptId, ['request', 'summarized']).map((x: LedgerRow) => [x.kind, x.detail.purpose ?? null]),
      [['request', 'summarize'], ['summarized', null]]);
    assert.deepEqual(r.h.store.artifacts.forTask(l.task.id).map((x) => [x.name, x.kind]), [['bash-k.txt', 'spill']]);
    const after = r.worker.slice(n);
    assert.deepEqual(after.filter((e) => e.type === 'text' || e.type === 'thinking'), [], 'no text for the loop detector');
    assert.deepEqual(after.filter((e) => e.type === 'request').map((e) => e.type === 'request' && e.purpose), ['summarize']);
  });
});

// Implementation review 1 regressions (5b): R1 a spill past ARTIFACT_MAX_BYTES is never read (a worker can
// truncate a spill to any size): a spill-too-large instant { path, bytes, cap }, no artifacts row; a spill in a
// subdirectory is not recorded. R2 a deny the backend makes itself (an ask_parent that does not convert, a stale
// attempt, an internal failure) writes a 'deny' row with its reason and call_id, which the result fills. R3 holds
// and parks are per job: one launch of an attempt ending while a replacement lives closes only its job's spans and
// sessions (endJob). R4 a second result of a call writes nothing. R6 a call with no result is forgotten at its
// session's end.
describe('review regressions (R1–R6)', () => {
  it('R1: a sparse 4 GiB spill is an overflow instant, read no further; a spill in a subdirectory is nothing', async () => {
    const w = await direct();
    w.feed(T, { type: 'session_start', conversation_id: 'c-1' });
    const big = path.join(w.ctx.artifactDir, 'bash-big.txt');
    fs.writeFileSync(big, 'hi');
    fs.truncateSync(big, 4 * 1024 ** 3);
    const sub = path.join(w.ctx.artifactDir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'read-s.txt'), 'small');
    const t0 = Date.now();
    try {
      w.feed(T + 1, { type: 'spilled', call_id: 'b', path: big, lines: 1, tokens: 1 });
    } finally {
      fs.unlinkSync(big);
    }
    assert.ok(Date.now() - t0 < 2000, 'not read');
    w.feed(T + 2, { type: 'spilled', call_id: 's', path: path.join(sub, 'read-s.txt'), lines: 1, tokens: 1 });
    assert.deepEqual(w.r.h.store.artifacts.forTask(w.ctx.task), []);
    const rows = w.ledger.forAttempt(w.ctx.attemptId, ['spill-too-large']);
    assert.deepEqual(w.ledger.forAttempt(w.ctx.attemptId, ['spill-overflow']), [], 'not ESA\'s spill_overflow');
    assert.deepEqual(rows.map((x: LedgerRow) => [x.started_at, x.ended_at, x.detail]),
      [[T + 1, T + 1, { path: big, bytes: 4 * 1024 ** 3, cap: ARTIFACT_MAX_BYTES }]]);
  });

  it('R2: the backend\'s own denies are deny rows with the reason and call id, filled by their results', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    const bad = { question: 'Which?', citations: [{ path: FILE, lines: 'the top part' }] };
    const conv = askParentToGroups(bad);
    assert.ok(!conv.ok, 'harness: a malformed range');
    const c1 = r.esa.call(l.job, 'ask_parent', bad, 'c-ask');
    await c1.verdict;
    r.esa.result(l.job, 'ask_parent', 'c-ask', true);
    const real = r.gate.check;
    r.gate.check = () => { throw new Error('boom'); };
    const c2 = r.esa.call(l.job, 'read', { path: FILE }, 'c-int');
    await c2.verdict;
    r.gate.check = real;
    r.h.store.attempts.end(l.attemptId, { state: 'failed' });
    const c3 = r.esa.call(l.job, 'bash', { command: 'ls' }, 'c-stale');
    assert.notEqual(await c3.verdict, 'allow');
    await settle();
    const rows = r.h.store.attempts.toolCalls(l.attemptId);
    assert.deepEqual(rows.map((x) => [x.tool, x.verdict, x.call_id, x.reason === null]),
      [['ask_parent', 'deny', 'c-ask', false], ['read', 'deny', 'c-int', false], ['bash', 'deny', 'c-stale', false]]);
    assert.equal(rows[0]!.reason, conv.reason);
    assert.deepEqual([rows[0]!.is_error, rows[0]!.ended_at === null, rows[0]!.input], [true, false, bad]);
  });

  it('R3: a hold is per job; endJob closes the ending job\'s spans and sessions only', async () => {
    const w = await direct();
    const id = w.ctx.attemptId;
    const ev = (at: number, job: string, b: Body) => w.rec.record(id, je(at, b, 1, job));
    ev(T + 1, 'j-a', { type: 'session_start', conversation_id: 'a' });
    ev(T + 2, 'j-a', { type: 'hold', keep_lease: false });
    w.rec.begin(w.ctx, T + 5);
    ev(T + 6, 'j-b', { type: 'session_start', conversation_id: 'b' });
    ev(T + 7, 'j-b', { type: 'hold', keep_lease: true });
    ev(T + 8, 'j-b', { type: 'hold_released' });
    w.rec.lease(MODEL, waiting(MODEL, 1), T + 9);
    assert.deepEqual(w.ledger.forAttempt(id, ['lease-wait']), [], 'j-a still holds');
    w.rec.endJob(id, 'j-a', T + 10);
    w.rec.lease(MODEL, granted(MODEL), T + 20);
    assert.deepEqual(spans(w.ledger, id, ['hold', 'lease-wait']),
      [['hold', T + 2, T + 10, null], ['hold', T + 7, T + 8, null], ['lease-wait', T + 10, T + 20, null]]);
    has(w.ledger.forAttempt(id, ['hold'])[0]!.detail, { closed_by: 'end' }, 'j-a\'s hold');
    const s = w.r.h.store.attempts.sessions(id);
    assert.deepEqual(s.map((x) => [x.esa_job, x.ended_at]), [['j-a', T + 10], ['j-b', null]]);
  });

  it('R3: through the backend, the first launch of an attempt ending while its replacement lives', async () => {
    const r = rig();
    const l = await launchTests(r);
    const second = await r.backend.launch(l.spec);
    const job2 = second.jobId!;
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    r.esa.event(l.job, { type: 'hold', keep_lease: false });
    r.esa.event(job2, { type: 'session_start', conversation_id: 'c-2' });
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel' });
    await settle();
    const ledger = new LedgerRepo(r.h.store);
    assert.deepEqual(ledger.forAttempt(l.attemptId, ['hold']).map((x: LedgerRow) => [x.ended_at !== null, x.detail.closed_by]), [[true, 'end']]);
    assert.deepEqual(r.h.store.attempts.sessions(l.attemptId).map((x) => [x.esa_job, x.ended_at !== null]), [[l.job, true], [job2, false]]);
    r.esa.event(job2, { type: 'hold', keep_lease: false });
    assert.equal(ledger.forAttempt(l.attemptId, ['hold']).length, 2, 'the replacement still records');
  });

  it('R4: a second result of a call writes nothing; R6: a call is forgotten at its session\'s end', async () => {
    const w = await direct();
    const id = w.ctx.attemptId;
    w.feed(T, { type: 'session_start', conversation_id: 'c-1' });
    w.r.h.store.attempts.recordToolCall({ attempt: id, tool: 'read', input: {}, verdict: 'allow', call_id: 'g' });
    w.feed(T + 1, { type: 'tool_result', tool: 'read', call_id: 'g', result: { n: 1 }, is_error: false, duration_ms: 1 });
    w.feed(T + 2, { type: 'tool_result', tool: 'read', call_id: 'g', result: { n: 2 }, is_error: true, duration_ms: 1 });
    w.feed(T + 3, { type: 'tool_call', tool: 'read', call_id: 'e', input: { path: 'x' } });
    w.feed(T + 4, { type: 'tool_result', tool: 'read', call_id: 'e', result: { n: 3 }, is_error: true });
    w.feed(T + 5, { type: 'tool_result', tool: 'read', call_id: 'e', result: { n: 4 }, is_error: false });
    w.feed(T + 6, { type: 'tool_call', tool: 'bash', call_id: 'late', input: { command: 'ls' } });
    w.feed(T + 7, { type: 'session_end', how: 'relay' });
    w.feed(T + 8, { type: 'session_start', conversation_id: 'c-2' }, 2);
    w.feed(T + 9, { type: 'tool_result', tool: 'bash', call_id: 'late', result: {}, is_error: true }, 2);
    const rows = w.r.h.store.attempts.toolCalls(id);
    assert.deepEqual(rows.map((x) => [x.call_id, x.verdict, x.result, x.is_error, x.ended_at, x.input]), [
      ['g', 'allow', { n: 1 }, false, T + 1, {}], ['e', 'engine', { n: 3 }, true, T + 4, { path: 'x' }],
      ['late', 'engine', {}, true, T + 9, null]]);
    assert.equal(w.ledger.forAttempt(id, ['tool']).length, 1, 'the second result adds no span');
  });
});
