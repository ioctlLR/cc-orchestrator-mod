// 3l L1: step 3's exit run, the successor of 4l's (STEP-3-PLAN §0 "the step ends", §3 3l L1; G494, G496, G507,
// G574; the 2026-11-05 evening ruling "for L1, exit-run-world.ts must not rewrite config.example's prompts and models
// (realConfig)"). Claude wrote it; the orchestrator runs it, after asking the owner once (G494).
//
//   cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token PATH=/usr/bin:$PATH \
//     node --import tsx --test test/live/exit-run-opus.live.test.ts
//
// Gating (G470): FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (fed to `fleet token set` on stdin, never argv);
// without them the file skips with the reason and touches nothing. FLEET_CLAUDE_BIN (default ~/.local/bin/claude);
// exit-run-world's preflight (pi installed, bwrap, getent). FLEET_KEEP_EXIT_RUN=1 keeps the world's root, with its
// 0600 token copy, to be removed by hand.
//
// Cost (API-equivalent, the plan's table): Opus facts (~8 turns, ~60k in mostly cached, ~5k out) and Opus judge-tests
// (~5 turns, ~40k in, ~3k out): about $0.50; at most $1.00 with one send-back.
//
// The world: exit-run-world with `anthropic.realConfig` (config.example's types and prompts as they are: facts by
// fact-gatherer on opus, judge-tests by judge on opus with effort high and its skills); scripted/ keeps no type's file
// except fable.json, a scripted @escalation answer (decision escalate), so rounds running out can never start a real
// Fable run here (that is L3's, gated on FLEET_LIVE_FABLE). The test-writer is FakeRouter's (liveRouter: TEST_V1
// first, TEST_V2 after a send-back), no GPU.
//
// Asserted (G496: structure, never wording):
//   - facts: done, every attempt on 'anthropic' model opus with a ClaudeBackend session row (ranOnEngine: not scripted); the fact sheet (the facts task's `fact-sheet` artifact,
//     and the artifact-dir files it cites) names src/add.mjs, test/add.test.mjs and the test command `node --test`.
//   - tests: done on llama-router with 27B (FakeRouter).
//   - judge-tests: each instance's attempts on 'anthropic' model opus; each instance records exactly one allowed
//     fleet_verdict; the last is accept; at most one send-back before it (G496: reported, passes); every deny or ask
//     row carries a rule (10a). No escalation was opened.
//   - the gate commit on fleet/<root> with fleetd's trailers; it adds test/sub.test.mjs. The full file list is printed
//     (`GATE-FILES`): G174/G194 ask whether a real judge's first gate commit carries untracked files; L1 shows it.
//   - G574 (G597 ruled): every fleet_git_diff call naming a refs/fleet/* ref (gate-inputs.ts tells the judge to make
//     one) got a tool_result with is_error 0. A judge that makes none is reported (the `G574` line), not failed.
//   - cancel and cleanup (cancelAndAssertClean with the Claude session dirs), SIGTERM; the token in no state file, no
//     /proc/*/cmdline and no fleetd output. Failures are redacted (claude-world's redactingFailures).
//   - G507, G596: the meter's rows and the summed costUSD printed (`USAGE 3l-L1 ...`), one cost line per real attempt.
//   - The card is created with rounds { test: 1 }: one send-back is allowed, a second escalates to NO_FABLE's
//     scripted answer, and the poll fails at once on the escalation.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { jobDirFor } from '../../src/esa/delegate-spec.ts';
import { killAll, pollUntil, waitExit } from '../daemon/fixtures/proc.ts';
import type { RouterFake } from '../helpers/router-fake.ts';
import { LOCAL_MODEL, TEST_FILE } from '../helpers/stack-config.ts';
import { removeTree } from '../helpers/tmp.ts';
import { redactingFailures } from '../integration/claude-world.ts';
import {
  assertGateCommit, assertNoToken, attemptsOfNode, callsOf, cancelAndAssertClean, createCard, gateCommit, git, isTool,
  liveAnthropicSkip, liveClaudeBin, liveRouter, NO_FABLE, printUsage, q, ranOnEngine, startExitWorld, stopWorld, tasksOf, type ExitWorld,
} from '../integration/exit-run-world.ts';

const SKIP = await liveAnthropicSkip('3l L1 (Opus facts and judge-tests)');
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

let TOKEN = '';
let front: RouterFake | undefined;
let w: ExitWorld | undefined;
after(async () => {
  if (w && w.proc.child.exitCode === null && w.proc.child.signalCode === null) {
    w.proc.child.kill('SIGTERM');
    await waitExit(w.proc, 15_000).catch(() => undefined);
  }
  await killAll();
  await front?.stop();
  if (w && !process.env.FLEET_KEEP_EXIT_RUN) removeTree(w.root);
});

describe('3l L1: the exit run on config.example (FLEET_LIVE_ANTHROPIC=1)', { skip: SKIP }, () => {
  it('Opus facts, FakeRouter tests, Opus judge-tests: a gate commit; G574', { timeout: 30 * 60_000 }, () => redactingFailures(() => TOKEN, async () => {
    const r = await liveRouter();
    front = r.front;
    w = await startExitWorld({
      routerUrl: r.front.url, key: r.key, pollMs: 500,
      anthropic: {
        claudeBin: fs.realpathSync(liveClaudeBin()), tokenFile: process.env.FLEET_LIVE_TOKEN_FILE!,
        realConfig: { keepScripted: [], scriptedFiles: { 'fable.json': NO_FABLE } }, onToken: (t) => { TOKEN = t; },
      },
    });
    const { cardRoot, specRoot } = await createCard(w, { rounds: { test: 1 } });
    // The gate commit, or fail at once on an escalation (a judge that sends back past the rounds, or a stuck node).
    const escalated = (): unknown[] => q(w!, 'SELECT e.id, e.rung, e.trigger FROM escalations e JOIN tasks t ON t.id = e.task WHERE t.root = ?', cardRoot);
    const first = await pollUntil(w.proc, `card ${cardRoot}'s gate commit or an escalation`, () =>
      q<{ c: string | null }>(w!, 'SELECT last_gate_commit AS c FROM pipelines WHERE root = ?', cardRoot)[0]?.c ?? (escalated().length > 0 ? 'escalated' : undefined), 25 * 60_000);
    assert.notEqual(first, 'escalated', `an escalation instead of the gate commit: ${JSON.stringify(escalated())} ${JSON.stringify(tasksOf(w, cardRoot))}`);
    const commit = await gateCommit(w, cardRoot, 1000);
    const nodes = tasksOf(w, cardRoot);

    // facts
    const facts = nodes.filter((t) => t.node === 'facts');
    assert.ok(facts.length >= 1 && facts.every((t) => t.state === 'done'), `facts: ${JSON.stringify(facts)}`);
    const fa = attemptsOfNode(w, cardRoot, 'facts');
    assert.ok(fa.length >= 1 && fa.every((a) => a.endpoint === 'anthropic' && a.model === 'opus' && ranOnEngine(w!, a.id)), `facts on Opus: ${JSON.stringify(fa)}`);
    const lastFacts = facts.at(-1)!;
    // The fact sheet is the handoff's citation groups (prompts/fact-gatherer.md; first-turn.ts falls back to them when
    // no fact-sheet.json artifact exists); an artifact file, when one was written, counts too.
    const sheetFile = path.join(w.dirs.state, 'tasks', String(lastFacts.id), 'artifacts', 'fact-sheet.json');
    const handoff = q<{ h: string | null }>(w, 'SELECT handoff AS h FROM tasks WHERE id = ?', lastFacts.id)[0]?.h ?? 'null';
    const groups = (fs.existsSync(sheetFile) ? JSON.parse(fs.readFileSync(sheetFile, 'utf8'))
      : (JSON.parse(handoff) as { citations?: unknown } | null)?.citations) as { citations: { path: string }[] }[] | undefined;
    assert.ok(Array.isArray(groups) && groups.length > 0, `a fact sheet (artifact or handoff citations): ${handoff}`);
    const sheet = JSON.stringify(groups);
    const cited = [...new Set(groups.flatMap((g) => g.citations.map((c) => c.path)))]
      .map((p) => path.isAbsolute(p) ? p : path.join(w!.checkout, p))   // repo-relative: the checkout holds the base files
      .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    const sheetText = [sheet, ...cited.map((p) => fs.readFileSync(p, 'utf8'))].join('\n');
    for (const want of ['src/add.mjs', 'test/add.test.mjs', 'node --test']) assert.ok(sheetText.includes(want), `the fact sheet names ${want}`);

    // tests
    const ta = attemptsOfNode(w, cardRoot, 'tests');
    assert.ok(ta.length >= 1 && ta.every((a) => a.endpoint === 'llama-router' && a.model === LOCAL_MODEL), `tests on FakeRouter: ${JSON.stringify(ta)}`);

    // judge-tests
    const judges = nodes.filter((t) => t.node === 'judge-tests');
    assert.ok(judges.length >= 1 && judges.length <= 2, `accept, or one send-back then accept (G496): ${JSON.stringify(judges)}`);
    const ja = attemptsOfNode(w, cardRoot, 'judge-tests');
    assert.ok(ja.length >= 1 && ja.every((a) => a.endpoint === 'anthropic' && a.model === 'opus' && ranOnEngine(w!, a.id)), `judge-tests on Opus: ${JSON.stringify(ja)}`);
    const decisions: string[] = [];
    const diffCalls: { input: string; is_error: number | null }[] = [];
    for (const j of judges) {
      const calls = ja.filter((a) => a.task === j.id).flatMap((a) => callsOf(w!, a.id));
      for (const c of calls) if (c.verdict !== 'allow') assert.ok(c.rule, `a ${c.verdict} row has no rule: ${JSON.stringify(c)}`);
      const verdicts = calls.filter((c) => isTool(c.tool, 'fleet_verdict') && c.verdict === 'allow');
      assert.equal(verdicts.length, 1, `task ${j.id}: one allowed fleet_verdict: ${JSON.stringify(calls.map((c) => [c.tool, c.verdict]))}`);
      decisions.push((JSON.parse(verdicts[0]!.input!) as { decision: string }).decision);
      diffCalls.push(...calls.filter((c) => isTool(c.tool, 'fleet_git_diff')).map((c) => ({ input: c.input ?? '', is_error: c.is_error })));
    }
    assert.equal(decisions.at(-1), 'accept', `the verdicts: ${JSON.stringify(decisions)}`);
    if (decisions.length === 2) process.stdout.write(`NOTE 3l-L1: one send-back, then accept (G496): ${JSON.stringify(decisions)}\n`);
    assert.deepEqual(q(w, 'SELECT e.id FROM escalations e JOIN tasks t ON t.id = e.task WHERE t.root = ?', cardRoot), [], 'no escalation');

    // the gate commit
    assertGateCommit(w, cardRoot, commit, judges.at(-1)!.id);
    const files = git(w.clone, 'diff', '--name-only', 'refs/heads/main', commit).split('\n');
    process.stdout.write(`GATE-FILES 3l-L1 ${JSON.stringify(files)}\n`);
    assert.ok(files.includes(TEST_FILE), `the gate adds ${TEST_FILE}: ${JSON.stringify(files)}`);

    // cleanup, sweep, usage
    const claudeDirs = [...fa, ...ja].map((a) => path.join(w!.dirs.state, 'workers', String(a.task), String(a.n)));
    const jobDirs = ta.map((a) => jobDirFor(path.join(w!.dirs.state, 'esa'), a.task, a.n));
    await cancelAndAssertClean(w, cardRoot, specRoot, [...jobDirs, ...claudeDirs]);
    await printUsage(w, '3l-L1');
    assertNoToken(w, w.token!);
    await stopWorld(w);
    assertNoToken(w, w.token!);

    // G574, last: the judge's fleet_git_diff resolved refs/fleet/*.
    const fleetRefs = diffCalls.filter((c) => c.input.includes('refs/fleet/'));
    process.stdout.write(`G574 3l-L1 ${JSON.stringify(diffCalls)}\n`);
    assert.deepEqual(fleetRefs.filter((c) => c.is_error !== 0), [], 'G574: a fleet_git_diff naming refs/fleet/* failed');
  }));
});
