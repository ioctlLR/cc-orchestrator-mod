// Sub-item 3c: the write freeze around a result tool (src/anthropic/backend.ts; STEP-3-PLAN §3 3c "the write freeze",
// §1 "Output routes": "Once the outcome is recorded every further call is denied (G435), so the validated file cannot
// change before the process ends"; STEP-2-PLAN G435; G471, G472). The rig and the seam are claude-rig.ts's and
// backend.test.ts's header; the out-artifact check itself is test/policy/gate-out-artifact.test.ts's.
//
// Why: a producer writes cards.json (or a spec, a revised file) into its artifact dir with the engine's Write/Edit
// (3c), and the gate validates that file at the handoff's hook. One assistant message can carry a `fleet_handoff`
// and a `Write` side by side. The fake sends a hook_callback for each before either tool_result (its runTools); that
// order is the fake's, not measured: the real engine may serialise non-concurrent tools (hook, run, result, then the
// next hook), in which case F1 and F3's races never arise and these rules cost nothing. G510's probe (3c) will show
// which. G435's
// outcome-recorded deny only starts at the handoff's tool_result. Without a freeze a write could land after the check
// read the file, so the list the spawn reads would not be the list the gate passed.
//
// Seam: ClaudeBackend as built; RULES gains 'claude.write-in-flight' (proposed G514, below). "A file-write callback"
// is a call the policy classifies `file-write` (Write, Edit, MultiEdit, NotebookEdit); "a result tool" is gate.ts's
// RESULT_TOOLS (fleet_handoff, fleet_ask, fleet_verdict, fleet_answer, fleet_escalate), by bare name.
//
// Rules pinned here:
// F1  (plan, G435, G471; widened by proposed G513) From the moment a result-tool call's hook_callback ARRIVES (its
//     check in flight, then allowed), every further file-write callback of the attempt is denied with rule
//     `claude.outcome-recorded` (a tool_calls row with the call's id, the fake sees `deny`). The plan says "from the
//     moment … is allowed"; G513 starts it at the arrival, because a write whose hook is allowed while the result
//     tool's check is still in flight (the gate awaits the tree, G270) can land after the check read the file. The
//     tests hold the result tool's check on its tree (blockTree) so the write's hook is answered while it is in flight.
//     Orchestrator ruling (2026-11-05, amends G513): only an outcome freezes for good: fleet_handoff, fleet_escalate,
//     and fleet_verdict / fleet_answer for types that hold them. `fleet_ask` is not an outcome (reply() continues the
//     same run, backend.ts `reply`): its freeze lasts only until the question is answered; after reply(), a write in
//     the artifact dir is allowed again.
// F2  The freeze lifts if that result tool is denied: a later write is allowed again (the writer fixes cards.json and
//     hands off again in its own turn, §1 "a bad list is denied in the writer's own turn").
// F3  (proposed G514) The reverse order: a result-tool hook_callback that arrives while an earlier file-write of the
//     attempt was not denied and has no tool_result yet is denied `claude.write-in-flight` ("a file write is still
//     running; call <tool> again once it has finished"), so the check never reads a file mid-write. It is no outcome;
//     the turn ends without one, gets G435's nudge, and the next turn's handoff is the outcome. Any tool_result of
//     the write clears it, an is_error one included (an Edit whose old_string did not match).
// F4  Only file writes freeze: a Read beside an in-flight handoff is answered by the policy as usual (allow).
// F5  Controls: a Write in the artifact dir with no result tool around is allowed (3c's evaluate rule, so the denies
//     above are the freeze's, not the policy's); a Write after the handoff's tool_result is `claude.outcome-recorded`
//     (G435, as built).
// F6  The same for a check node's reviser (G472: judge and Fable hold Write for the revised file): a fleet_verdict
//     and a Write in one message, the verdict first → the Write denied `claude.outcome-recorded`.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AgentType } from '../../src/config/types.ts';
import { RULES } from '../../src/policy/evaluate.ts';
import {
  P, blockTree, ended, events, launchAt, report, rig, rowsWithRule, scenario, sleep, tokenSweep, waitFor, waitReport, type Rig,
} from './claude-rig.ts';

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const CITES = [{ header: 'the parser', citations: [{ path: 'src/a.ts', lines: [[1, 2]] }] }];
const handoffStep = (id: string, citations: unknown = CITES) =>
  ({ tool: P('fleet_handoff'), id, output: 'Handoff recorded. Stop now.', input: { outcome: 'done', summary: `summary ${id}`, citations } });
const writeStep = (rr: Rig, id: string, durationMs = 0) =>
  ({ tool: 'Write', id, durationMs, input: { file_path: path.join(rr.dirs.artifacts, 'cards.json'), content: '[]' } });
const editStep = (rr: Rig, id: string) =>
  ({ tool: 'Edit', id, input: { file_path: path.join(rr.dirs.artifacts, 'cards.json'), old_string: '[', new_string: '[ ' } });

/** The type with Write and Edit added (3k gives the producers Write; G472 the judge and Fable). */
const withWrite = (rr: Rig, name: 'fact-gatherer' | 'judge'): AgentType => {
  const t = rr.h.cfg.agents.get(name) as AgentType;
  return { ...t, tools: [...t.tools, 'Write', 'Edit'] };
};

const decision = (rr: Rig, id: string): string | undefined => report(rr).hookCalls.find((h) => h.toolUseId === id)?.decision;
const decided = (rr: Rig, id: string, what: string) =>
  waitReport(rr, (x) => x.hookCalls.some((h) => h.toolUseId === id && h.decision !== undefined), `${id}'s hook answered (${what})`);
const ruleOfRow = (rr: Rig, attempt: number, id: string): string | null | undefined =>
  rr.h.store.attempts.toolCalls(attempt).find((c) => c.call_id === id)?.rule;

describe('RULES', () => {
  it('RULES includes claude.write-in-flight (G514)', () => assert.ok((RULES as readonly string[]).includes('claude.write-in-flight')));
});

describe('F5 controls', () => {
  it('a Write in the artifact dir, then a handoff, in sequence: both allowed; one handoff', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [writeStep(r, 'toolu_w'), handoffStep('toolu_h')] }] })],
      { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_w'), 'allow', 'the policy allows an artifact-dir write (3c)');
    assert.equal(decision(r, 'toolu_h'), 'allow');
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
  it('a Write after the handoff\'s tool_result: claude.outcome-recorded (G435, as built)', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [handoffStep('toolu_h'), writeStep(r, 'toolu_w')] }] })],
      { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_w'), 'deny');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_w'), 'claude.outcome-recorded');
    tokenSweep(r);
  });
});

describe('F1 a handoff and a write in one message, the handoff first (G435, G471, G513)', () => {
  for (const tool of ['Write', 'Edit'] as const) {
    it(`${tool} beside an in-flight handoff → denied claude.outcome-recorded; the handoff is the outcome`, async () => {
      r = rig();
      const release = blockTree(r);
      const w = tool === 'Write' ? writeStep(r, 'toolu_w') : editStep(r, 'toolu_w');
      const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ parallel: [handoffStep('toolu_h'), w] }] }] })],
        { type: withWrite(r, 'fact-gatherer') });
      await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_h'), 'the handoff at the gate');
      await decided(r, 'toolu_w', 'while the handoff is in flight');
      assert.equal(decision(r, 'toolu_h'), undefined, 'the handoff is still in flight');
      release();
      await waitFor(() => ended(l.handle), 'the attempt to end');
      assert.equal(decision(r, 'toolu_w'), 'deny');
      assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_w'), 'claude.outcome-recorded');
      assert.equal(decision(r, 'toolu_h'), 'allow');
      assert.equal(events(r, 'handoff').length, 1);
      tokenSweep(r);
    });
  }

  it('the handoff already allowed (no tree wait), its tool_result not yet: the write is denied too', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ parallel: [
      { ...handoffStep('toolu_h', []), durationMs: 300 }, writeStep(r, 'toolu_w'),
    ] }] }] })], { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_w'), 'deny');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_w'), 'claude.outcome-recorded');
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
});

describe('F2 a denied result tool lifts the freeze', () => {
  it('a handoff denied gate.citations, then a Write, then a good handoff: the Write allowed, one handoff', async () => {
    r = rig();
    const bad = handoffStep('toolu_bad', [{ header: '', citations: [{ path: 'src/a.ts', lines: [[1, 1]] }] }]);
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [bad, writeStep(r, 'toolu_w'), handoffStep('toolu_h')] }] })],
      { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_bad'), 'deny');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_bad'), 'gate.citations');
    assert.equal(decision(r, 'toolu_w'), 'allow', 'the freeze lifted with the deny');
    assert.equal(decision(r, 'toolu_h'), 'allow');
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
});

describe('F3 a write and a handoff in one message, the write first (G514)', () => {
  it('the handoff is denied claude.write-in-flight while the Write runs; the nudged turn\'s handoff is the outcome', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [{ parallel: [writeStep(r, 'toolu_w', 400), handoffStep('toolu_h1')] }] },
      { steps: [handoffStep('toolu_h2')] },
    ] })], { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_w'), 'allow');
    assert.equal(decision(r, 'toolu_h1'), 'deny');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_h1'), 'claude.write-in-flight');
    assert.equal(decision(r, 'toolu_h2'), 'allow');
    const hs = events(r, 'handoff');
    assert.equal(hs.length, 1);
    assert.match(String((hs[0] as { summary?: unknown }).summary), /toolu_h2/);
    tokenSweep(r);
  });
  it('a failed Edit (is_error tool_result) clears the in-flight write: the next handoff is allowed', async () => {
    r = rig();
    const failing = { ...editStep(r, 'toolu_e'), isError: true, output: 'String to replace not found in file.' };
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [failing, handoffStep('toolu_h')] }] })],
      { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_e'), 'allow', 'the policy allowed the Edit; the engine failed it');
    assert.equal(decision(r, 'toolu_h'), 'allow');
    assert.equal(rowsWithRule(r, l.spec.attemptId, 'claude.write-in-flight').length, 0);
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
  it('control: a denied Write does not hold the handoff back', async () => {
    r = rig();
    const outside = { tool: 'Write', id: 'toolu_w', input: { file_path: path.join(r.dirs.worktree, 'src/a.ts'), content: 'x' } };
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ parallel: [outside, handoffStep('toolu_h')] }] }] })],
      { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_w'), 'deny');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_w'), 'write.read-only');
    assert.equal(decision(r, 'toolu_h'), 'allow');
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
});

describe('F4 only file writes freeze', () => {
  it('a Read beside an in-flight handoff is allowed', async () => {
    r = rig();
    const release = blockTree(r);
    const read = { tool: 'Read', id: 'toolu_r', input: { file_path: path.join(r.dirs.worktree, 'src/a.ts') } };
    const l = await launchAt(r, 'facts', [scenario({ turns: [{ steps: [{ parallel: [handoffStep('toolu_h'), read] }] }] })],
      { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_h'), 'the handoff at the gate');
    await decided(r, 'toolu_r', 'while the handoff is in flight');
    release();
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_r'), 'allow');
    assert.equal(rowsWithRule(r, l.spec.attemptId, 'claude.outcome-recorded').length, 0);
    tokenSweep(r);
  });
});

describe('fleet_ask is not an outcome (ruling amending G513)', () => {
  it('a fleet_ask allowed, answered by reply(): a Write in the artifact dir is allowed again, then the handoff', async () => {
    r = rig();
    const ask = { tool: P('fleet_ask'), id: 'toolu_q', output: 'Question sent; stop now.', input: { question: 'one card or two?', citations: [] } };
    const l = await launchAt(r, 'facts', [scenario({ turns: [
      { steps: [ask] },
      { steps: [writeStep(r, 'toolu_w'), handoffStep('toolu_h')] },
    ] })], { type: withWrite(r, 'fact-gatherer') });
    await waitFor(() => events(r!, 'question').length === 1, 'the question');
    await waitReport(r, (x) => x.results.length === 1, 'the asking turn\'s result');
    await l.handle.reply('two cards');
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_q'), 'allow');
    assert.equal(decision(r, 'toolu_w'), 'allow', 'the ask\'s freeze ended with its answer');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_w'), null);
    assert.equal(events(r, 'handoff').length, 1);
    tokenSweep(r);
  });
});

describe('F6 a check node\'s reviser (G472)', () => {
  it('a fleet_verdict and a Write in one message, the verdict first: the Write denied claude.outcome-recorded', async () => {
    r = rig();
    const release = blockTree(r);
    const verdict = { tool: P('fleet_verdict'), id: 'toolu_v', output: 'Recorded. Stop now.', input: { decision: 'accept', notes: 'fine', citations: CITES } };
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ parallel: [verdict, writeStep(r, 'toolu_w')] }] }] })],
      { type: withWrite(r, 'judge') });
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_v'), 'the verdict at the gate');
    await decided(r, 'toolu_w', 'while the verdict is in flight');
    release();
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(decision(r, 'toolu_w'), 'deny');
    assert.equal(ruleOfRow(r, l.spec.attemptId, 'toolu_w'), 'claude.outcome-recorded');
    assert.equal(events(r, 'verdict').length, 1);
    await sleep(10);
    tokenSweep(r);
  });
});
