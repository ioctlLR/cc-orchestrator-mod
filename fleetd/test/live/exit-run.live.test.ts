// Step 2's exit run, live (STEP-2-PLAN §3 9b "live variant"; G60): exit-run.int.test.ts's run with the real
// llama-router and the Flash-Next test-writer in place of FakeRouter's scripted turns. facts and judge-tests stay
// scripted (G54; step 3 brings the real judge), so the verdicts are still [send-back to tests, accept].
//
//   cd fleetd && npm run test:live                  # sets FLEET_LIVE_ROUTER=1; needs the owner's router key
//
// Inputs (environment), as router-status.live.test.ts:
//   FLEET_LIVE_ROUTER=1   required; without it the test is skipped with the reason (npm test's glob matches this file)
//   FLEET_ROUTER_KEY      the router client key file; default ~/.config/fleet/router.key (readRouterKey must pass)
//   FLEET_ROUTER_URL      router base URL; default http://localhost:11434
//
// The GPU is shared (CLAUDE.md: no casual swaps). This file never calls the router itself; fleetd does, and only
// through its lease on Flash-Next, the one model the run can name: every local type in the world's config is on the
// flash profile. Before any task exists it asks fleetd's own `endpoints` (the monitor's reads: /router, /status,
// /v1/models, none of which loads anything) and skips, creating nothing, unless Flash-Next is resident and ready.
// The run cancels as soon as judge-tests' gate commits, so the implementer it would launch next is stopped.
//
// Asserted, loosened from the int run where a real model decides: facts done on 'anthropic'; at least two tests
// tasks (a retry under max_attempts may add attempts), the last two done; rounds.test 1; the gate commit on
// fleet/<root> with fleetd's trailers, adding a file under test/ to main's tree; each done tests attempt
// snapshotted under refs/fleet/<root>/; no .esa/; then cancel and cleanup (E4) and SIGTERM (E5) as in the int run.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { jobDirFor } from '../../src/esa/delegate-spec.ts';
import { readRouterKey } from '../../src/router/router-key.ts';
import { killAll, pollUntil, waitExit } from '../daemon/fixtures/proc.ts';
import { call } from '../helpers/socket-client.ts';
import { FLASH } from '../helpers/stack-config.ts';
import { removeTree } from '../helpers/tmp.ts';
import {
  assertGateCommit, attemptsOfNode, cancelAndAssertClean, createCard, gateCommit, git, preflight, q, refsOf,
  snapshotsOf, startExitWorld, stopWorld, tasksOf, type ExitWorld,
} from '../integration/exit-run-world.ts';

const KEY_FILE = process.env.FLEET_ROUTER_KEY || path.join(os.homedir(), '.config', 'fleet', 'router.key');
const BASE_URL = (process.env.FLEET_ROUTER_URL || 'http://localhost:11434').replace(/\/v1\/?$/, '');

let KEY = '';
function skipReason(): string | false {
  if (process.env.FLEET_LIVE_ROUTER !== '1') return 'live exit run: set FLEET_LIVE_ROUTER=1 (npm run test:live) to run it against llama-router';
  const k = readRouterKey(KEY_FILE);
  if (!k.ok) return `live exit run: ${k.message} (set FLEET_ROUTER_KEY to another key file, or write this one)`;
  KEY = k.key;
  return preflight();
}
const SKIP = skipReason();
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

let w: ExitWorld | undefined;
after(async () => {
  if (w && w.proc.child.exitCode === null && w.proc.child.signalCode === null) {
    w.proc.child.kill('SIGTERM');
    await waitExit(w.proc, 15_000).catch(() => undefined);
  }
  await killAll();
  if (w) removeTree(w.root);
});

describe('step 2 exit run, live (G60): Flash-Next writes the tests', { skip: SKIP }, () => {
  it('through tests ⇄ judge-tests to the gate commit, then cancel', { timeout: 45 * 60_000 }, async (t) => {
    w = await startExitWorld({ routerUrl: BASE_URL, key: KEY });

    const view = await pollUntil(w.proc, 'fleetd\'s first view of llama-router', async () => {
      const r = await call(w!.dirs.socket, 'endpoints', { attachment: w!.attachment });
      const d = r.json?.data;
      return d?.health?.state === 'up' && d.models ? d : undefined;
    }, 30_000);
    const flash = view.models[FLASH] as { state?: string; resident?: boolean } | undefined;
    if (!(flash?.resident === true && flash.state === 'ready')) {
      await stopWorld(w);
      t.skip(`${FLASH} is not resident and ready (${JSON.stringify(flash ?? null)}): not loading it on a shared GPU`);
      return;
    }

    const { cardRoot, specRoot } = await createCard(w);
    const commit = await gateCommit(w, cardRoot, 40 * 60_000);

    const nodes = tasksOf(w, cardRoot);
    assert.deepEqual(nodes.filter((x) => x.node === 'facts').map((x) => x.state), ['done']);
    assert.deepEqual(attemptsOfNode(w, cardRoot, 'facts').map((a) => a.endpoint), ['anthropic']);
    const tests = nodes.filter((x) => x.node === 'tests');
    assert.ok(tests.length >= 2, `tests ran again after the send-back: ${JSON.stringify(nodes)}`);
    for (const x of tests.slice(-2)) assert.equal(x.state, 'done');
    const judges = nodes.filter((x) => x.node === 'judge-tests');
    const rounds = JSON.parse(q<{ r: string }>(w, 'SELECT rounds AS r FROM pipelines WHERE root = ?', cardRoot)[0]!.r);
    assert.equal(rounds.test, 1);

    assertGateCommit(w, cardRoot, commit, judges.at(-1)!.id);
    const added = git(w.clone, 'diff', '--name-only', '--diff-filter=AM', 'refs/heads/main', commit).split('\n').filter((l) => l !== '');
    assert.ok(added.some((f) => f.startsWith('test/')), `the gate commit adds tests: ${JSON.stringify(added)}`);

    const ta = attemptsOfNode(w, cardRoot, 'tests');
    for (const a of ta.filter((x) => x.state === 'done')) {
      assert.equal(a.model, FLASH);
      const snaps = snapshotsOf(w, a.id);
      assert.ok(snaps.length >= 1 && snaps.every((s) => s.ref.startsWith(`refs/fleet/${cardRoot}/${a.task}/${a.id}/`)), JSON.stringify(snaps));
      for (const s of snaps) assert.deepEqual(refsOf(w.clone, s.ref), [s.ref]);
    }
    const wt = q<{ worktree: string }>(w, 'SELECT worktree FROM tasks WHERE id = ?', cardRoot)[0]!.worktree;
    assert.equal(fs.existsSync(path.join(wt, '.esa')), false, 'no .esa/ in the worktree');

    const jobDirs = ta.map((a) => jobDirFor(path.join(w!.dirs.state, 'esa'), a.task, a.n));
    await cancelAndAssertClean(w, cardRoot, specRoot, jobDirs);
    await stopWorld(w);
  });
});
