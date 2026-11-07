// 3l L3: one Fable rung (STEP-3-PLAN §3 3l L3; DESIGN §3 Accounts, §4 Escalation "rounds exhausted at a gate go one
// rung above its judge"; G494, G496, G501, G507). Claude wrote it; the orchestrator runs it, after asking the owner
// once (G494).
//
//   cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_FABLE=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token \
//     PATH=/usr/bin:$PATH node --import tsx --test test/live/fable-rung.live.test.ts
//
// Gating (G470, G494): FLEET_LIVE_ANTHROPIC=1, FLEET_LIVE_TOKEN_FILE (fed to `fleet token set` on stdin, never argv)
// and FLEET_LIVE_FABLE=1 (Fable is gated separately); without any of them the file skips with the reason.
// FLEET_CLAUDE_BIN, FLEET_KEEP_EXIT_RUN and the preflight as L1.
//
// Cost (API-equivalent, the plan's table): one Fable call (~6 turns, ~50k in, ~4k out): $0.50 to $1.00; at most two Fable
// attempts (the rung's max_attempts), so at most about $2.00. Fable is the
// only real model.
//
// The world: exit-run-world with `anthropic.realConfig`, scripted/ keeping the stack's fact-gatherer.json (facts: the
// hand-written fact sheet) and judge.json (judge-tests: send-back to tests, then accept), G501; no fable.json, so the
// @escalation rung Fable performs runs on the real engine. The test-writer is FakeRouter's (liveRouter). The card is
// created with `rounds: { test: 0 }` (create_task accepts 0), so judge-tests' scripted send-back is past the limit and
// escalates the check one rung above the judge: Fable (routing.ts roundsExhaustedRung).
//
// Asserted (G496: structure, never wording):
//   - facts and judge-tests' first instance were scripted (no ClaudeBackend session); the tests task ran on FakeRouter.
//   - one escalation on judge-tests, trigger kind 'rounds', opened at rung 'fable'; one @escalation task on the card
//     performed by fable; its attempts on 'anthropic' model fable, on the real engine (a session row), the first one
//     ended with an outcome (not failed).
//   - Fable's outcome recorded and routed: the attempt's calls hold exactly one allowed outcome (fleet_verdict or
//     fleet_escalate), every deny or ask row with a rule; and the escalation is no longer open at rung 'fable' (resolved
//     by Fable's verdict, or moved to the user's rung by its escalate).
//   - cancel and cleanup, SIGTERM, the token sweep; failures redacted; USAGE printed.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { jobDirFor } from '../../src/esa/delegate-spec.ts';
import { killAll, pollUntil, waitExit } from '../daemon/fixtures/proc.ts';
import type { RouterFake } from '../helpers/router-fake.ts';
import { LOCAL_MODEL } from '../helpers/stack-config.ts';
import { removeTree } from '../helpers/tmp.ts';
import { redactingFailures } from '../integration/claude-world.ts';
import {
  assertNoToken, attemptsOfNode, callsOf, cancelAndAssertClean, createCard, isTool, liveAnthropicSkip, liveClaudeBin,
  liveRouter, printUsage, q, ranOnEngine, startExitWorld, stopWorld, tasksOf, type ExitWorld,
} from '../integration/exit-run-world.ts';

const SKIP = await liveAnthropicSkip('3l L3 (one Fable rung)', { fable: true });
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

interface Esc { id: number; task: number; trigger: string; rung: string; state: string; resolution: string | null }

describe('3l L3: one Fable rung (FLEET_LIVE_ANTHROPIC=1, FLEET_LIVE_FABLE=1)', { skip: SKIP }, () => {
  it('rounds.test 0: the scripted send-back escalates to Fable; its outcome is recorded and routed', { timeout: 30 * 60_000 }, () => redactingFailures(() => TOKEN, async () => {
    const r = await liveRouter();
    front = r.front;
    w = await startExitWorld({
      routerUrl: r.front.url, key: r.key, pollMs: 500,
      anthropic: {
        claudeBin: fs.realpathSync(liveClaudeBin()), tokenFile: process.env.FLEET_LIVE_TOKEN_FILE!,
        realConfig: { keepScripted: ['fact-gatherer', 'judge'] }, onToken: (t) => { TOKEN = t; },
      },
    });
    const W = w;
    const { cardRoot, specRoot } = await createCard(W, { rounds: { test: 0 } });
    const escOf = (): Esc[] => q<Esc>(W, `SELECT e.id, e.task, e.trigger, e.rung, e.state, e.resolution FROM escalations e
      JOIN tasks t ON t.id = e.task WHERE t.root = ? ORDER BY e.id`, cardRoot);

    // Fable's attempt ends, and the escalation leaves rung fable.
    const fableTask = await pollUntil(W.proc, 'the Fable rung to decide', () => {
      const rung = tasksOf(W, cardRoot).find((t) => t.node === '@escalation');
      if (rung === undefined) return undefined;
      const a = attemptsOfNode(W, cardRoot, '@escalation');
      const settled = a.length > 0 && a[0]!.state !== 'running';
      const e = escOf();
      return settled && e.length >= 1 && !(e[0]!.state === 'open' && e[0]!.rung === 'fable') ? rung : undefined;
    }, 25 * 60_000);

    // facts and judge-tests scripted; tests on FakeRouter
    for (const n of ['facts', 'judge-tests']) {
      const a = attemptsOfNode(W, cardRoot, n);
      assert.ok(a.length >= 1 && a.every((x) => !ranOnEngine(W, x.id)), `${n} scripted (no engine session): ${JSON.stringify(a)}`);
    }
    const ta = attemptsOfNode(W, cardRoot, 'tests');
    assert.ok(ta.length >= 1 && ta.every((a) => a.endpoint === 'llama-router' && a.model === LOCAL_MODEL), `tests on FakeRouter: ${JSON.stringify(ta)}`);

    // the escalation and the rung
    const e = escOf();
    const jt = tasksOf(W, cardRoot).filter((t) => t.node === 'judge-tests');
    assert.equal(e[0]!.task, jt[0]!.id, `the escalation is judge-tests': ${JSON.stringify(e)}`);
    assert.equal((JSON.parse(e[0]!.trigger) as { kind?: string }).kind, 'rounds', `trigger: ${e[0]!.trigger}`);
    const performer = q<{ performer: string }>(W, 'SELECT performer FROM tasks WHERE id = ?', fableTask.id)[0]!.performer;
    assert.match(performer, /fable/, `the rung's performer: ${performer}`);
    const fa = attemptsOfNode(W, cardRoot, '@escalation').filter((a) => a.task === fableTask.id);
    assert.ok(fa.length >= 1 && fa.every((a) => a.endpoint === 'anthropic' && a.model === 'fable' && ranOnEngine(W, a.id)),
      `Fable on the real engine: ${JSON.stringify(fa)}`);
    assert.ok(!['running', 'failed'].includes(fa[0]!.state), `Fable's first attempt ended with an outcome: ${JSON.stringify(fa)}`);

    // Fable's outcome, recorded and routed
    const calls = fa.flatMap((a) => callsOf(W, a.id));
    for (const c of calls) if (c.verdict !== 'allow') assert.ok(c.rule, `a ${c.verdict} row has no rule: ${JSON.stringify(c)}`);
    const outcomes = calls.filter((c) => c.verdict === 'allow' && (isTool(c.tool, 'fleet_verdict') || isTool(c.tool, 'fleet_escalate')));
    assert.equal(outcomes.length, 1, `one outcome: ${JSON.stringify(calls.map((c) => [c.tool, c.verdict]))}`);
    const after1 = escOf()[0]!;
    assert.ok(after1.state === 'resolved' || after1.rung === 'user', `routed: ${JSON.stringify(after1)}`);
    process.stdout.write(`NOTE 3l-L3 Fable: ${outcomes[0]!.tool} ${outcomes[0]!.input ?? ''} → ${JSON.stringify(after1)}\n`);

    // cleanup, sweep, usage
    const claudeDirs = fa.map((a) => path.join(W.dirs.state, 'workers', String(a.task), String(a.n)));
    const jobDirs = ta.map((a) => jobDirFor(path.join(W.dirs.state, 'esa'), a.task, a.n));
    await cancelAndAssertClean(W, cardRoot, specRoot, [...jobDirs, ...claudeDirs]);
    await printUsage(W, '3l-L3');
    assertNoToken(W, W.token!);
    await stopWorld(W);
    assertNoToken(W, W.token!);
  }));
});
