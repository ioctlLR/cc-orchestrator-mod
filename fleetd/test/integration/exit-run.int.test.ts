// Step 2's exit run (STEP-2-PLAN §3 9b "exit run", §6 G60; DESIGN §16 step 2: "one card, its fact sheet written by
// hand, through tests ⇄ judge-tests with a fixed verdict standing in for the judge"). Integration: a spawned dev
// fleetd, real git, real pi in ESA's bwrap sandbox, ESA's FakeRouter (behind fleetd's RouterFake front) answering
// the test-writer's turns. The world is test/integration/exit-run-world.ts.
//
// Run by the orchestrator: `node --import tsx --test test/integration/exit-run.int.test.ts` from fleetd/ (or
// `npm run test:int`). Skipped with the reason when pi, bwrap or getent is missing. It lives under test/integration/
// rather than the plan's test/e2e/: `npm test`'s glob takes every test/ subdir but integration/, so there it would
// run real pi on every suite run.
//
// The run: create_task { template: software, input: <card> } through the socket. facts is the fact-gatherer's,
// an Anthropic type, so the dev ScriptedBackend answers it from <config>/scripted/fact-gatherer.json: a handoff
// citing the hand-written fact sheet (G54). tests is the local test-writer's (flash): real pi against the FakeRouter,
// whose script answers a test-writer request with no assistant turn yet with pi's `write` of test/sub.test.mjs
// (TEST_V2 when the request carries judge-tests' send-back notes, so the second attempt's first turn must deliver
// them, else TEST_V1), and the next with fleet_handoff citing it. judge-tests is
// the judge's: scripted/judge.json's fixed verdicts, send-back to tests, then accept. Every other request (the
// implementer, launched once the gate committed) is held 20 s, unanswered; the run cancels there (G60's cut).
//
// Asserted [sources]:
//   E1 facts done on the 'anthropic' endpoint; the first tests attempt's manifest names the delivered fact sheet
//      [§4a In; 7a]; two tests tasks with one attempt each, both done, on llama-router with Flash-Next; two
//      judge-tests tasks; rounds.test 1 [§4 Outcomes and gates; §0 "a send-back is not an attempt"].
//   E2 the gate commit: fleet/<root>'s head, fleetd's trailers (G44), its diff against main exactly test/sub.test.mjs
//      holding TEST_V2;
//      main untouched [§4 Commits and snapshots; G60].
//   E3 each tests attempt's end snapshot under refs/fleet/<root>/<task>/<attempt>/<seq> (the first holding TEST_V1),
//      a snapshots row each [§4 Commits and snapshots; G400]; no .esa/ in the worktree, the clone, the gate commit's
//      tree or any snapshot's [X5].
//   E4 cancel → both pipelines cancelled, the worktrees, fleet/<root>, fleet/spec/<spec>, refs/fleet/<root>/ and
//      the ESA job dirs <esa>/jobs/<task>-<n> gone without a restart or a gc call (§4 Cleanup "On close"; G46's
//      cleanup effect op on close, G240: an engine op, a Ports method and a FleetPorts sub-port), and a completion
//      issue on the card or its implicit spec root (G99: the close path raises it).
//   E5 SIGTERM → exit 0 within 15 s (R22); the router key never in fleetd's output.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { jobDirFor } from '../../src/esa/delegate-spec.ts';
import { killAll, waitExit } from '../daemon/fixtures/proc.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { FIX_MODEL, FLASH, IMPLEMENT_MODEL, TEST_FILE, TEST_V1, TEST_V2, TEST_WRITER_MARK, lineCount } from '../helpers/stack-config.ts';
import { removeTree } from '../helpers/tmp.ts';
import {
  assertGateCommit, attemptsOfNode, cancelAndAssertClean, createCard, gateCommit, git, preflight, q, refsOf,
  snapshotsOf, startExitWorld, stopWorld, tasksOf, type ExitWorld,
} from './exit-run-world.ts';

/** scripted/judge.json's first verdict's notes. */
const SEND_BACK_NOTES = 'Cover sub() with a negative result too.';

const SKIP = preflight();
if (SKIP) process.stdout.write(`SKIP exit-run: ${SKIP}\n`);

let front: RouterFake | undefined;
let w: ExitWorld | undefined;
after(async () => {
  // SIGTERM first, so a failed run's fleetd stops its jobs (bwrap, pi) rather than orphaning them.
  if (w && w.proc.child.exitCode === null && w.proc.child.signalCode === null) {
    w.proc.child.kill('SIGTERM');
    await waitExit(w.proc, 15_000).catch(() => undefined);
  }
  await killAll();
  await front?.stop();
  if (w && !process.env.FLEET_KEEP_EXIT_RUN) removeTree(w.root);
});

/** FakeRouter's script for the test-writer (see the header): the second attempt is the one whose turns carry
 *  judge-tests' send-back notes, so a retried request gets the same answer. */
function script(): (req: { body: any; allText: string }) => unknown {
  return (req) => {
    if (!req.allText.includes(TEST_WRITER_MARK)) return { text: 'not now', delayMs: 20_000 };
    const content = req.allText.includes(SEND_BACK_NOTES) ? TEST_V2 : TEST_V1;
    const assistant = (req.body?.messages ?? []).filter((m: { role?: string }) => m.role === 'assistant').length;
    if (assistant === 0) return { tools: [{ name: 'write', arguments: { path: TEST_FILE, content } }] };
    return {
      tools: [{
        name: 'fleet_handoff',
        arguments: {
          outcome: 'done', summary: `Wrote ${TEST_FILE}; red until sub() exists.`,
          citations: [{ header: 'The tests for sub()', citations: [{ path: TEST_FILE, lines: [[1, lineCount(content)]] }] }],
        },
      }],
    };
  };
}

describe('step 2 exit run (G60): one card through facts, tests ⇄ judge-tests, the gate commit, cancel', { skip: SKIP }, () => {
  it('E1–E5', { timeout: 600_000 }, async () => {
    front = new RouterFake();
    const key = randomBytes(16).toString('hex');
    front.router.apiKey = key;
    front.router.models = [FLASH, IMPLEMENT_MODEL, FIX_MODEL].map((id) => ({ id, context_length: 131_072 }));
    front.router.resident = FLASH;
    front.router.script = script() as typeof front.router.script;
    await front.start();
    w = await startExitWorld({ routerUrl: front.url, key, pollMs: 500 });

    const { cardRoot, specRoot } = await createCard(w);
    const commit = await gateCommit(w, cardRoot, 420_000);

    // E1
    const nodes = tasksOf(w, cardRoot);
    const facts = nodes.filter((t) => t.node === 'facts');
    assert.deepEqual(facts.map((t) => t.state), ['done']);
    assert.deepEqual(attemptsOfNode(w, cardRoot, 'facts').map((a) => a.endpoint), ['anthropic'], 'facts ran on the ScriptedBackend');
    const tests = nodes.filter((t) => t.node === 'tests');
    assert.equal(tests.length, 2, `the send-back appended tests once: ${JSON.stringify(nodes)}`);
    const ta = attemptsOfNode(w, cardRoot, 'tests');
    assert.equal(ta.length, 2, `two tests attempts: ${JSON.stringify(ta)}`);
    assert.deepEqual(ta.map((a) => a.task), tests.map((t) => t.id), 'one attempt per tests task');
    for (const a of ta) assert.deepEqual([a.state, a.endpoint, a.model], ['done', 'llama-router', FLASH]);
    const judges = nodes.filter((t) => t.node === 'judge-tests');
    assert.equal(judges.length, 2);
    const rounds = JSON.parse(q<{ r: string }>(w, 'SELECT rounds AS r FROM pipelines WHERE root = ?', cardRoot)[0]!.r);
    assert.equal(rounds.test, 1, 'rounds.test counts the one send-back');
    const manifest = q<{ groups: string }>(w, 'SELECT groups FROM manifests WHERE task = ?', ta[0]!.task);
    assert.ok(manifest.length > 0 && manifest[0]!.groups.includes('fact-sheet.md'), `the first turn's manifest: ${JSON.stringify(manifest)}`);

    // E2
    assertGateCommit(w, cardRoot, commit, judges[1]!.id);
    assert.equal(git(w.clone, 'show', `${commit}:${TEST_FILE}`) + '\n', TEST_V2, 'the gate holds the second attempt\'s tests');
    assert.equal(git(w.clone, 'rev-parse', 'refs/heads/main'), git(w.checkout, 'rev-parse', 'HEAD'), 'main untouched');
    assert.deepEqual(git(w.clone, 'diff', '--name-only', 'refs/heads/main', commit).split('\n'), [TEST_FILE], 'the gate adds the tests only');
    const noEsa = (rev: string): void => {
      const files = git(w!.clone, 'ls-tree', '-r', '--name-only', rev).split('\n');
      assert.deepEqual(files.filter((f) => f === '.esa' || f.startsWith('.esa/') || f.includes('/.esa/')), [], `no .esa/ in ${rev}`);
    };
    noEsa(commit);

    // E3
    for (const [i, a] of ta.entries()) {
      const snaps = snapshotsOf(w, a.id);
      assert.ok(snaps.length >= 1, `attempt ${a.id} was snapshotted at its end`);
      for (const s of snaps) {
        assert.ok(s.ref.startsWith(`refs/fleet/${cardRoot}/${a.task}/${a.id}/`), s.ref);
        assert.deepEqual(refsOf(w.clone, s.ref), [s.ref]);
        noEsa(s.ref);
      }
      if (i === 0) assert.equal(git(w.clone, 'show', `${snaps.at(-1)!.ref}:${TEST_FILE}`) + '\n', TEST_V1);
    }
    const wt = q<{ worktree: string }>(w, 'SELECT worktree FROM tasks WHERE id = ?', cardRoot)[0]!.worktree;
    assert.ok(wt && fs.existsSync(wt), `the card's worktree: ${wt}`);
    assert.equal(fs.existsSync(path.join(wt, '.esa')), false, 'no .esa/ in the worktree');
    assert.equal(fs.existsSync(path.join(w.clone, '.esa')), false, 'no .esa/ in the clone');

    // E4, E5
    const jobDirs = ta.map((a) => jobDirFor(path.join(w!.dirs.state, 'esa'), a.task, a.n));
    for (const d of jobDirs) assert.ok(fs.existsSync(d), `the ESA job dir ${d} exists before the cancel`);
    await cancelAndAssertClean(w, cardRoot, specRoot, jobDirs);
    await stopWorld(w);
  });
});
