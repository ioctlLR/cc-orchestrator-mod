// Sub-item 4h: ClaudeBackend, launch, hooks, events, usage and tokens (src/anthropic/backend.ts; STEP-2-PLAN §1
// "Anthropic seams", §2.1, §2.8 4h, §3 Item 4 → 4h; DESIGN §5 Anthropic, §6 Anthropic agents, §11a, §13's 2.1.318
// block; SPIKE §14; G432, G433, G434, G437, G441, G446, G450, G453, G458, G459, G461, G464, G465).
// Split by rule over three files sharing test/anthropic/claude-rig.ts (real store, engine and gate; 4c's fake
// `claude` through the `spawn` seam, no bwrap; a FakeClock pumped by 0):
//   backend.test.ts          launch, the line it runs, hooks, events, usage, tokens (B1–B12)
//   backend-endings.test.ts  outcomes (G435) and endings (G432, G436) (N1–N14)
//   backend-stop.test.ts     stop (G444), cancel, hold (G447), the loop detector's trip (S1–S9)
//
// Seam (src/anthropic/backend.ts; §2.8 as amended there): ClaudeBackend(deps: { gate, engine, store, config,
// paths, clock, egress: Pick<EgressProxy, 'open'>, meter: ClaudeMeter (4g's AnthropicMeter + cost), emit, treeHash,
// claudeBin, modDir, down, spawn?, log?, home? }); launch(spec); live(); hasToken(account). ClaudeLaunchError
// { code: 'no-token' | 'token-file' | 'mcp' | 'line', account }.
//
// Rules pinned here:
// B1  launch reads the token (4f's readToken, at each launch), builds launch.ts's line (session 1: G441's dirs, the
//     egress box 'claude-<attemptId>-1' allowing only api.anthropic.com:443), spawns it through `spawn` with the
//     payload carrying only CLAUDE_CODE_OAUTH_TOKEN, writes `initialize` as the first frame (PreToolUse, matcher
//     '*', callback 'fleet-pre', timeout 2147483), then the first turn: spec.firstTurn at priority 'next' (G450).
//     launch resolves once that turn is written. The fake checks §11a's flags and env itself (exit 2 otherwise).
//     The values: --model = type.model; --max-turns = type.max_turns, absent when it has none (D-P19(4)); --tools =
//     toolsFor(type, 'check' for a check node, else 'produce'); the prompt file holds the type's prompt, then its
//     skills.
// B2  A replacement's first turn carries spec.handoff after spec.firstTurn.
// B3  One `sessions` row per session (seq 1), engine_session_id = the init frame's session id (init arrives on
//     every turn; still one row), ended_at set when the process is gone; then the egress box is closed and the
//     handle leaves live().
// B4  Every hook_callback → gate.check({ task, attempt: <attempts row id>, ctx: { backend: 'claude', readOnly: type.read_only,
//     type: spec.type, task: { id, worktree, exchangeDir, artifactDir, namedPaths }, stopping: false, ... } },
//     { tool: <as the engine names it, mcp__fleet__… included>, input }, { signal, callId: tool_use_id }); the
//     gate's verdict is the answer the fake sees (allow, or deny with the gate's reason).
// B5  Each tool_result → gate.recordResult(ref, { tool, isError, denied }) with denied = the gate denied that
//     tool_use_id; WorkerEvents (attemptId, session 1): session start (conversationId = the session id), call
//     (tool, callId = tool_use_id, input), result, text, request (with usage), session end.
// B6  G459: a callback for a tool outside this launch's --tools list, or with another callback id, is answered deny
//     without the gate; the first writes a tool_calls row with rule `claude.unknown-callback`.
// B7  Usage (§5, G437): every `usage` fact → meter.record(account, usage) once per message id; every rate_limit_event
//     → meter.rate(account, rate). G461: each turn's own cost → meter.cost(account, usd), from 4b's costUsd (the sum
//     of model_usage_since_last_result's costUSD); G464: when that is absent 4b's costUsd is the cumulative
//     total_cost_usd, so 4h passes the difference from the previous turn's. The fake sends the engine's shape
//     (G466(1)): cumulative total_cost_usd and modelUsage, per-turn since-last-result unless omitSinceLastResult.
// B8  Pacing (§5 lever 1): a hook answer goes no sooner than meter.pacingMs(account) after the verdict (the host's
//     delay is the meter's).
// B9  Active time (G446): the ledger holds the attempt's request and tool spans; a tool's span excludes the time its
//     callback waited (pacing), so a 5 s pacing adds no 5 s of active time.
// B10 Tokens: no token file → launch rejects ClaudeLaunchError 'no-token' whose message names `fleet token set
//     <account>`; a refused file (mode 0644) → 'token-file' naming the file check. Either way nothing is opened,
//     spawned or written (no egress, no sessions row, no worker dir), nothing reaches the engine and the attempts row
//     is unchanged. hasToken mirrors it. A type declaring `mcp` → 'mcp' (G457), and egress.open throwing → 'line',
//     the same way.
// B11 G464: an assistant frame and a hook_callback whose input nests far past JSON.stringify's depth never crash
//     the backend; the callback is denied (4e's claude.internal, logged through the backend's `log`) without the
//     gate (the fake sees one deny for its request id); the attempt goes on to its outcome.
// B12 No token anywhere (tokenSweep, every test): logs (the `log` dep and stderr), WorkerEvents, engine events,
//     store rows, files under the state dir, argv; the fake saw it in CLAUDE_CODE_OAUTH_TOKEN. A scripted leak (the
//     token in a text block, a raw stdout line and stderr) is cut before any of them.
//
// Gaps (proposed defaults, taken here): launch resolves after the first turn is written (not at spawn); a G432
// failure resolves an ended handle after `outage` (N-file) rather than rejecting, so 4k's loop does not count a
// harness failure; the backend's `log` dep is the ControlHost's `log` too (so 4e's claude.internal reaches it);
// `meter` is ClaudeMeter, which AnthropicMeter satisfies once its `cost` (stubbed in usage.ts, G466(4)) is filled in.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeLaunchError } from '../../src/anthropic/backend.ts';
import { toolsFor } from '../../src/anthropic/launch.ts';
import { LedgerRepo } from '../../src/store/ledger.ts';
import { activeMsOf } from '../../src/watch/active-time.ts';
import {
  FAKE_TOKEN, FILE, P, advance, ended, events, launchAt, report, rig, rowsWithRule, scenario, sleep, specAt, tokenSweep,
  waitFor, waitReport, type Rig,
} from './claude-rig.ts';

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const VERDICT = { tool: P('fleet_verdict'), input: { decision: 'accept', notes: 'fine', citations: [] }, output: 'Recorded. Stop now.' };
const readOf = (rr: Rig, rel = FILE) => ({ tool: 'Read', input: { file_path: path.join(rr.dirs.worktree, rel) }, output: 'one\ntwo\nthree\n' });

describe('debugFiles (dev only, G443; 3l L2)', () => {
  it('puts --debug-file <configDir>/debug.log on the line when set, and nothing when not', async () => {
    for (const on of [true, false]) {
      r = rig({ debugFiles: on });
      const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [VERDICT] }] })]);
      const argv = r.spawned[0]!.argv;
      const at = argv.indexOf('--debug-file');
      if (on) assert.equal(argv[at + 1], path.join(r.p.workers, String(l.spec.task.id), String(l.spec.attemptN), '1', 'debug.log'));
      else assert.equal(at, -1);
      await waitFor(() => ended(l.handle), 'the attempt to end');
      await r.close(); r = undefined;
    }
  });
});

describe('B1–B3 launch and the session', () => {
  it('B1: token, line, egress, spawn, initialize first, the first turn at next', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ text: 'looking' }, VERDICT] }] })]);
    assert.equal(r.spawned.length, 1, 'one spawn');
    assert.deepEqual(r.spawned[0]!.payloadKeys, ['CLAUDE_CODE_OAUTH_TOKEN']);
    assert.deepEqual(r.egress.opened.map((o) => ({ id: o.id, allow: o.allow })), [{ id: `claude-${l.spec.attemptId}-1`, allow: ['api.anthropic.com:443'] }]);
    const rep = await waitReport(r, (x) => x.turns.length >= 1, 'the first turn');
    assert.deepEqual(rep.argvErrors, [], 'the fake accepted the line');
    assert.deepEqual(rep.envErrors, []);
    assert.equal(rep.received[0]?.type, 'control_request');
    assert.equal(rep.received[0]?.subtype, 'initialize', 'initialize is the first frame');
    assert.deepEqual(rep.hooks, [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }]);
    assert.equal(rep.turns[0]!.priority, 'next');
    assert.match(rep.turns[0]!.text, /Do the judge-tests work for the card\./);
    assert.ok(r.backend.live().includes(l.handle) || ended(l.handle));
    await waitFor(() => ended(l.handle), 'the attempt to end');
    tokenSweep(r);
  });

  it('B1: the line\'s values: --model, --tools from toolsFor(type, the node\'s performer), the prompt then skills', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [VERDICT] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const rep = report(r);
    assert.equal(rep.flags.model, l.spec.type.model);
    assert.equal(rep.flags.tools, toolsFor(l.spec.type, 'check').join(','), 'judge-tests is a check node');
    assert.equal(rep.flags.maxTurns, undefined, 'no type max_turns: no --max-turns (D-P19(4))');
    const prompt = fs.readFileSync(rep.flags.systemPromptFile as string, 'utf8');
    const typePrompt = fs.readFileSync(path.join(r.p.configDir, l.spec.type.system_prompt_file), 'utf8');
    const skill = fs.readFileSync(r.h.cfg.skills.get('review')!, 'utf8');
    assert.deepEqual(l.spec.type.skills, ['review']);
    assert.ok(prompt.startsWith(typePrompt.trimEnd()), 'the type\'s prompt first');
    const at = prompt.indexOf(skill.trim());
    assert.ok(at > typePrompt.trimEnd().length - 1, 'then its skill');
    tokenSweep(r);
  });

  it('B1: a producer\'s --tools; --max-turns from the type\'s max_turns', async () => {
    r = rig();
    const { spec } = await specAt(r, 'facts');
    r.scenarios.push(scenario({ turns: [{ steps: [{ tool: P('fleet_handoff'), input: { outcome: 'done', summary: 's', citations: [] } }] }] }));
    const type = { ...spec.type, max_turns: 7 };
    const handle = await r.backend.launch({ ...spec, type });
    await waitFor(() => ended(handle), 'the attempt to end');
    const rep = report(r);
    assert.equal(rep.flags.maxTurns, 7);
    assert.equal(rep.flags.model, 'opus');
    assert.equal(rep.flags.tools, toolsFor(type, 'produce').join(','), 'facts is a produce node');
    tokenSweep(r);
  });

  it('B2: a replacement\'s first turn carries the handoff', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [VERDICT] }] })],
      { replacement: true, handoff: 'HANDOFF-NOTE: the last session read src/a.ts' });
    const rep = await waitReport(r, (x) => x.turns.length >= 1, 'the first turn');
    assert.match(rep.turns[0]!.text, /Do the judge-tests work/);
    assert.match(rep.turns[0]!.text, /HANDOFF-NOTE: the last session read src\/a\.ts/);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    tokenSweep(r);
  });

  it('B3: one sessions row with the engine session id, ended; the egress box closed; live() empties', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ sessionId: 'sess-fixed-1', turns: [{ steps: [{ text: 'hm' }] }, { steps: [VERDICT] }] })]);
    // turn 1 ends with no outcome: one nudge (G435) makes a second turn, a second init frame
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const rows = r.h.store.attempts.sessions(l.spec.attemptId);
    assert.equal(rows.length, 1, 'one row however many init frames');
    assert.equal(rows[0]!.seq, 1);
    assert.equal(rows[0]!.engine_session_id, 'sess-fixed-1');
    await waitFor(() => r!.h.store.attempts.sessions(l.spec.attemptId)[0]!.ended_at !== null, 'the session row to end');
    await waitFor(() => r!.egress.closed.includes(`claude-${l.spec.attemptId}-1`), 'the egress box to close');
    assert.ok(!r.backend.live().includes(l.handle));
    tokenSweep(r);
  });
});

describe('B4–B6 hooks', () => {
  it('D-P19(1): the context\'s readOnly is the type\'s read_only, never the backend\'s', async () => {
    r = rig();
    const judge = r.h.cfg.agents.get('judge')!;
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [VERDICT] }] })], { type: { ...judge, read_only: false } });
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(r.gate.checks.at(-1)!.ref.ctx.readOnly, false);
  });
  it('B4: every callback reaches gate.check with the attempt ref and the tool_use id; the gate\'s verdict is the answer', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [
      { ...readOf(r), id: 'toolu_read_ok' },
      { tool: 'Read', input: { file_path: '/etc/passwd' }, id: 'toolu_read_out' },
      { ...VERDICT, id: 'toolu_verdict' },
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const checks = r.gate.checks;
    assert.deepEqual(checks.map((c) => [c.call.tool, c.callId]), [
      ['Read', 'toolu_read_ok'], ['Read', 'toolu_read_out'], [P('fleet_verdict'), 'toolu_verdict'],
    ], 'raw tool names (4d maps them at the gate), the tool_use ids');
    for (const c of checks) {
      assert.equal(c.ref.task, l.task.id);
      assert.equal(c.ref.attempt, l.spec.attemptId, 'the attempts row id, not n');
      assert.equal(c.ref.ctx.backend, 'claude');
      assert.equal(c.ref.ctx.readOnly, true);
      assert.equal(c.ref.ctx.type.name, 'judge');
      assert.equal(c.ref.ctx.stopping, false);
      assert.deepEqual({ ...c.ref.ctx.task }, { id: l.task.id, worktree: l.spec.worktree, exchangeDir: l.spec.exchangeDir,
        artifactDir: l.spec.artifactDir, namedPaths: [] });
    }
    assert.deepEqual(checks[0]!.call.input, { file_path: path.join(r.dirs.worktree, FILE) });
    const rep = report(r);
    const byId = new Map(rep.hookCalls.map((h) => [h.toolUseId, h]));
    assert.equal(byId.get('toolu_read_ok')?.decision, 'allow');
    assert.equal(byId.get('toolu_read_out')?.decision, 'deny');
    const gateReason = checks[1]!.result && !checks[1]!.result.allow ? checks[1]!.result.reason : undefined;
    assert.ok(gateReason !== undefined, 'the gate denied the outside read');
    assert.equal(byId.get('toolu_read_out')?.reason, gateReason, 'the gate\'s reason is the answer\'s');
    assert.equal(byId.get('toolu_verdict')?.decision, 'allow');
    tokenSweep(r);
  });

  it('B5: tool_results to recordResult (denied by tool_use id); the WorkerEvents', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ sessionId: 'sess-ev', turns: [{ steps: [
      { text: 'reading now', usage: { input: 20, output: 7 } },
      { ...readOf(r), id: 'toolu_a' },
      { tool: 'Read', input: { file_path: '/etc/shadow' }, id: 'toolu_b' },
      { ...VERDICT, id: 'toolu_v' },
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const res = r.gate.results.filter((x) => x.r.tool === 'Read');
    assert.equal(res.length, 2);
    assert.deepEqual(res.map((x) => x.r.denied), [false, true]);
    assert.deepEqual(res.map((x) => x.r.isError), [false, true]);
    for (const x of res) assert.equal(x.ref.attempt, l.spec.attemptId);
    const w = r.worker;
    for (const e of w) {
      assert.equal(e.attemptId, l.spec.attemptId);
      assert.equal(e.session, 1);
      assert.equal(typeof e.at, 'number');
    }
    const start = w.find((e) => e.type === 'session' && e.phase === 'start');
    assert.ok(start && start.type === 'session' && start.conversationId === 'sess-ev', 'session start with the session id');
    const call = w.find((e) => e.type === 'call' && e.callId === 'toolu_a');
    assert.ok(call && call.type === 'call' && call.tool === 'Read');
    assert.ok(w.some((e) => e.type === 'result' && e.callId === 'toolu_a' && e.isError === false));
    assert.ok(w.some((e) => e.type === 'result' && e.callId === 'toolu_b' && e.isError === true));
    assert.ok(w.some((e) => e.type === 'text' && e.delta.includes('reading now')));
    assert.ok(w.some((e) => e.type === 'request'));
    await waitFor(() => r!.worker.some((e) => e.type === 'session' && e.phase === 'end'), 'session end');
    tokenSweep(r);
  });

  it('B6: a callback for a tool outside --tools is denied claude.unknown-callback without the gate', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ strict: false, turns: [{ steps: [
      { tool: 'Bash', input: { command: 'cat /etc/passwd' }, id: 'toolu_bash' },
      { ...readOf(r), id: 'toolu_other_cb', callbackId: 'not-fleet-pre' },
      VERDICT,
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.ok(!r.gate.checks.some((c) => c.call.tool === 'Bash'), 'the gate never saw Bash');
    assert.ok(!r.gate.checks.some((c) => c.callId === 'toolu_other_cb'), 'nor the unknown callback id');
    const rep = report(r);
    const byId = new Map(rep.hookCalls.map((h) => [h.toolUseId, h]));
    assert.equal(byId.get('toolu_bash')?.decision, 'deny');
    assert.equal(byId.get('toolu_other_cb')?.decision, 'deny');
    const rows = rowsWithRule(r, l.spec.attemptId, 'claude.unknown-callback');
    assert.ok(rows.some((x) => x.call_id === 'toolu_bash' && x.verdict === 'deny'), 'a row with the rule');
    tokenSweep(r);
  });
});

describe('B7–B9 usage, pacing, active time', () => {
  const twoTurns = (o: { omitSinceLastResult?: boolean } = {}) => scenario({ ...o, turns: [
    { steps: [{ text: 'first', usage: { input: 10, output: 5, cacheRead: 3, cacheWrite5m: 2 } }] },
    { steps: [{ text: 'second', usage: { input: 100, output: 50 } },
      { tool: P('fleet_handoff'), input: { outcome: 'done', summary: 'facts gathered', citations: [] }, usage: { input: 1, output: 1 } }] },
  ] });
  // the fake's cost: (input + output) × 1e-7 per turn: turn 1 15e-7, turn 2 152e-7 (cumulative 167e-7)
  const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-12, `${what}: ${a} ≉ ${b}`);

  it('B7: usage once per message id to meter.record; rate events to meter.rate', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [twoTurns()]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const recs = r.meter.records;
    assert.ok(recs.every((x) => x.account === 'owner'));
    const ids = recs.map((x) => x.u.messageId);
    assert.equal(new Set(ids).size, ids.length, 'once per message id');
    assert.equal(recs.length, 3, 'three messages');
    assert.deepEqual({ ...recs[0]!.u, messageId: '' }, { input: 10, output: 5, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 0, model: 'claude-opus-5-5', messageId: '' });
    assert.ok(r.meter.rates.length >= 2, 'a rate_limit_event per turn');
    assert.ok(r.meter.rates.every((x) => x.account === 'owner' && x.r.status === 'allowed'));
    tokenSweep(r);
  });

  it('B7 (G461): with model_usage_since_last_result, each turn\'s own cost to meter.cost: 15e-7 then 152e-7', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [twoTurns()]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(r.meter.costs.length, 2, 'one cost per turn');
    assert.ok(r.meter.costs.every((x) => x.account === 'owner'));
    near(r.meter.costs[0]!.usd, 15e-7, 'turn 1');
    near(r.meter.costs[1]!.usd, 152e-7, 'turn 2 (a backend that subtracts gives 137e-7)');
    tokenSweep(r);
  });

  it('B7 (G464): with no model_usage_since_last_result, the same two costs from the cumulative totals\' differences', async () => {
    r = rig();
    const l = await launchAt(r, 'facts', [twoTurns({ omitSinceLastResult: true })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.equal(r.meter.costs.length, 2);
    near(r.meter.costs[0]!.usd, 15e-7, 'turn 1');
    near(r.meter.costs[1]!.usd, 152e-7, 'turn 2 = 167e-7 − 15e-7');
    tokenSweep(r);
  });

  it('B8: a hook answer waits meter.pacingMs after the verdict', async () => {
    r = rig();
    r.meter.pacing = 5000;
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ ...readOf(r), id: 'toolu_paced' }, VERDICT] }] })]);
    await waitFor(() => r!.gate.checks.some((c) => c.callId === 'toolu_paced' && c.result !== undefined), 'the verdict');
    await sleep(100);
    assert.equal(report(r).hookCalls.find((h) => h.toolUseId === 'toolu_paced')?.decision, undefined, 'not answered before the delay');
    await advance(r, 4999);
    assert.equal(report(r).hookCalls.find((h) => h.toolUseId === 'toolu_paced')?.decision, undefined, 'not at 4999 ms');
    await advance(r, 1);
    await waitReport(r, (x) => x.hookCalls.find((h) => h.toolUseId === 'toolu_paced')?.decision === 'allow', 'the answer at 5000 ms');
    // the verdict's own answer is paced as well
    await waitFor(() => r!.gate.checks.length >= 2 && r!.gate.checks[1]!.result !== undefined, 'the verdict call\'s verdict');
    await advance(r, 5000);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    tokenSweep(r);
  });

  it('B9: request and tool spans in the ledger; pacing waits are not active time (G446)', async () => {
    r = rig();
    r.meter.pacing = 5000;
    const l = await launchAt(r, 'judge-tests', [scenario({ turns: [{ steps: [{ text: 'thinking' }, readOf(r), VERDICT] }] })]);
    await waitFor(() => r!.gate.checks.length >= 1 && r!.gate.checks[0]!.result !== undefined, 'the read\'s verdict');
    await advance(r, 5000);
    await waitFor(() => r!.gate.checks.length >= 2 && r!.gate.checks[1]!.result !== undefined, 'the verdict call\'s verdict');
    await advance(r, 5000);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    const rows = new LedgerRepo(r.h.store).forAttempt(l.spec.attemptId);
    assert.ok(rows.some((x) => x.kind === 'request'), 'a request span');
    assert.ok(rows.some((x) => x.kind === 'tool'), 'a tool span');
    assert.ok(activeMsOf(rows) < 5000, `active ${activeMsOf(rows)} ms excludes the 10 s of pacing`);
    tokenSweep(r);
  });
});

describe('B10 tokens', () => {
  it('no token file: ClaudeLaunchError no-token naming `fleet token set owner`; nothing opened, spawned or written', async () => {
    r = rig({ token: false });
    assert.equal(r.backend.hasToken('owner'), false);
    const { spec } = await specAt(r, 'judge-tests');
    const before = r.h.store.attempts.get(spec.attemptId);
    r.handled.splice(0);
    await assert.rejects(r.backend.launch(spec), (e: unknown) => {
      assert.ok(e instanceof ClaudeLaunchError);
      assert.equal(e.code, 'no-token');
      assert.equal(e.account, 'owner');
      assert.match(e.message, /fleet token set owner/);
      return true;
    });
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(r.egress.opened, []);
    assert.deepEqual(r.h.store.attempts.sessions(spec.attemptId), []);
    assert.equal(fs.existsSync(path.join(r.p.workers, String(spec.task.id))), false);
    assert.deepEqual(r.backend.live(), []);
    assert.deepEqual(r.handled, [], 'nothing to the engine');
    assert.deepEqual(r.h.store.attempts.get(spec.attemptId), before, 'the attempts row unchanged');
    tokenSweep(r, { spawnedExpected: false });
  });

  it('a refused token file (0644): token-file naming the check, never the token; nothing spawned', async () => {
    r = rig({ mode: 0o644 });
    assert.equal(r.backend.hasToken('owner'), false);
    const { spec } = await specAt(r, 'judge-tests');
    const before = r.h.store.attempts.get(spec.attemptId);
    r.handled.splice(0);
    await assert.rejects(r.backend.launch(spec), (e: unknown) => {
      assert.ok(e instanceof ClaudeLaunchError);
      assert.equal(e.code, 'token-file');
      assert.ok(!e.message.includes(FAKE_TOKEN));
      assert.match(e.message, /mode|0600|wider/i);
      return true;
    });
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(r.egress.opened, []);
    assert.deepEqual(r.handled, []);
    assert.deepEqual(r.h.store.attempts.get(spec.attemptId), before);
    tokenSweep(r, { spawnedExpected: false });
  });

  it('hasToken with a good file; a type declaring mcp is refused before anything opens (G457)', async () => {
    r = rig();
    assert.equal(r.backend.hasToken('owner'), true);
    assert.equal(r.backend.hasToken('second'), false);
    const { spec } = await specAt(r, 'judge-tests');
    const before = r.h.store.attempts.get(spec.attemptId);
    r.handled.splice(0);
    const type = { ...spec.type, mcp: ['github:search'] };
    await assert.rejects(r.backend.launch({ ...spec, type }), (e: unknown) => e instanceof ClaudeLaunchError && e.code === 'mcp');
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(r.egress.opened, []);
    assert.deepEqual(r.handled, []);
    assert.deepEqual(r.h.store.attempts.get(spec.attemptId), before);
  });

  it('egress.open throwing: ClaudeLaunchError line, nothing spawned, nothing to the engine', async () => {
    r = rig();
    const { spec } = await specAt(r, 'judge-tests');
    const before = r.h.store.attempts.get(spec.attemptId);
    r.handled.splice(0);
    r.egress.openError = new Error('egress dir refused');
    await assert.rejects(r.backend.launch(spec), (e: unknown) => e instanceof ClaudeLaunchError && e.code === 'line');
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(r.handled, []);
    assert.deepEqual(r.h.store.attempts.get(spec.attemptId), before);
    assert.deepEqual(r.backend.live(), []);
    tokenSweep(r, { spawnedExpected: false });
  });
});

describe('B11–B12 hostile input and the token', () => {
  it('B11: inputs deeper than JSON.stringify can take never crash; the deep callback is denied without the gate', async () => {
    r = rig();
    let deep = '1';
    for (let i = 0; i < 10_000; i++) deep = `{"a":${deep}}`;
    const deepAssistant = `{"type":"assistant","message":{"model":"claude-opus-5-5","id":"msg_deep","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_deep","name":"Read","input":${deep}}],"usage":{"input_tokens":1,"output_tokens":1}},"parent_tool_use_id":null,"session_id":"s"}`;
    const deepHook = `{"type":"control_request","request_id":"req-deep","request":{"subtype":"hook_callback","callback_id":"fleet-pre","input":{"hook_event_name":"PreToolUse","tool_name":"Read","tool_use_id":"toolu_deep","tool_input":${deep}},"tool_use_id":"toolu_deep"}}`;
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown): void => { uncaught.push(e); };
    process.on('uncaughtException', onUncaught);
    try {
      const l = await launchAt(r, 'judge-tests', [scenario({ strict: false, turns: [{ steps: [{ raw: deepAssistant }, { raw: deepHook }, { sleepMs: 50 }, VERDICT] }] })]);
      await waitFor(() => ended(l.handle), 'the attempt to end');
      assert.ok(!r.gate.checks.some((c) => c.callId === 'toolu_deep'), 'the deep call never reached the gate');
      const stray = report(r).strayResponses.filter((x) => x.requestId === 'req-deep');
      assert.equal(stray.length, 1, 'req-deep answered once');
      assert.equal(stray[0]!.decision, 'deny');
      assert.equal(events(r, 'verdict').length, 1, 'the attempt went on to its verdict');
      assert.ok(r.logs.some((x) => x.fields?.rule === 'claude.internal'), 'the host\'s claude.internal deny is logged through the backend\'s log');
      assert.deepEqual(uncaught, []);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    tokenSweep(r);
  });

  it('B12: a scripted leak (text block, raw line, stderr) is cut from events, logs, rows and files', async () => {
    r = rig();
    const l = await launchAt(r, 'judge-tests', [scenario({ strict: false, turns: [{ steps: [
      { leak: 'text' }, { leak: 'raw' }, { leak: 'stderr' }, { text: 'ok then' }, VERDICT,
    ] }] })]);
    await waitFor(() => ended(l.handle), 'the attempt to end');
    assert.ok(r.worker.some((e) => e.type === 'text'), 'the leaked text block was still read');
    tokenSweep(r);
  });
});
