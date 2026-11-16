// Sub-item 4h: ClaudeBackend's outcomes and endings (src/anthropic/backend.ts; STEP-2-PLAN §3 Item 4 → 4h
// "outcomes per G435 and endings per G436"; DESIGN §4 Escalation, §5 Endpoint outage, §6 Anthropic agents and
// Questions, §11a "reads a run's outcome from result.is_error, not subtype"; SPIKE §14 items 1, 2, 7; G432, G435,
// G436, G439, G448, G458). The rig and the seam are in claude-rig.ts and backend.test.ts's header.
//
// Rules pinned here:
// N1  G435: an allowed result-tool call is the outcome at its tool_result (not is_error): fleet_verdict → `verdict`
//     { decision, notes, citations (the gate's pinned) }, fleet_handoff → `handoff` { outcome, summary, citations },
//     fleet_escalate → `escalate` { reason, to?, citations }. Then fleetd waits for the turn's `result` and closes
//     stdin (EOF ends -p); the handle ends; nothing else reaches the engine for the attempt. A process that lingers
//     after EOF gets SIGTERM OUTCOME_TERM_MS later and SIGKILL KILL_AFTER_TERM_MS after that.
// N1b An outcome recorded, then a crash or an outage before the turn's result: that outcome is the only engine event
//     (no attempt-failed, no outage).
// N2  G435: once an outcome is recorded, every further hook_callback of the attempt is denied with rule
//     `claude.outcome-recorded` (a tool_calls row) without the gate; the engine gets one outcome only.
// N3  G448: fleet_ask allowed → `question` { question, citations } at its tool_result; the turn's result leaves stdin
//     open and the handle 'waiting'; reply(text) writes text as a `next` turn; the next outcome ends it. One open
//     fleet_ask at a time: a second in the same message is denied and makes no second question.
// N4  G435: a turn that ends with no outcome and no open question gets one nudge (NUDGE_PRODUCE for a producer,
//     NUDGE_CHECK for a check: nudgeText of the run's offered tools, D-P19(2); priority 'next'; attempts.nudges + 1); a second such end is attempt-failed
//     `no_result`. A result-tool call that was denied (a producer's fleet_verdict: outside its --tools, G459) is no outcome.
// N5  G436 (read from is_error and the facts before it, never subtype): `error_max_turns` → attempt-failed `turns`.
// N6  An outage (api_retry frames, then a <synthetic> server_error, result success + is_error, exit 1) → `outage`
//     (no attempt used: the attempts row stays running), down(account, { kind: 'api' }), the row's handoff built
//     from the transcript (handoff.ts's header).
// N7  Auth (a <synthetic> 401 naming authentication / OAuth) → `outage`, down { kind: 'auth' }.
// N8  A rejected rate limit → `outage`, down { kind: 'rate', until: resetsAt × 1000 }, meter.rate with 'rejected'.
// N9  A crash (exit with no result, not killed by fleetd) → attempt-failed `harness` with the transcript handoff;
//     its stderr (redacted) is in a log line. A spawn that fails (the child's 'error') → attempt-failed `harness`;
//     the egress box is closed; launch still resolves (an ended handle). A child that exits while fleetd writes to
//     it (EPIPE) never crashes fleetd: stdin, stdout and stderr each have an 'error' listener.
// N10 G432: initialize's answer with hooks_applied false, a tokenSource other than CLAUDE_CODE_OAUTH_TOKEN, or an
//     apiProvider other than firstParty kills the process before any turn, down { kind: 'config' }, `outage` (no
//     attempt used); launch resolves an ended handle; the egress box is closed and every sessions row ended. No
//     initialize answer within 30 s (the clock's) → killed, attempt-failed `harness`.
// N11 G432's stream-side guard: a tool_use whose tool_result arrives with no hook_callback seen for its id (dontAsk
//     auto-allows Read/Grep/Glob if the hook were lost) kills the process: down { kind: 'config' }, `outage`.
//
// Gaps (proposed defaults, taken here): AttemptFailure (domain.ts) has no 'turns' yet: the implementer adds it
// (G436 names it; attempts.failure is unconstrained TEXT). G435's SIGTERM-after-EOF uses the fake's
// lingerAfterEof (added with G466). The owner's issue for auth and the engineer issue `anthropic-line:<account>` (G432) are not pinned here (the issue
// ports are 4k's wiring). An initialize timeout is `harness` (G432 lists only the three checks as config faults).
// `fleet_answer` (a question rung's answer) is not exercised: the basic tree has no ladder walk to a judge rung in
// the rig; it maps as `answer` like the others.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { HANDOFF_HEADER } from '../../src/anthropic/handoff.ts';
import { KILL_AFTER_TERM_MS, OUTCOME_TERM_MS, nudgeText } from '../../src/anthropic/backend.ts';

/** D-P19(2): the nudges built from the offered tools (nudgeText) for the basic tree's producer and judge. */
const NUDGE_PRODUCE = 'End with mcp__fleet__fleet_handoff (or mcp__fleet__fleet_ask or mcp__fleet__fleet_escalate): your turn ended with no outcome.';
const NUDGE_CHECK = 'End with mcp__fleet__fleet_verdict (or mcp__fleet__fleet_escalate): your turn ended with no outcome.';
import {
  P, advance, ended, events, exited, launchAt, report, rig, rowsWithRule, scenario, sleep, tokenSweep, waitFor,
  waitReport, type Rig,
} from './claude-rig.ts';

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const VERDICT = { tool: P('fleet_verdict'), input: { decision: 'accept', notes: 'fine', citations: [] }, output: 'Recorded. Stop now.', id: 'toolu_verdict' };
const HANDOFF = { tool: P('fleet_handoff'), input: { outcome: 'done', summary: 'facts gathered', citations: [] }, output: 'Handoff recorded. Stop now.', id: 'toolu_handoff' };
const outcomes = (rr: Rig) => rr.handled.filter((e) => ['verdict', 'handoff', 'escalate', 'attempt-failed', 'outage'].includes(e.kind));

describe('D-P19(2): nudgeText names the offered ending tools', () => {
  it('in a fixed order, the first as "End with", the rest in "(or ...)"; git tools and built-ins never', () => {
    const P = (n: string) => `mcp__fleet__${n}`;
    assert.equal(nudgeText(['Read', P('fleet_escalate'), P('fleet_git_log'), P('fleet_handoff')]),
      'End with mcp__fleet__fleet_handoff (or mcp__fleet__fleet_escalate): your turn ended with no outcome.');
    assert.equal(nudgeText([P('fleet_answer'), P('fleet_escalate')]),
      'End with mcp__fleet__fleet_answer (or mcp__fleet__fleet_escalate): your turn ended with no outcome.');
  });
});

describe('N1–N2 outcomes (G435)', () => {
  it('N1: a judge\'s fleet_verdict → verdict; stdin closed after the result; the handle ends', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ text: 'all good' }, VERDICT], result: 'done' }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'verdict', task: l.task.id, decision: 'accept', notes: 'fine', citations: [] }]);
    const rep = await waitReport(r, (x) => x.exit !== null, 'the fake to exit');
    assert.equal(rep.exit?.why, 'eof', 'ended by fleetd closing stdin');
    const eof = rep.received.findIndex((x) => x.type === 'eof');
    assert.ok(eof >= 0 && rep.results.length === 1 && rep.results[0]!.at <= rep.received[eof]!.at, 'EOF after the turn\'s result');
    tokenSweep(r);
  });

  it('N1 (owner, 2026-11-15): fleet_verdict keeps its `defects` labels for the engine (the gate checks them on a rung\'s dismissal)', async () => {
    r = rig();
    // An allowed verdict carries them through as any other field; here a judge check's accept (the gate allows it).
    const dismiss = { ...VERDICT, input: { decision: 'accept', notes: 'flaky', defects: ['D2'], citations: [] } };
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [dismiss], result: 'done' }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'verdict', task: l.task.id, decision: 'accept', notes: 'flaky', defects: ['D2'], citations: [] }]);
    tokenSweep(r);
  });

  it('N1: a producer\'s fleet_handoff → handoff', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [HANDOFF] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'handoff', task: l.task.id, outcome: 'done', summary: 'facts gathered', citations: [] }]);
    tokenSweep(r);
  });

  it('N1: fleet_escalate → escalate with its reason and to', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [
      { tool: P('fleet_escalate'), input: { reason: 'the card contradicts itself', to: 'user', citations: [] }, output: 'Recorded. Stop now.' },
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'escalate', task: l.task.id, reason: 'the card contradicts itself', to: 'user', citations: [] }]);
    tokenSweep(r);
  });

  it('N2: after the outcome every callback is denied claude.outcome-recorded without the gate; one outcome event', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      VERDICT,
      { tool: 'Read', input: { file_path: `${r.dirs.worktree}/src/a.ts` }, id: 'toolu_after' },
      { ...VERDICT, id: 'toolu_verdict_2', input: { decision: 'send-back', target: 'tests', notes: 'no', citations: [] } },
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(r.gate.checks.length, 1, 'only the first verdict reached the gate');
    const rep = report(r);
    for (const id of ['toolu_after', 'toolu_verdict_2']) {
      assert.equal(rep.hookCalls.find((h) => h.toolUseId === id)?.decision, 'deny', id);
      assert.ok(rowsWithRule(r, l.spec.attemptId, 'claude.outcome-recorded').some((x) => x.call_id === id), `${id}'s row`);
    }
    assert.equal(outcomes(r).length, 1);
    assert.equal(events(r, 'verdict').length, 1);
    tokenSweep(r);
  });
});

describe('N1b an outcome, then the process dies (G435, G466)', () => {
  const only = (rr: Rig, kind: string) => {
    const k = outcomes(rr).map((e) => e.kind);
    assert.deepEqual(k, [kind], `exactly one ${kind} and no attempt-failed or outage: ${JSON.stringify(k)}`);
  };

  it('a verdict recorded, then a crash before the result: the verdict only', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [VERDICT, { crash: { code: 3 } }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await sleep(100);
    only(r, 'verdict');
    tokenSweep(r);
  });

  it('a handoff recorded, then an outage before the result: the handoff only', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [HANDOFF, { apiRetry: 2 }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await sleep(100);
    only(r, 'handoff');
    tokenSweep(r);
  });

  it('G435: a process lingering after EOF gets SIGTERM OUTCOME_TERM_MS later, SIGKILL KILL_AFTER_TERM_MS after that', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ lingerAfterEof: true, ignoreSigterm: true, turns: [{ steps: [VERDICT] }] })]);
    await waitReport(r, (x) => x.received.some((f) => f.type === 'eof'), 'stdin closed after the result');
    await advance(r, OUTCOME_TERM_MS - 1);
    assert.ok(!report(r).signals.some((x) => x.signal === 'SIGTERM'), 'no SIGTERM yet');
    await advance(r, 1);
    await waitReport(r, (x) => x.signals.some((s) => s.signal === 'SIGTERM'), 'SIGTERM');
    await advance(r, KILL_AFTER_TERM_MS - 1);
    assert.equal(r.spawned[0]!.child.signalCode, null, 'not killed yet');
    await advance(r, 1);
    assert.equal((await exited(r)).signal, 'SIGKILL');
    await waitFor(() => ended(l.handle), 'the handle to end');
    only(r, 'verdict');
    tokenSweep(r);
  });
});

describe('N3 questions (G448)', () => {
  it('fleet_ask → question; the handle waits with stdin open; reply is a next turn; the next outcome ends it', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ tool: P('fleet_ask'), input: { question: 'Which module owns parsing?', citations: [] }, output: 'Question sent; stop now.' }] },
      { steps: [HANDOFF] },
    ] })]);
    await waitFor(() => events(r!, 'question').length === 1, 'the question');
    assert.deepEqual(events(r, 'question'), [{ kind: 'question', task: l.task.id, question: 'Which module owns parsing?', citations: [] }]);
    await waitReport(r, (x) => x.results.length === 1, 'the turn\'s result');
    await waitFor(() => l.handle.state() === 'waiting', 'the handle to wait');
    await sleep(100);
    const rep = report(r);
    assert.ok(!rep.received.some((x) => x.type === 'eof'), 'stdin stays open');
    assert.equal(rep.exit, null, 'the process lives');
    assert.equal(rep.turns.length, 1, 'no nudge while a question is open');
    await l.handle.reply('src/parse.ts owns it');
    const rep2 = await waitReport(r, (x) => x.turns.length === 2, 'the answer turn');
    assert.match(rep2.turns[1]!.text, /src\/parse\.ts owns it/);
    assert.equal(rep2.turns[1]!.priority, 'next');
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });

  it('one open fleet_ask at a time: a second in the same message is denied', async () => {
    r = rig();
    const ask = (id: string, q: string) => ({ tool: P('fleet_ask'), input: { question: q, citations: [] }, id, output: 'Question sent; stop now.' });
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ parallel: [ask('toolu_q1', 'first?'), ask('toolu_q2', 'second?')] }] }] })]);
    await waitFor(() => events(r!, 'question').length >= 1, 'a question');
    await waitReport(r, (x) => x.results.length === 1, 'the turn\'s result');
    await sleep(100);
    assert.equal(events(r, 'question').length, 1, 'one question');
    const d = report(r).hookCalls.map((h) => h.decision).sort();
    assert.deepEqual(d, ['allow', 'deny']);
    await l.handle.cancel();
    tokenSweep(r);
  });
});

describe('N4 no outcome (G435)', () => {
  it('a producer: one nudge at next (NUDGE_PRODUCE, nudges 1), then attempt-failed no_result', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ text: 'thinking about it' }] }, { steps: [{ text: 'still thinking' }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const rep = report(r);
    assert.equal(rep.turns.length, 2);
    assert.equal(rep.turns[1]!.text, NUDGE_PRODUCE);
    assert.equal(rep.turns[1]!.priority, 'next');
    assert.equal(r.h.store.attempts.get(l.spec.attemptId)?.nudges, 1);
    assert.deepEqual(outcomes(r).map((e) => [e.kind, (e as { failure?: unknown }).failure]), [['attempt-failed', 'no_result']]);
    tokenSweep(r);
  });

  it('a check gets NUDGE_CHECK; a producer\'s fleet_verdict (denied) is no outcome', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ text: 'hm' }] }, { steps: [VERDICT] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(report(r).turns[1]!.text, NUDGE_CHECK);
    assert.equal(events(r, 'verdict').length, 1);
    await r.close();

    r = rig();
    const l2 = await launchAt(r, 'facts', [scenario({ strict: false, turns: [{ steps: [{ ...VERDICT, id: 'toolu_bad_verdict' }] }, { steps: [HANDOFF] }] })]);
    await waitFor(() => ended(l2.handle), 'the attempt to end');
    assert.equal(events(r, 'verdict').length, 0, 'the denied verdict is no outcome');
    assert.equal(report(r).turns[1]!.text, NUDGE_PRODUCE, 'so the turn ended with none: a nudge');
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
});

describe('N5–N8 endings read from is_error (G436)', () => {
  it('N5: error_max_turns → attempt-failed turns', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ text: 'a' }, { end: 'max_turns' }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const f = outcomes(r);
    assert.equal(f.length, 1);
    assert.equal(f[0]!.kind, 'attempt-failed');
    assert.equal((f[0] as { failure: unknown }).failure, 'turns');
    tokenSweep(r);
  });

  it('N6: an outage → outage, no attempt used, down api, the transcript handoff on the row', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ text: 'I read the card and began' }, { apiRetry: 3 }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'outage', task: l.task.id }]);
    assert.deepEqual(r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'api']]);
    const row = r.h.store.attempts.get(l.spec.attemptId)!;
    assert.equal(row.state, 'running', 'no attempt used');
    assert.equal(typeof row.handoff, 'string');
    assert.ok((row.handoff as string).startsWith(HANDOFF_HEADER));
    assert.match(row.handoff as string, /I read the card and began/);
    tokenSweep(r);
  });

  it('N7: an auth failure → outage, down auth', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ synthetic: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token."}}',
      error: 'authentication_failed', apiErrorStatus: 401, exitCode: 1 }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'outage', task: l.task.id }]);
    assert.deepEqual(r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'auth']]);
    tokenSweep(r);
  });

  it('N8: a rejected rate limit → outage, down rate until resetsAt, meter.rate rejected', async () => {
    r = rig();
    const resetsAt = 1_900_000_000;
    const l = await launchAt(r, 'facts', [scenario({ rateLimitPerTurn: false, turns: [{ steps: [{ rateLimit: { status: 'rejected', resetsAt } }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(outcomes(r), [{ kind: 'outage', task: l.task.id }]);
    assert.deepEqual(r.downs, [{ account: 'owner', why: { kind: 'rate', until: resetsAt * 1000 } }]);
    assert.ok(r.meter.rates.some((x) => x.r.status === 'rejected' && x.r.resetsAt === resetsAt));
    tokenSweep(r);
  });
});

describe('N9 crashes and spawn failures', () => {
  it('a crash → attempt-failed harness with the transcript handoff; stderr in a log line', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ text: 'partway through' }, { crash: { code: 3, stderr: 'BOOM-the-engine-fell-over' } }] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const f = outcomes(r);
    assert.equal(f.length, 1);
    const e = f[0] as { kind: string; failure?: unknown; handoff?: unknown };
    assert.equal(e.kind, 'attempt-failed');
    assert.equal(e.failure, 'harness');
    assert.ok(typeof e.handoff === 'string' && e.handoff.startsWith(HANDOFF_HEADER));
    assert.ok(r.logs.some((x) => JSON.stringify(x).includes('BOOM-the-engine-fell-over')), 'stderr is logged on a crash');
    tokenSweep(r);
  });

  it('a spawn that fails → attempt-failed harness; the egress box closed; launch resolves an ended handle', async () => {
    r = rig();
    r.spawnOverride = () => spawn('/nonexistent/fleetd-test-bwrap', [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const uncaught: unknown[] = [];
    const on = (e: unknown): void => { uncaught.push(e); };
    process.on('uncaughtException', on);
    try {
      const l = await launchAt(r, 'facts', []);
      await waitFor(() => ended(l.handle), 'the attempt to end');
      assert.deepEqual(outcomes(r).map((e) => [e.kind, (e as { failure?: unknown }).failure]), [['attempt-failed', 'harness']]);
      assert.equal(r.egress.closed.length, 1);
      assert.deepEqual(uncaught, []);
    } finally {
      process.off('uncaughtException', on);
    }
    tokenSweep(r, { spawnedExpected: false });
  });

  it('a child that exits while fleetd writes (EPIPE) never crashes fleetd', async () => {
    r = rig();
    r.spawnOverride = () => spawn(process.execPath, ['-e', 'process.stdin.destroy(); process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const uncaught: unknown[] = [];
    const on = (e: unknown): void => { uncaught.push(e); };
    process.on('uncaughtException', on);
    try {
      const l = await launchAt(r, 'facts', []);
      await waitFor(() => ended(l.handle), 'the attempt to end');
      await sleep(100);
      assert.deepEqual(outcomes(r).map((e) => [e.kind, (e as { failure?: unknown }).failure]), [['attempt-failed', 'harness']]);
      assert.deepEqual(uncaught, []);
    } finally {
      process.off('uncaughtException', on);
    }
    tokenSweep(r, { spawnedExpected: false });
  });
});

describe('N10–N11 the launch checks (G432)', () => {
  const cases: [string, NonNullable<Parameters<typeof scenario>[0]['initialize']>][] = [
    ['hooks_applied false', { hooksApplied: false }],
    ['tokenSource ANTHROPIC_API_KEY', { tokenSource: 'ANTHROPIC_API_KEY' }],
    ['apiProvider bedrock', { apiProvider: 'bedrock' }],
  ];
  for (const [name, init] of cases) {
    it(`N10: ${name} → killed before any turn, down config, outage`, async () => {
      r = rig();
      const l = await launchAt(r, 'judge-tests', [scenario({ initialize: init, turns: [{ steps: [VERDICT] }] })]);
      assert.ok(ended(l.handle), 'launch resolves an ended handle');
      await exited(r);
      const rep = report(r);
      assert.deepEqual(rep.turns, [], 'no turn was written');
      assert.deepEqual(r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'config']]);
      assert.deepEqual(outcomes(r), [{ kind: 'outage', task: l.task.id }]);
      assert.equal(r.h.store.attempts.get(l.spec.attemptId)?.state, 'running', 'no attempt used');
      assert.deepEqual(r.gate.checks, []);
      await waitFor(() => r!.egress.closed.length === 1, 'the egress box closed');
      assert.ok(r.h.store.attempts.sessions(l.spec.attemptId).every((x) => x.ended_at !== null), 'every sessions row ended');
      tokenSweep(r);
    });
  }

  it('N10: no initialize answer within 30 s → killed, attempt-failed harness', async () => {
    r = rig();
    const launching = launchAt(r, 'judge-tests', [scenario({ initialize: { respond: false } })]);
    await waitReport(r, (x) => x.initialize !== null, 'initialize to be sent');
    await advance(r, 29_999);
    assert.equal(report(r).exit, null, 'still alive at 29.999 s');
    await advance(r, 1);
    const l = await launching;
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await exited(r);
    assert.deepEqual(outcomes(r).map((e) => [e.kind, (e as { failure?: unknown }).failure]), [['attempt-failed', 'harness']]);
    tokenSweep(r);
  });

  it('N11: a tool_result with no hook_callback seen kills the process: down config, outage', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      { tool: 'Grep', input: { pattern: 'x', path: r.dirs.worktree }, id: 'toolu_nohook', skipHook: true }, { sleepMs: 2000 }, VERDICT,
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await exited(r);
    assert.deepEqual(r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'config']]);
    assert.deepEqual(outcomes(r), [{ kind: 'outage', task: l.task.id }]);
    assert.equal(events(r, 'verdict').length, 0);
    tokenSweep(r);
  });

  it('N11b: a tool_result with no tool_use_id trips the same guard (owner, 2026-11-05)', async () => {
    r = rig();
    const noId = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] },
      parent_tool_use_id: null, session_id: 'fake', uuid: 'u-noid' });
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ raw: noId }, { sleepMs: 2000 }, VERDICT] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await exited(r);
    assert.deepEqual(r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'config']]);
    assert.deepEqual(outcomes(r), [{ kind: 'outage', task: l.task.id }]);
    assert.equal(events(r, 'verdict').length, 0);
    tokenSweep(r);
  });
});

// Appended with 4h's review rulings (2026-11-04, orchestrator):
// N12 The engine's own input-validation refusal (measured on 2.1.318: a Read with `{}` gets an is_error tool_result
//     `<tool_use_error>InputValidationError: …</tool_use_error>` and no PreToolUse fires) is no lost hook: it is
//     logged, written as an `engine` tool_calls row, no account goes down and the attempt goes on; before an outcome
//     and after one. Every other hook-less result still trips G432's guard (N11).
// N13 Exactly one ending per launch, through one guarded path: a fault (G432's guard) while a model stop is pending
//     resolves the stop (with G445's handoff) and the backend sends no engine event itself; a fault while a trip's
//     stop is pending ends the launch as outage (no attempt used, down config), the only ending: the owner's ruling,
//     2026-11-04 14:23 (the cause is fleetd's line, not the worker's behaviour).
describe('N12b the engine\'s unknown-tool refusal (3l L2) is no lost hook only for a name not on the line', () => {
  it('a name not on the line: an engine row, no down, the attempt goes on to its verdict', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      { unknown: { tool: 'unknown_tool', id: 'toolu_unknown' } }, VERDICT,
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(r.downs, [], 'no account down');
    assert.deepEqual(outcomes(r).map((e) => e.kind), ['verdict']);
    const rows = r.h.store.attempts.toolCalls(l.spec.attemptId).filter((x) => x.call_id === 'toolu_unknown');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.verdict, 'engine');
    assert.equal(rows[0]!.is_error, true);
    tokenSweep(r);
  });

  it('a name on the line (Read): the lost-hook guard still trips (down config, no verdict)', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      { unknown: { tool: 'Read', id: 'toolu_spoof' } }, VERDICT,
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(r.downs.map((d) => d.why.kind), ['config']);
    assert.ok(!outcomes(r).some((e) => e.kind === 'verdict'), 'no verdict');
    tokenSweep(r);
  });
});

describe('N12 the engine\'s input-validation refusal is no lost hook', () => {
  it('before an outcome: an engine row, no down, the attempt goes on to its verdict', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      { invalid: { tool: 'Read', id: 'toolu_invalid' } }, VERDICT,
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.deepEqual(r.downs, [], 'no account down');
    assert.deepEqual(outcomes(r).map((e) => e.kind), ['verdict']);
    const rows = r.h.store.attempts.toolCalls(l.spec.attemptId).filter((x) => x.call_id === 'toolu_invalid');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.verdict, 'engine');
    assert.equal(rows[0]!.tool, 'Read');
    assert.equal(rows[0]!.is_error, true);
    assert.equal(report(r).exit?.why, 'eof', 'ended by fleetd closing stdin, not killed');
    tokenSweep(r);
  });

  it('after an outcome: no down, no second ending, the process ends by EOF', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      VERDICT, { invalid: { tool: 'Read', id: 'toolu_invalid_after' } },
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await sleep(50);
    assert.deepEqual(r.downs, []);
    assert.deepEqual(outcomes(r).map((e) => e.kind), ['verdict']);
    assert.equal(report(r).exit?.why, 'eof');
    tokenSweep(r);
  });
});

describe('N13 one ending per launch', () => {
  const readOf = (rr: Rig, id: string) => ({ tool: 'Read', input: { file_path: `${rr.dirs.worktree}/src/a.ts` }, id, output: 'x' });
  const lostHook = (rr: Rig, id: string) => ({ tool: 'Grep', input: { pattern: 'x', path: rr.dirs.worktree }, id, skipHook: true });

  it('a fault while a model stop is pending: the stop resolves with the transcript handoff; no engine event', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ text: 'FAULT-TEXT: working' }, { sleepMs: 400 }, lostHook(r, 'toolu_lost')] },
      { steps: [{ sleepMs: 1_000_000_000 }] },   // the handoff request's turn: says nothing before the kill
    ] })]);
    await waitReport(r, (x) => x.turns.length === 1, 'the first turn');
    await sleep(50);
    const out = await l.handle.stop({ handoff: 'model' });
    assert.ok(out.handoff?.startsWith(HANDOFF_HEADER), 'the transcript handoff');
    assert.match(out.handoff ?? '', /FAULT-TEXT: working/);
    await waitFor(() => ended(l.handle), 'the handle to end');
    await sleep(50);
    assert.deepEqual(r.downs.map((d) => d.why.kind), ['config'], 'the fault is still the account\'s');
    assert.deepEqual(outcomes(r), [], 'the stop\'s caller acts: no outage, no attempt-failed from the backend');
    tokenSweep(r);
  });

  it('a fault while a trip\'s stop is pending: outage is the one ending, no attempt used', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [readOf(r, 'toolu_l0'), readOf(r, 'toolu_l1'), readOf(r, 'toolu_l2'), lostHook(r, 'toolu_lost')] },
      { steps: [{ tool: P('fleet_handoff'), input: { outcome: 'blocked', summary: 'never reached', citations: [] } }] },
    ] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    await sleep(100);
    assert.deepEqual(r.downs.map((d) => d.why.kind), ['config']);
    const ends = outcomes(r);
    assert.deepEqual(ends, [{ kind: 'outage', task: l.task.id }], JSON.stringify(ends.map((e) => e.kind)));
    assert.equal(events(r, 'attempt-failed').length, 0, 'no attempt-failed: the trip sends nothing after the fault');
    tokenSweep(r);
  });
});
