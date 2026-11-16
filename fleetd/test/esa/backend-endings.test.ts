// Sub-item 1c: EsaBackend's endings and questions (STEP-2-PLAN §2.2 "Ending map", §3 1c; DESIGN §2a X6, X8, R3,
// R11; §4 Escalation; §5 Endpoint outage; §6 Questions; G29, G37, G39). The seam and B/P/E rules are in the header
// of test/esa/backend.test.ts; the rig is test/esa/backend-rig.ts.
//
// Rules pinned here:
//   N1 endingToEvent(task, r, pinned?) is pure, one row per ending (§2.2's map, DESIGN §4 Escalation):
//        result + fleet_handoff  → { kind: 'handoff', task, outcome, summary, citations, review? } (the call's args)
//        result + fleet_escalate → { kind: 'escalate', task, reason, citations }
//        no_result, session_cap  → { kind: 'attempt-failed', task, failure: <ended_by>, handoff: r.handoff }
//        error, class harness    → { kind: 'attempt-failed', task, failure: 'harness', handoff: r.handoff }
//        error, class router|auth → { kind: 'outage', task }                       (no attempt used)
//        stop, cancel            → null                                            (fleetd's own acts moved the task)
//      With `pinned`, a handoff's or escalation's citations are `pinned` (G181).
//   N2 The backend reads the ending from esa 'job' snapshots in a terminal state (done, failed, cancelled, stopped)
//      carrying `result`, and gives the engine endingToEvent's event (when not null) once per job, however often the
//      terminal snapshot repeats. Any other state is not an ending, even with a `result` on it, ESA's uncommitted
//      `paused` included (§0).
//   N3 G181: the handoff and escalate events carry the gate's pinned groups (rev = the tree at the call, §4a Out)
//      from the check that allowed that result call, not the raw arguments.
//   N4 An outage (router or auth) leaves tasks.failed_attempts unchanged and the attempts row running (G29: 5a
//      replaces it), and the task is requeued by the engine; the backend never ends an attempts row itself.
//   N5 error/router and error/auth call monitor.reportJobError(r.error) once per job, a repeated terminal snapshot
//      included (1a's seam: the backend reports both).
//   N6 An attempt failure through the engine counts one failed attempt and keeps the ending's handoff on the task.
//   N7 stop and cancel give the engine nothing.
//   N8 After the ending the handle is 'ended' and gone from live().
//   Q1 A job's waiting_input with an agent question (no `from`) is an engine { kind: 'question', task, question:
//      <text>, citations } once per question id (a repeated snapshot adds nothing; a new id is a new question), citations being the gate's pinned groups from the ask_parent check
//      (G37, G181); the task parks needs-input and the handle is 'parked'.
//   Q2 A harness question (`from: 'harness'`, R15) is no engine question (what fleetd replies is 5a's, G39).
//   Q3 deliverAnswer(task, answer) replies to the task's live job: esa.reply(job, answer) for a string answer;
//      with no live job (it ended) it does nothing.
//   Q4 End to end: the engine's answer → its deliver-answer effect → deliverAnswer → esa.reply, task running.
//
// Left open: G96 (a cap on repeated router endings while the monitor is up); reportJobError for a harness error
// (1a: it changes nothing); a non-string answer's text; a handoff's next_steps (the engine's event has none, G95);
// an `error` ending with no class; a result naming a tool fleetd did not offer; attempts.ended_by/error_class (5b).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JobResult, PassThroughResult } from 'external-subagents/core';
import { endingToEvent } from '../../src/esa/events.ts';
import { askParentToGroups } from '../../src/esa/questions.ts';
import { EARLY_CAP, EsaLaunchError } from '../../src/esa/backend.ts';
import type { CitationGroup } from '../../src/domain.ts';
import { FILE, REV, group, launchTests, plain, rig, settle, testsSpec } from './backend-rig.ts';

const TASK = 7;
const G = [group('the tests written')];
const res = (r: Partial<PassThroughResult>): JobResult => ({ job: 'j-1', kind: 'code', sessions: 1, ended_by: 'result', ...r });
const handoffArgs = { outcome: 'done', summary: 'Tests written.', citations: G };
/** The engine events about one task (every kind but answer and delta names one). */
const forTask = (r: ReturnType<typeof rig>, task: number) => r.handled.filter((e) => 'task' in e && e.task === task);

describe('endingToEvent: the ending map, one test per row (N1)', () => {
  const rows: [string, JobResult, unknown][] = [
    ['result + fleet_handoff → handoff',
      res({ result_tool: 'fleet_handoff', result: handoffArgs }),
      { kind: 'handoff', task: TASK, outcome: 'done', summary: 'Tests written.', citations: G }],
    ['result + fleet_handoff with review → handoff with review',
      res({ result_tool: 'fleet_handoff', result: { ...handoffArgs, outcome: 'blocked', review: 'changes' } }),
      { kind: 'handoff', task: TASK, outcome: 'blocked', review: 'changes', summary: 'Tests written.', citations: G }],
    ['result + fleet_escalate → escalate',
      res({ result_tool: 'fleet_escalate', result: { reason: 'The card contradicts the facts.', citations: G } }),
      { kind: 'escalate', task: TASK, reason: 'The card contradicts the facts.', citations: G }],
    ['result + fleet_escalate with to → escalate with to (as Claude\'s)',
      res({ result_tool: 'fleet_escalate', result: { reason: 'Needs the person.', to: 'user', citations: G } }),
      { kind: 'escalate', task: TASK, reason: 'Needs the person.', to: 'user', citations: G }],
    ['no_result → attempt-failed no_result with the handoff',
      res({ ended_by: 'no_result', handoff: 'h-no-result' }),
      { kind: 'attempt-failed', task: TASK, failure: 'no_result', handoff: 'h-no-result' }],
    ['session_cap → attempt-failed session_cap with the handoff',
      res({ ended_by: 'session_cap', handoff: 'h-cap' }),
      { kind: 'attempt-failed', task: TASK, failure: 'session_cap', handoff: 'h-cap' }],
    ['error/harness → attempt-failed harness with the handoff',
      res({ ended_by: 'error', error: { class: 'harness', message: 'pi exited 1' }, handoff: 'h-harness' }),
      { kind: 'attempt-failed', task: TASK, failure: 'harness', handoff: 'h-harness' }],
    ['error/router → outage',
      res({ ended_by: 'error', error: { class: 'router', message: 'router unreachable' }, handoff: 'h-r' }),
      { kind: 'outage', task: TASK }],
    ['error/auth → outage',
      res({ ended_by: 'error', error: { class: 'auth', message: '401 invalid_api_key' } }),
      { kind: 'outage', task: TASK }],
    ['D-P19(2): result + fleet_verdict → verdict (the call\'s arguments)',
      res({ result_tool: 'fleet_verdict', result: { decision: 'send-back', target: 'tests', notes: 'Cover the empty input.', citations: G } }),
      { kind: 'verdict', task: TASK, decision: 'send-back', target: 'tests', notes: 'Cover the empty input.', citations: G }],
    ['D-P19(2): result + fleet_verdict with notes_kind → verdict with { kind, text } notes',
      res({ result_tool: 'fleet_verdict', result: { decision: 'spec-revision', notes: 'Clarify.', notes_kind: 'clarification', carry_snapshot: true, citations: G } }),
      { kind: 'verdict', task: TASK, decision: 'spec-revision', notes: { kind: 'clarification', text: 'Clarify.' }, carry_snapshot: true, citations: G }],
    ['owner, 2026-11-15: result + fleet_verdict dismiss-defects keeps its `defects` labels',
      res({ result_tool: 'fleet_verdict', result: { decision: 'dismiss-defects', notes: 'Flaky.', defects: ['D2'], citations: G } }),
      { kind: 'verdict', task: TASK, decision: 'dismiss-defects', notes: 'Flaky.', defects: ['D2'], citations: G }],
    ['D-P19(7): result + fleet_answer with no resolved rung → attempt-failed harness',
      res({ result_tool: 'fleet_answer', result: { answer: 'Yes.', citations: G } }),
      { kind: 'attempt-failed', task: TASK, failure: 'harness', handoff: 'fleetd could not take this fleet_answer: no question was resolved' }],
    ['stop → null', res({ ended_by: 'stop', handoff: 'h-stop' }), null],
    ['cancel → null', res({ ended_by: 'cancel', handoff: 'h-cancel' }), null],
  ];
  for (const [name, r, want] of rows) {
    it(name, () => {
      const got = endingToEvent(TASK, r);
      assert.deepEqual(got === null ? null : plain(got), want);
    });
  }

  it('D-P19(7): result + fleet_answer → answer, by the rung the caller resolved; a reason instead fails it (harness)', () => {
    const r = res({ result_tool: 'fleet_answer', result: { answer: 'Yes.', citations: G } });
    assert.deepEqual(plain(endingToEvent(TASK, r, undefined, { question: 4, by: 'fable' })!), { kind: 'answer', question: 4, answer: 'Yes.', by: 'fable' });
    const f = endingToEvent(TASK, r, undefined, 'question 4\'s rung is user, not a model rung') as { kind: string; failure?: string; handoff?: string };
    assert.deepEqual([f.kind, f.failure], ['attempt-failed', 'harness']);
    assert.match(f.handoff ?? '', /rung is user/);
  });

  it('no_result with no session ran → attempt-failed with no handoff', () => {
    const got = endingToEvent(TASK, res({ ended_by: 'no_result' }));
    assert.equal(got?.kind, 'attempt-failed');
    assert.equal((got as { handoff?: unknown }).handoff, undefined);
  });

  it('with pinned groups, a handoff\'s and an escalation\'s citations are those (G181)', () => {
    const pinned: CitationGroup[] = [{ header: 'the tests written', citations: [{ path: FILE, lines: [[1, 2]], rev: REV }] }];
    const h = endingToEvent(TASK, res({ result_tool: 'fleet_handoff', result: handoffArgs }), pinned);
    const e = endingToEvent(TASK, res({ result_tool: 'fleet_escalate', result: { reason: 'r', citations: G } }), pinned);
    assert.deepEqual((h as { citations: unknown }).citations, pinned);
    assert.deepEqual((e as { citations: unknown }).citations, pinned);
  });
});

describe('endings into the engine (N2–N8)', () => {
  it('D-P19(2): a local check\'s fleet_verdict passes the gate as a verdict and reaches the engine as one', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    const type = { ...spec.type, tools: [...spec.type.tools, 'fleet_verdict'] };
    // A judge-performed check (classify.ts roleRefusal); the gate reads the stored row.
    r.h.store.tasks.update(spec.task.id, { fn: 'check', performer: { kind: 'judge' } });
    const l = await launchTests(r, { task: { ...spec.task, fn: 'check', performer: { kind: 'judge' } }, attemptId: spec.attemptId, type });
    const args = { decision: 'escalate', notes: 'Out of scope.', notes_kind: 'clarification', citations: G };
    assert.equal(await r.esa.run(l.job, 'fleet_verdict', args), 'allow');
    assert.deepEqual(r.gate.checks.at(-1)!.call.input.notes, { kind: 'clarification', text: 'Out of scope.' }, 'the gate reads notes as the engine will');
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_verdict', result: args });
    await settle();
    const v = r.handled.find((e) => e.kind === 'verdict');
    assert.equal(v?.kind === 'verdict' ? v.decision : undefined, 'escalate');
    assert.ok(v?.kind === 'verdict' && v.citations.every((g) => g.citations.every((c) => c.rev === REV)), 'the gate\'s pinned groups');
  });

  for (const [rung, want] of [['judge', 'answer'], ['user', 'attempt-failed']] as const) {
    it(`D-P19(2), D-P19(7): a local fleet_answer takes the question's stored rung (${rung} → ${want})`, async () => {
      const r = rig();
      const { spec } = await testsSpec(r);
      const q = r.h.store.questions.create({ task: spec.task.id, question: 'Cover the empty input?', citations: [], rung });
      const type = { ...spec.type, tools: [...spec.type.tools, 'fleet_answer'] };
      const l = await launchTests(r, { task: { ...spec.task, node: '@question', fn: 'check', performer: { kind: 'judge' }, trigger: { question: q } }, attemptId: spec.attemptId, type });
      assert.deepEqual(l.delegated.spec.result_tools!.map((t) => t.name).includes('fleet_answer'), true, 'offered on a question rung to a type that lists it');
      r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_answer', result: { answer: 'Yes.', citations: [] } });
      await settle();
      const ev = r.handled.find((e) => e.kind === 'answer' || (e.kind === 'attempt-failed' && e.task === l.task.id));
      assert.equal(ev?.kind, want);
      if (ev?.kind === 'answer') assert.deepEqual(plain(ev), { kind: 'answer', question: q, answer: 'Yes.', by: 'judge' });
    });
  }

  it('N2, N3: a handoff reaches the engine once, with the gate\'s pinned citations; a repeat adds nothing', async () => {
    const r = rig();
    const l = await launchTests(r);
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', handoffArgs), 'allow');
    const check = r.gate.checks.at(-1)!.result;
    assert.ok(check?.allow && check.pinned, 'harness: the gate pinned the citations');
    assert.ok(check.pinned.every((g) => g.citations.every((c) => c.rev === REV)));
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_handoff', result: handoffArgs });
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_handoff', result: handoffArgs });
    await settle();
    const ended = forTask(r, l.task.id).filter((e) => e.kind === 'handoff');
    assert.deepEqual(ended.map((e) => plain(e)), [
      { kind: 'handoff', task: l.task.id, outcome: 'done', summary: 'Tests written.', citations: check.pinned },
    ]);
  });

  it('N2: a non-terminal state, ESA\'s `paused` after an answer included, is no ending, even carrying a result', async () => {
    const r = rig();
    const l = await launchTests(r);
    const mark = r.handled.length;
    // A stale `result` on a non-terminal snapshot: only the state says the job ended.
    const stale = { job: l.job, kind: 'code', sessions: 1, ended_by: 'no_result', handoff: 'h' } as PassThroughResult;
    r.esa.emit('job', r.esa.snap(l.job, 'paused', { paused_reason: 'answered; resuming', result: stale }));
    r.esa.emit('job', r.esa.snap(l.job, 'relaying', { result: stale }));
    await settle();
    assert.equal(r.handled.length, mark);
    assert.notEqual(l.handle.state(), 'ended');
    assert.equal(r.backend.live().length, 1);
  });

  for (const cls of ['router', 'auth'] as const) {
    it(`N4, N5: error/${cls} is an outage: no attempt used, the row stays running, the monitor told`, async () => {
      const r = rig();
      const l = await launchTests(r);
      const error = { class: cls, message: cls === 'auth' ? '401 invalid_api_key' : 'router unreachable' };
      r.esa.end(l.job, 'failed', { ended_by: 'error', error, handoff: 'h' });
      r.esa.end(l.job, 'failed', { ended_by: 'error', error, handoff: 'h' });   // the terminal snapshot repeats
      await settle();
      assert.deepEqual(forTask(r, l.task.id).map((e) => plain(e)), [{ kind: 'outage', task: l.task.id }]);
      const t = r.h.store.tasks.get(l.task.id)!;
      assert.equal(t.failed_attempts, 0);
      assert.equal(t.state, 'queued', 'the engine requeued it');
      assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'running', 'G29: the attempts row stays for the replacement');
      assert.deepEqual(r.monitor.reports, [error], 'reported once');
    });
  }

  it('N6: an attempt failure counts once and keeps the ending\'s handoff', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.end(l.job, 'done', { ended_by: 'no_result', handoff: 'what I did so far' });
    await settle();
    assert.deepEqual(forTask(r, l.task.id).map((e) => plain(e)),
      [{ kind: 'attempt-failed', task: l.task.id, failure: 'no_result', handoff: 'what I did so far' }]);
    const t = r.h.store.tasks.get(l.task.id)!;
    assert.equal(t.failed_attempts, 1);
    assert.equal(t.handoff, 'what I did so far');
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'failed', 'ended by the engine, once');
    assert.deepEqual(r.monitor.reports, []);
  });

  for (const how of ['stop', 'cancel'] as const) {
    it(`N7, N8: ${how} gives the engine nothing; the handle ends`, async () => {
      const r = rig();
      const l = await launchTests(r);
      const mark = r.handled.length;
      r.esa.end(l.job, how === 'stop' ? 'stopped' : 'cancelled', { ended_by: how, handoff: 'h' });
      await settle();
      assert.equal(r.handled.length, mark);
      assert.equal(l.handle.state(), 'ended');
      assert.deepEqual(r.backend.live(), []);
    });
  }
});

describe('questions (Q1–Q4)', () => {
  const input = { question: 'Should the test cover the empty input?', citations: [{ path: FILE, lines: '1-2' }] };

  async function asked(r: ReturnType<typeof rig>) {
    const l = await launchTests(r);
    assert.equal(await r.esa.run(l.job, 'ask_parent', input), 'allow');
    const check = r.gate.checks.at(-1)!.result;
    assert.ok(check?.allow && check.pinned, 'harness: the gate pinned the question\'s citations');
    return { l, pinned: check.pinned };
  }

  it('Q1: an agent question is one engine question with the pinned groups; the task parks needs-input', async () => {
    const r = rig();
    const { l, pinned } = await asked(r);
    const conv = askParentToGroups(input);
    assert.ok(conv.ok);
    assert.deepEqual(pinned.map((g) => g.header), conv.groups.map((g: CitationGroup) => g.header), 'harness: the converted groups');
    r.esa.ask(l.job, { id: 'q-1', text: input.question, citations: input.citations });
    r.esa.ask(l.job, { id: 'q-1', text: input.question, citations: input.citations });
    await settle();
    const qs = r.handled.filter((e) => e.kind === 'question');
    assert.deepEqual(qs.map((e) => plain(e)), [{ kind: 'question', task: l.task.id, question: input.question, citations: pinned }]);
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'needs-input');
    assert.equal(l.handle.state(), 'parked');
  });

  it('Q2: a harness question is no engine question', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.ask(l.job, { id: 'q-h', text: 'pi did not start twice: retry or cancel?', options: ['retry', 'cancel'], from: 'harness' });
    await settle();
    assert.equal(r.handled.filter((e) => e.kind === 'question').length, 0);
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'running');
  });

  it('Q3: deliverAnswer replies to the task\'s job with the answer; after the ending it does nothing', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.backend.deliverAnswer(r.h.store.tasks.get(l.task.id)!, 'Yes: cover it.');
    await settle();
    assert.deepEqual(r.esa.calls, [{ m: 'reply', id: l.job, text: 'Yes: cover it.' }]);
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel' });
    await settle();
    r.backend.deliverAnswer(r.h.store.tasks.get(l.task.id)!, 'Too late.');
    await settle();
    assert.equal(r.esa.calls.length, 1, 'no reply to an ended job');
  });

  it('Q4: the engine\'s answer reaches the job through deliverAnswer; the task runs again', async () => {
    const r = rig();
    r.h.ports.deliverAnswer = (t, a, key?: number) => r.backend.deliverAnswer(t, a, key);
    const { l } = await asked(r);
    r.esa.ask(l.job, { id: 'q-1', text: input.question, citations: input.citations });
    await settle();
    const q = r.h.store.questions.open(l.task.id)[0];
    assert.ok(q, 'harness: the engine opened the question');
    await r.h.engine.handle({ kind: 'answer', question: q.id, answer: 'Yes, cover it.', by: 'judge' });
    await settle();
    assert.deepEqual(r.esa.calls.filter((c) => c.m === 'reply'), [{ m: 'reply', id: l.job, text: 'Yes, cover it.' }]);
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'running');
    assert.equal(l.handle.state(), 'parked', 'harness: no snapshot yet since the answer');
    r.esa.emit('job', r.esa.snap(l.job, 'running'));
    await settle();
    assert.equal(l.handle.state(), 'running', 'the next running snapshot ends the park (B5)');

    // A second question (a new id) is a second engine question.
    const second = { question: 'And the null input?', citations: [{ path: FILE, lines: '2-3' }] };
    assert.equal(await r.esa.run(l.job, 'ask_parent', second), 'allow');
    r.esa.ask(l.job, { id: 'q-2', text: second.question, citations: second.citations });
    await settle();
    assert.deepEqual(r.handled.filter((e) => e.kind === 'question').map((e) => e.kind === 'question' && e.question),
      [input.question, second.question]);
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'needs-input');
  });
});

// Regression rows from 1c's implementation review 1 (the rules are in the header of src/esa/backend.ts):
//   S1 a stale attempt: once the engine ended the attempts row, the job's next call is denied and the job stopped
//      (handoff 'file'), the handle ends, and its later ending reaches the engine as nothing.
//   S2 a delegate that throws after its job's router failure was emitted: the monitor is told once, launch
//      rejects with an EsaLaunchError carrying the class, and the engine gets nothing.
//   S3 more than EARLY_CAP events before the job is known: the ending is still read.
describe('review regressions (S1–S3)', () => {
  it('S1: a job whose attempt row the engine ended is denied, stopped and ignored', async () => {
    const r = rig();
    const l = await launchTests(r);
    for (let i = 0; i < 4; i++) await r.esa.run(l.job, 'bash', { command: `false ${i}` }, { failed: true });
    await settle();
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'failed', 'harness: the streak ended the row');
    r.gate.attemptEnded(l.attemptId);   // what the daemon's onAttemptEnded does
    const v = await r.esa.run(l.job, 'bash', { command: 'echo hi' });
    assert.ok(typeof v === 'object' && v.deny === true, `denied, got ${JSON.stringify(v)}`);
    assert.deepEqual(r.esa.calls.filter((c) => c.m === 'stop'), [{ m: 'stop', id: l.job, opts: { handoff: 'file' } }]);
    assert.equal(l.handle.state(), 'ended');
    assert.deepEqual(r.backend.live(), []);
    const mark = r.handled.length;
    const v2 = await r.esa.run(l.job, 'fleet_handoff', handoffArgs);
    assert.ok(typeof v2 === 'object' && v2.deny === true);
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_handoff', result: handoffArgs });
    await settle();
    assert.equal(r.handled.length, mark, 'the old job\'s ending reaches the engine as nothing');
    assert.equal(r.esa.calls.filter((c) => c.m === 'stop').length, 1, 'stopped once');
  });

  it('S1: a non-terminal snapshot of a stale job stops it; nothing reaches the engine', async () => {
    const r = rig();
    const l = await launchTests(r);
    for (let i = 0; i < 4; i++) await r.esa.run(l.job, 'bash', { command: `false ${i}` }, { failed: true });
    await settle();
    const mark = r.handled.length;
    r.esa.ask(l.job, { id: 'q-9', text: 'Still there?' });
    await settle();
    assert.equal(r.handled.length, mark);
    assert.deepEqual(r.esa.calls.filter((c) => c.m === 'stop').map((c) => c.id), [l.job]);
    assert.equal(l.handle.state(), 'ended');
  });

  it('S2: a launch that fails on a router error tells the monitor once and rejects with the class', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    const error = { class: 'router' as const, message: 'router down' };
    let job = '';
    r.esa.duringDelegate = (j) => {
      job = j;
      r.esa.end(j, 'failed', { ended_by: 'error', error });
      throw new Error('router down');
    };
    r.handled.splice(0);
    await assert.rejects(r.backend.launch(spec), (e: unknown) => {
      assert.ok(e instanceof EsaLaunchError);
      assert.equal(e.class, 'router');
      assert.equal(e.job, job);
      assert.match(e.message, /router down/);
      return true;
    });
    await settle();
    assert.deepEqual(r.monitor.reports, [error]);
    assert.deepEqual(r.handled, []);
    assert.deepEqual(r.backend.live(), []);
  });

  it('S3: past EARLY_CAP buffered events the ending is still read', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    r.esa.duringDelegate = (j) => {
      for (let i = 0; i <= EARLY_CAP; i++) r.esa.event(j, { type: 'text', delta: 'x' });
      r.esa.end(j, 'failed', { ended_by: 'error', error: { class: 'harness', message: 'boom' }, handoff: 'h' });
    };
    r.handled.splice(0);
    const h = await r.backend.launch(spec);
    await settle();
    assert.equal(h.state(), 'ended');
    assert.deepEqual(r.backend.live(), []);
    assert.deepEqual(forTask(r, spec.task.id).map((e) => plain(e)),
      [{ kind: 'attempt-failed', task: spec.task.id, failure: 'harness', handoff: 'h' }]);
  });
});
