// Sub-item 4h: ClaudeBackend's stop, cancel and hold, and the loop detector's trip (src/anthropic/backend.ts;
// STEP-2-PLAN §3 Item 4 → 4h "stop per G444 … cancel … hold/release"; DESIGN §4 Loop detection and stopping
// ("Anthropic agent" (1)–(3)), §5 hold, §13 "interrupt … since 2.1.318, aborts a running tool at once"; SPIKE §14
// item 9; G444, G445, G447, G465, and the coordinator's 4e facts: ControlHost.denyPending denies every pending call
// at once, bypassing pacing and hold). The rig and the seam are in claude-rig.ts and backend.test.ts's header.
//
// Every G444 timing is the clock's (policy.json stop_turn_grace_ms, handoff_deadline_ms, stop_ignored_denies;
// backend.ts's KILL_AFTER_TERM_MS); the tests move the FakeClock and nothing else.
//
// S1  stop({ handoff: 'model' }) on a producer with a call pending (against the real gate, two ways: (a) the gate
//     allowed it and its answer waits on pacing; (b) a result tool with citations waits on the gate's tree dep):
//     stopping set; the call is denied at once (STOP_DENY's text, naming fleet_handoff) no later than the handoff
//     request STOP_TURN at priority 'now'; a late allow never reaches the process; the call keeps exactly one
//     tool_calls row, rewritten to verdict deny, rule `claude.stop` (G466(2): toolCalls.markStopped, whatever the gate
//     wrote: an allow, gate.aborted). The worker's fleet_handoff then ends it: stop resolves { handoff } carrying its
//     summary, and the engine gets no handoff event (the stop's caller acts). (c) G466(3): a waiting fleet_handoff
//     (or fleet_escalate) is kept, not denied (denyPending's `keep`): it is answered as the gate says and is the
//     stop's handoff. (d) A stop while the handle waits on a question writes the now turn. (e) A stop after an
//     outcome is recorded leaves that outcome the only engine event.
// S2  No tool boundary and no result within stop_turn_grace_ms: `interrupt` (not before), and the request again at
//     'now' after it.
// S3  Still nothing by handoff_deadline_ms (from the stop): SIGTERM; SIGKILL KILL_AFTER_TERM_MS later if it lingers;
//     stop resolves with G445's transcript handoff (handoff.ts's header).
// S4  stop_ignored_denies denied calls after the request: SIGTERM with no clock movement (the process ends by it);
//     the transcript handoff.
// S5  stop({ handoff: 'file' }): interrupt and SIGTERM at once, no `now` turn, the transcript handoff.
// S6  A judge (no handoff to give): interrupt and SIGTERM, no `now` turn; stop resolves with no handoff.
// S7  cancel(): SIGTERM, no handoff, no turn, no engine event from the backend; the handle ends.
// S8  G447: hold() defers every hook answer and turn until release(), state 'held' meanwhile; release() writes them
//     in order (a reply written while held included). No signal is sent.
// S9  §4: a loop trip stops with 'model' and fails the attempt with the trigger: attempt-failed `loop` carrying the
//     worker's fleet_handoff summary as the failure's handoff.
//
// Gaps (proposed defaults, taken here): S1's "before or with": the deny's answer is no later than the `now` turn
// (the fake's receive times). S4 pins only that SIGTERM comes with the clock still, not on which deny. S2's repeated
// request is not counted beyond one. S4 still uses HoldGate.holdNext (a check that never settles).

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { HANDOFF_HEADER } from '../../src/anthropic/handoff.ts';
import { KILL_AFTER_TERM_MS, STOP_DENY, STOP_TURN } from '../../src/anthropic/backend.ts';
import {
  P, advance, blockTree, ended, events, exited, launchAt, report, rig, scenario, sleep, tokenSweep, waitFor, waitReport, type Rig,
} from './claude-rig.ts';

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const LONG = 1_000_000_000;
const handoffStep = (summary: string) => ({ tool: P('fleet_handoff'), input: { outcome: 'blocked', summary, citations: [] }, output: 'Handoff recorded. Stop now.' });
const readOf = (rr: Rig, id: string, rel = 'src/a.ts') => ({ tool: 'Read', input: { file_path: `${rr.dirs.worktree}/${rel}` }, id, output: 'x' });
const policy = (rr: Rig) => rr.h.cfg.policy;

describe('S1–S4 stop with model (G444)', () => {
  /** The stopped call's answer and the now turn, as the fake saw them; pins S1's common rules. */
  async function stoppedCall(rr: Rig, id: string): Promise<void> {
    const rep = await waitReport(rr, (x) => x.hookCalls.some((h) => h.toolUseId === id && h.decision !== undefined)
      && x.turns.some((t) => t.priority === 'now'), 'the deny and the now turn');
    const pend = rep.hookCalls.find((h) => h.toolUseId === id)!;
    assert.equal(pend.decision, 'deny');
    assert.ok((pend.reason ?? '').includes(STOP_DENY), `the stop's reason: ${pend.reason}`);
    assert.match(pend.reason ?? '', /fleet_handoff/);
    const now = rep.turns.find((t) => t.priority === 'now')!;
    assert.equal(now.text, STOP_TURN);
    assert.ok(pend.answeredAt! <= now.at, 'the deny goes no later than the now turn');
  }

  /** Exactly one tool_calls row for the call, rewritten to deny / claude.stop (G466(2): toolCalls.markStopped). */
  function oneStoppedRow(rr: Rig, attempt: number, id: string): void {
    const rows = rr.h.store.attempts.toolCalls(attempt).filter((x) => x.call_id === id);
    assert.equal(rows.length, 1, `one row for ${id}: ${JSON.stringify(rows.map((x) => [x.verdict, x.rule]))}`);
    assert.equal(rows[0]!.verdict, 'deny');
    assert.equal(rows[0]!.rule, 'claude.stop');
  }

  it('S1a: a call the gate allowed, waiting on pacing: denied claude.stop with the now turn; the paced allow never lands', async () => {
    r = rig();
    r.meter.pacing = 5000;
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ text: 'working' }, readOf(r, 'toolu_paced')] },
      { steps: [handoffStep('STOP-SUMMARY-A: read the card, left the parser')] },
    ] })]);
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_paced' && c.result?.allow === true), 'the gate\'s allow');
    const stopping = l.handle.stop({ handoff: 'model' });
    await stoppedCall(r, 'toolu_paced');
    await advance(r, 5000);   // the paced allow's time: it must not land
    await advance(r, 5000);   // the handoff's own paced answer
    const out = await stopping;
    assert.match(out.handoff ?? '', /STOP-SUMMARY-A: read the card, left the parser/);
    assert.equal(report(r).hookCalls.find((h) => h.toolUseId === 'toolu_paced')?.decision, 'deny', 'still the deny');
    oneStoppedRow(r, l.spec.attemptId, 'toolu_paced');
    assert.equal(events(r, 'handoff').length, 0, 'the stop\'s caller acts, not the backend');
    await waitFor(() => ended(l.handle), 'the handle to end');
    tokenSweep(r);
  });

  it('S1b: a result tool waiting on its tree (fleet_ask with citations): denied claude.stop; released later, nothing lands', async () => {
    r = rig();
    const release = blockTree(r);
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ tool: P('fleet_ask'), id: 'toolu_ask', output: 'Question sent; stop now.',
        input: { question: 'Which parser?', citations: [{ header: 'the parser', citations: [{ path: 'src/a.ts', lines: [[1, 2]] }] }] } }] },
      { steps: [handoffStep('STOP-SUMMARY-B')] },
    ] })]);
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_ask'), 'the ask at the gate');
    await sleep(50);
    const stopping = l.handle.stop({ handoff: 'model' });
    await stoppedCall(r, 'toolu_ask');
    release();
    const out = await stopping;
    assert.match(out.handoff ?? '', /STOP-SUMMARY-B/);
    await sleep(100);
    assert.equal(report(r).hookCalls.find((h) => h.toolUseId === 'toolu_ask')?.decision, 'deny');
    assert.equal(events(r, 'question').length, 0, 'the stopped ask is no question');
    oneStoppedRow(r, l.spec.attemptId, 'toolu_ask');
    await waitFor(() => ended(l.handle), 'the handle to end');
    tokenSweep(r);
  });

  it('S1c: a model stop keeps a waiting fleet_handoff (G466(3)): it is answered allow and is the stop\'s handoff', async () => {
    r = rig();
    const release = blockTree(r);
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ tool: P('fleet_handoff'), id: 'toolu_kept', output: 'Handoff recorded. Stop now.',
        input: { outcome: 'blocked', summary: 'KEPT-SUMMARY', citations: [{ header: 'the parser', citations: [{ path: 'src/a.ts', lines: [[1, 2]] }] }] } }] },
    ] })]);
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_kept'), 'the handoff at the gate');
    await sleep(50);
    const stopping = l.handle.stop({ handoff: 'model' });
    await sleep(150);
    assert.equal(report(r).hookCalls.find((h) => h.toolUseId === 'toolu_kept')?.decision, undefined, 'not denied by the stop');
    release();
    await waitReport(r, (x) => x.hookCalls.find((h) => h.toolUseId === 'toolu_kept')?.decision === 'allow', 'the kept handoff allowed');
    const out = await stopping;
    assert.match(out.handoff ?? '', /KEPT-SUMMARY/);
    const rows = r.h.store.attempts.toolCalls(l.spec.attemptId).filter((x) => x.call_id === 'toolu_kept');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.verdict, 'allow');
    tokenSweep(r);
  });

  it('S1d: a stop while the handle waits on a question: the now turn, then the worker\'s handoff', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ tool: P('fleet_ask'), input: { question: 'Which?', citations: [] }, output: 'Question sent; stop now.' }] },
      { steps: [handoffStep('WAITING-SUMMARY')] },
    ] })]);
    await waitFor(() => l.handle.state() === 'waiting', 'the handle to wait');
    const out = await l.handle.stop({ handoff: 'model' });
    const rep = report(r);
    assert.deepEqual(rep.turns.slice(1).map((t) => [t.priority, t.text]), [['now', STOP_TURN]]);
    assert.match(out.handoff ?? '', /WAITING-SUMMARY/);
    await waitFor(() => ended(l.handle), 'the handle to end');
    tokenSweep(r);
  });

  it('S1e: a stop after an outcome is recorded: the outcome stands, one outcome event, no failure', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      { tool: P('fleet_verdict'), input: { decision: 'accept', notes: 'ok', citations: [] }, output: 'Recorded. Stop now.' },
      { sleepMs: LONG },
    ] }] })]);
    await waitFor(() => events(r!, 'verdict').length === 1, 'the verdict');
    await l.handle.stop({ handoff: 'model' });
    await waitFor(() => ended(l.handle), 'the handle to end');
    await sleep(100);
    const kinds = r.handled.map((e) => e.kind).filter((k) => ['verdict', 'handoff', 'escalate', 'attempt-failed', 'outage'].includes(k));
    assert.deepEqual(kinds, ['verdict']);
    tokenSweep(r);
  });

  it('S2: no boundary within the grace: interrupt then, not before', async () => {
    r = rig();
    const grace = policy(r).stop_turn_grace_ms;
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ text: 'thinking hard' }, { sleepMs: LONG }] },
      { steps: [handoffStep('GRACE-SUMMARY')] },
    ] })]);
    await waitReport(r, (x) => x.results.length === 0 && x.turns.length === 1, 'the first turn running');
    await sleep(50);
    const stopping = l.handle.stop({ handoff: 'model' });
    await waitReport(r, (x) => x.turns.length >= 2, 'the now turn');
    assert.equal(report(r).turns[1]!.priority, 'now');
    await advance(r, grace - 1);
    assert.equal(report(r).interrupts.length, 0, 'no interrupt before the grace');
    await advance(r, 1);
    const rep = await waitReport(r, (x) => x.interrupts.length >= 1 && x.turns.filter((t) => t.priority === 'now').length >= 2,
      'the interrupt at the grace, then the request again');
    const nows = rep.turns.filter((t) => t.priority === 'now');
    assert.ok(nows.every((t) => t.text === STOP_TURN));
    assert.ok(nows[1]!.at >= rep.interrupts[0]!.at, 'the request again after the interrupt');
    const out = await stopping;
    assert.match(out.handoff ?? '', /GRACE-SUMMARY/);
    tokenSweep(r);
  });

  it('S3: nothing by the deadline: SIGTERM, SIGKILL after KILL_AFTER_TERM_MS; the transcript handoff', async () => {
    r = rig();
    const { stop_turn_grace_ms: grace, handoff_deadline_ms: deadline } = policy(r);
    const sleeper = { steps: [{ sleepMs: LONG }] };
    const l = await launchAt(r, 'facts', [scenario({ ignoreSigterm: true, defaultTurn: sleeper, turns: [
      { steps: [{ text: 'DEADLINE-TEXT: began the survey' }, { sleepMs: LONG }] }, sleeper, sleeper,
    ] })]);
    await waitReport(r, (x) => x.turns.length === 1, 'the first turn');
    await sleep(50);
    const stopping = l.handle.stop({ handoff: 'model' });
    await waitReport(r, (x) => x.turns.length >= 2, 'the now turn');
    await advance(r, grace);
    await advance(r, deadline - grace - 1);
    assert.ok(!report(r).signals.some((s) => s.signal === 'SIGTERM'), 'no SIGTERM before the deadline');
    await advance(r, 1);
    await waitReport(r, (x) => x.signals.some((s) => s.signal === 'SIGTERM'), 'SIGTERM at the deadline');
    await advance(r, KILL_AFTER_TERM_MS - 1);
    assert.equal(r.spawned[0]!.child.signalCode, null, 'not killed yet');
    await advance(r, 1);
    const ex = await exited(r);
    assert.equal(ex.signal, 'SIGKILL');
    const out = await stopping;
    assert.ok(out.handoff?.startsWith(HANDOFF_HEADER), 'the transcript handoff');
    assert.match(out.handoff ?? '', /DEADLINE-TEXT: began the survey/);
    await waitFor(() => ended(l.handle), 'the handle to end');
    tokenSweep(r);
  });

  it('S4: stop_ignored_denies denied calls after the request: SIGTERM with the clock still', async () => {
    r = rig();
    const n = policy(r).stop_ignored_denies;
    r.gate.holdNext((c) => c.tool === 'Read');
    const reads = Array.from({ length: n + 2 }, (_x, i) => readOf(r!, `toolu_ignored_${i}`));
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ text: 'IGNORED-TEXT: at work' }, readOf(r, 'toolu_first')] },
      { steps: reads },
    ] })]);
    await waitFor(() => r!.gate.held.length === 1, 'the first read held');
    const stopping = l.handle.stop({ handoff: 'model' });
    await waitReport(r, (x) => x.signals.some((s) => s.signal === 'SIGTERM') || x.exit !== null, 'SIGTERM after the ignored denies');
    const rep = report(r);
    const ignored = rep.hookCalls.filter((h) => h.toolUseId.startsWith('toolu_ignored_'));
    assert.ok(ignored.length >= n, `${ignored.length} calls after the request`);
    assert.ok(ignored.every((h) => h.decision === 'deny' || h.decision === undefined), 'none allowed');
    assert.ok(rep.signals.some((s) => s.signal === 'SIGTERM'), 'SIGTERM');
    await exited(r);
    assert.equal(report(r).exit?.why, 'SIGTERM', 'ended by SIGTERM, the clock never moved');
    const out = await stopping;
    assert.ok(out.handoff?.startsWith(HANDOFF_HEADER));
    tokenSweep(r);
  });
});

describe('S5–S7 stop with file, a judge, cancel', () => {
  it('S5: stop file: interrupt and SIGTERM at once, no now turn, the transcript handoff', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ text: 'FILE-TEXT: mid-way' }, { sleepMs: LONG }] }] })]);
    await waitReport(r, (x) => x.turns.length === 1, 'the first turn');
    await sleep(50);
    const out = await l.handle.stop({ handoff: 'file' });
    await exited(r);
    const rep = report(r);
    assert.equal(rep.turns.length, 1, 'no now turn');
    assert.ok(rep.interrupts.length >= 1, 'interrupted');
    assert.ok(rep.signals.some((s) => s.signal === 'SIGTERM'), 'SIGTERM');
    assert.ok(out.handoff?.startsWith(HANDOFF_HEADER));
    assert.match(out.handoff ?? '', /FILE-TEXT: mid-way/);
    assert.ok(ended(l.handle));
    tokenSweep(r);
  });

  it('S6: a judge has no handoff: interrupt and SIGTERM, no now turn, none returned', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ text: 'reviewing' }, { sleepMs: LONG }] }] })]);
    await waitReport(r, (x) => x.turns.length === 1, 'the first turn');
    await sleep(50);
    const out = await l.handle.stop({ handoff: 'model' });
    await exited(r);
    const rep = report(r);
    assert.equal(rep.turns.length, 1, 'no now turn for a judge');
    assert.ok(rep.interrupts.length >= 1, 'interrupted');
    assert.ok(rep.signals.some((s) => s.signal === 'SIGTERM'));
    assert.equal(out.handoff, undefined);
    assert.ok(ended(l.handle));
    tokenSweep(r);
  });

  it('S7: cancel: SIGTERM, no turn, no handoff, no engine event', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ text: 'going' }, { sleepMs: LONG }] }] })]);
    await waitReport(r, (x) => x.turns.length === 1, 'the first turn');
    await sleep(50);
    await l.handle.cancel();
    await exited(r);
    const rep = report(r);
    assert.equal(rep.turns.length, 1);
    assert.ok(rep.signals.some((s) => s.signal === 'SIGTERM'));
    await waitFor(() => ended(l.handle), 'the handle to end');
    assert.deepEqual(r.handled, [], 'cancel moves nothing in the engine (fleetd\'s own act did)');
    assert.ok(!r.backend.live().includes(l.handle));
    tokenSweep(r);
  });
});

describe('S8 hold and release (G447)', () => {
  it('hold defers the answer (state held); release writes it; no signal', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ sleepMs: 200 }, readOf(r, 'toolu_held'),
      { tool: P('fleet_verdict'), input: { decision: 'accept', notes: 'ok', citations: [] }, output: 'Recorded.' }] }] })]);
    await l.handle.hold({ keepLease: false });
    assert.equal(l.handle.state(), 'held');
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_held' && c.result !== undefined), 'the gate\'s verdict');
    await l.handle.reply('HELD-REPLY');
    await sleep(150);
    assert.equal(report(r).hookCalls.find((h) => h.toolUseId === 'toolu_held')?.decision, undefined, 'held');
    assert.ok(!report(r).turns.some((t) => t.text.includes('HELD-REPLY')), 'a reply written while held waits too');
    assert.deepEqual(report(r).signals, []);
    await l.handle.release();
    assert.notEqual(l.handle.state(), 'held');
    await waitReport(r, (x) => x.hookCalls.find((h) => h.toolUseId === 'toolu_held')?.decision === 'allow', 'the answer after release');
    await waitReport(r, (x) => x.turns.some((t) => t.text.includes('HELD-REPLY')), 'the held reply after release');
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(events(r, 'verdict').length, 1);
    tokenSweep(r);
  });
});

describe('S9 a loop trip (§4)', () => {
  it('repeated identical calls trip the detector: stop with model, attempt-failed loop with the worker\'s handoff', async () => {
    r = rig();
    const same = Array.from({ length: 6 }, (_x, i) => readOf(r!, `toolu_loop_${i}`));
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: same },
      { steps: [handoffStep('LOOP-NOTE: I kept reading a.ts')] },
    ] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const rep = report(r);
    assert.ok(rep.turns.some((t) => t.priority === 'now' && t.text === STOP_TURN), 'the handoff request at now');
    const f = r.handled.filter((e) => e.kind === 'attempt-failed');
    assert.equal(f.length, 1);
    const e = f[0] as { failure: unknown; handoff?: unknown };
    assert.equal(e.failure, 'loop');
    assert.match(JSON.stringify(e.handoff ?? ''), /LOOP-NOTE: I kept reading a\.ts/);
    assert.ok(rep.hookCalls.filter((h) => h.toolUseId.startsWith('toolu_loop_')).some((h) => h.decision === 'deny'), 'calls after the trip are denied');
    assert.equal(events(r, 'handoff').length, 0, 'the stop\'s handoff is the failure\'s, not an outcome');
    tokenSweep(r);
  });
});
