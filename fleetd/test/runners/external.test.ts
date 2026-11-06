// 6d: external checks, `external:ci` (STEP-2-PLAN §3 6d; DESIGN §4 Templates "A check by external is a
// wait: fleetd polls, and the node accrues no active time", Land and QA, §2b "GitHub" (one token per account,
// scoped to that account's repos), §3 (active time), §12 merge.json ci_checks; §2.4's port idempotency
// ("pollExternal is a set"); BUILD-STATUS G83, G22 (a failed external check with no send_back escalates at
// fleetd; the engine's), G130; the 6d test-review rulings (try 1): checks are read as JSON, never gh's text;
// no checks at all is pending, with an owner issue after a no-checks window). Unit level: a FakeClock drives
// the poll timer; fixture-6d.ts's fake gh answers `gh pr view --json statusCheckRollup` in gh's own shapes
// and refuses `gh pr checks`.
//
// Seam (src/runners/external.ts):
//   export const NO_CHECKS_MS: number;                   // 30 min: the no-checks window's default (G-item: policy.json)
//   export interface ExternalDeps {
//     paths: Paths; store: Store; config: () => FleetConfig;
//     artifacts: Pick<Ports, 'readArtifact'>;           // the qa pipeline's input, on its root (G47)
//     issues: Pick<Ports, 'raiseIssue'>;
//     events: { handle(ev: EngineEvent): Promise<void> };   // the answer, as the `external` event
//     clock: Clock; intervalMs: number;
//     noChecksMs?: number;                              // default NO_CHECKS_MS
//   }
//   export class ExternalChecks implements ExternalPort {   // FleetPorts' `external` sub-port (0e)
//     constructor(d: ExternalDeps);
//     pollExternal(task: TaskRow, key?: number): void;   // sync; starts polling the task
//     resume(): void;      // at startup: every running task performed by external:<name> is polled again
//     stop(): void;        // every timer cleared (shutdown)
//     polling(): TaskId[]; // the tasks being polled, ascending
//   }
//
// Rules pinned here:
//   - The check reads its qa pipeline's `qa-run` (readArtifact on the pipeline's root task), as land wrote
//     it into qa-runs[] (land.test.ts). [§4 Land and QA "QA then tests whichever build exists, the PR's CI
//     build or the local one"]
//   - G83: a qa-run of kind 'build' is answered { kind: 'external', task, status: 'success' } without gh and
//     without the clock moving; nothing is left polling, no timer left.
//   - A qa-run of kind 'pr': every intervalMs on deps.clock, `gh pr view <its branch or number> --json ...`
//     with statusCheckRollup among the fields, --repo <org>/<repo> of the key, and GH_TOKEN the project's
//     account's token (§2b scopes each token to its account's repos), whichever account's pipeline it is;
//     never in argv. Never `gh pr checks` (its text lines carry spoofable names; ruling). A check is a
//     CheckRun (name; status, conclusion) or a StatusContext (context; state). With merge.json ci_checks
//     only the checks of exactly those names count, and a named check not yet reported is pending; without
//     it every reported check counts. A counted check failed, cancelled, timed out or errored → status
//     'failure'; every counted check completed with success, skipped or neutral (impl review 1: NEUTRAL
//     passes, as GitHub counts it for a required check) → 'success'; else (ACTION_REQUIRED, STALE, in
//     progress) nothing yet. After
//     an answer the task's timer is gone.
//   - No checks reported at all is pending (the usual first poll). With no final answer within the window
//     (noChecksMs, from when polling starts; impl review 1) one owner issue (the engineer account) is raised,
//     once, naming why: no checks, the ci_checks never reported, the non-final conclusions, or both heads
//     when the PR's head is not the qa-run's (whose checks then answer nothing); it is still never a success.
//     The forge-supplied part of its text is capped (re-review nit).
//   - A set: pollExternal again for a task already polled starts no second timer.
//   - A gh that fails (here: authentication, exit 4) answers nothing; the poll goes on.
//   - A task that is no longer running (cancelled while polled) gets no answer and is dropped (no timer).
//   - No attempts row is ever written for the node: an external check accrues no active time.
//   - resume(): a poll-external effect settles 'done' when issued (it is sync), so after a restart nothing
//     would poll; resume() polls every running external-performed task (and only those).
//   - stop(): no timer left.
//   - No token file → no gh, one owner issue naming accounts/<account>.github, and never a success.
//
// Left open: intervalMs's default; the first poll's timing within the first interval; backoff after
// failures; how many failed polls raise an issue; a qa-run that is missing or of an unknown kind (never a
// success); the success's citation of build-ref, which the `external` event cannot carry (G-item);
// NEUTRAL and ACTION_REQUIRED conclusions; the no-checks issue's text; whether it is resolved when checks
// appear.
//
// Until src/runners/external.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ExternalChecks, jobItems, rollupStatus, statusItems, type ExternalDeps } from '../../src/runners/external.ts';
import { DiskArtifacts } from '../../src/ports/artifacts.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { AccountName, ProjectKey, TaskId } from '../../src/domain.ts';
import { seedPipeline } from '../helpers/store.ts';
import { sh, until } from '../helpers/git-repo.ts';
import {
  BUILD_KEY, PR_KEY, SAM_KEY, SKIP, TOKENS, allText, fixture, forgeFor, ghCalls, ghSub, node, shims, type Fx, type GhState, type Rec,
} from './fixture-6d.ts';

const s = shims();
const INTERVAL = 30_000;
const KEYS = [BUILD_KEY, PR_KEY, SAM_KEY];

interface Rig { ext: ExternalChecks; events: EngineEvent[] }
function rig(fx: Fx, o: { intervalMs?: number; noChecksMs?: number } = {}): Rig {
  const events: EngineEvent[] = [];
  const deps: ExternalDeps = {
    paths: fx.p, store: fx.store, config: () => fx.cfg, artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }),
    issues: fx.issues, events: { handle: async (ev: EngineEvent): Promise<void> => { events.push(ev); } },
    clock: fx.clock, intervalMs: o.intervalMs ?? INTERVAL, ...(o.noChecksMs !== undefined ? { noChecksMs: o.noChecksMs } : {}),
  };
  return { ext: new ExternalChecks(deps), events };
}

const BRANCH = 'fleet/spec/77';
/** A qa pipeline of `key` (for `account`, default the project's) whose root holds `qaRun`, and its running ci check. */
function qa(fx: Fx, key: ProjectKey, qaRun: unknown, account?: AccountName): TaskRow {
  const root = seedPipeline(fx.store, { template: 'qa', project: key, account: account ?? fx.cfg.projects.get(key)!.account });
  new DiskArtifacts({ store: fx.store, paths: fx.p }).writeArtifact(fx.store.tasks.get(root)!, 'qa-run', qaRun);
  return node(fx, root, 'ci', 'check', { kind: 'external', name: 'ci' }, 'running', ['qa-run']);
}
const prRun = { kind: 'pr', number: 1, url: 'https://github.com/acme/widget/pull/1', branch: BRANCH, head: 'f'.repeat(40) };
function forge(fx: Fx, key: ProjectKey, checks: NonNullable<GhState['checks']>[string], more: Partial<GhState> = {}): void {
  forgeFor(fx, key, { prs: [{ number: 1, head: BRANCH, base: 'main', state: 'OPEN', url: prRun.url }], checks: { [BRANCH]: checks }, ...more });
}
const isPoll = (c: Rec): boolean => {
  if (ghSub(c) !== 'pr view') return false;
  const i = c.argv.indexOf('--json');
  const fields = i >= 0 ? c.argv[i + 1] ?? '' : c.argv.find((a) => a.startsWith('--json='))?.slice(7) ?? '';
  return fields.split(',').includes('statusCheckRollup');
};
const polls = (): Rec[] => ghCalls(s).filter(isPoll);
/**
 * Intervals until one makes a poll (asserted): a poll may be skipped while the one before it is still out,
 * so the clock is moved again until the next one shows.
 */
async function tick(fx: Fx, ms = INTERVAL): Promise<void> {
  const before = polls().length;
  for (let i = 0; i < 20; i++) {
    fx.clock.advance(ms);
    if (await until(() => polls().length > before, 1_000)) return;
  }
  assert.fail('no interval polled the forge');
}
const answered = (r: Rig, n = 1): Promise<boolean> => until(() => r.events.length >= n, 10_000);
const noTimers = (fx: Fx): Promise<boolean> => until(() => fx.clock.pending === 0, 10_000);
const noAttempts = (fx: Fx, t: TaskId): void => assert.deepEqual(fx.store.attempts.byTask(t), [], 'no attempt: no active time');
const neverPrChecks = (): void => assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr checks'), 'never gh pr checks');

describe('external:ci on a build land (G83)', { skip: SKIP, timeout: 60_000 }, () => {
  it('answers success at once, with no gh and nothing left polling', async () => {
    const fx = fixture(s, { keys: KEYS });
    const t = qa(fx, BUILD_KEY, { kind: 'build', head: 'e'.repeat(40) });
    const r = rig(fx);
    r.ext.pollExternal(t, 7);
    assert.ok(await answered(r), 'answered without the clock moving');
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'success' }]);
    assert.equal(ghCalls(s).length, 0);
    assert.deepEqual(r.ext.polling(), []);
    assert.equal(fx.clock.pending, 0);
    noAttempts(fx, t.id);
  });
});

describe('external:ci on a pr land: the PR\'s statusCheckRollup on a timer', { skip: SKIP, timeout: 120_000 }, () => {
  it('polls with --repo and GH_TOKEN; pending answers nothing; all passed or skipped answers success; then no timer', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pending' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    assert.deepEqual(r.ext.polling(), [t.id]);
    await tick(fx);
    const c = polls().at(-1)!;
    assert.ok(c.argv.includes(BRANCH) || c.argv.includes('1'), JSON.stringify(c.argv));
    const i = c.argv.findIndex((a) => a === '--repo' || a === '-R');
    assert.ok((i >= 0 && c.argv[i + 1] === 'acme/widget') || c.argv.includes('--repo=acme/widget'));
    assert.equal(c.env.GH_TOKEN, TOKENS.owner);
    assert.ok(!allText(c.argv).includes(TOKENS.owner));
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pass' }, { name: 'lint', bucket: 'skipping' }]);
    await tick(fx);
    assert.ok(await answered(r));
    assert.ok(await noTimers(fx), 'answered: its timer is gone');
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'success' }], 'and the pending poll answered nothing');
    assert.deepEqual(r.ext.polling(), []);
    neverPrChecks();
    noAttempts(fx, t.id);
  });

  it('a counted check failed, or cancelled, answers failure', async () => {
    for (const bucket of ['fail', 'cancel'] as const) {
      const fx = fixture(s, { keys: KEYS });
      forge(fx, PR_KEY, [{ name: 'test', bucket }]);
      const t = qa(fx, PR_KEY, prRun);
      const r = rig(fx);
      r.ext.pollExternal(t);
      await tick(fx);
      assert.ok(await answered(r), bucket);
      assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'failure' }], bucket);
    }
  });

  it('check names are matched exactly: a spoofed name never stands in for the failing ci_check', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'evil\ntest\tpass', bucket: 'pass' }, { name: 'test\tpass', bucket: 'pass' }, { name: 'test', bucket: 'fail' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'failure' }]);
    neverPrChecks();
  });

  it('names are matched whole: `test\tpass` and `test (ubuntu)` passing are not the ci_check `test`', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test\tpass', bucket: 'pass' }, { name: 'test (ubuntu)', bucket: 'pass' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    await tick(fx);
    assert.deepEqual(r.ext.polling(), [t.id], 'still pending: test is not reported');
    forge(fx, PR_KEY, [{ name: 'test\tpass', bucket: 'pass' }, { name: 'test (ubuntu)', bucket: 'pass' }, { name: 'test', bucket: 'fail' }]);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'failure' }], 'the loose names never answered');
  });

  it('ci_checks: only the named checks count; a named check not yet reported is pending', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'lint', bucket: 'fail' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    forge(fx, PR_KEY, [{ name: 'lint', bucket: 'fail' }, { name: 'test', bucket: 'pass' }]);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'success' }], 'lint never counted; test pending until reported');
  });

  it("without ci_checks every reported check counts, StatusContexts too; the project's account's token", async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, SAM_KEY, [{ name: 'test', bucket: 'pass' }, { name: 'lint', bucket: 'fail', type: 'status' }]);
    const t = qa(fx, SAM_KEY, { ...prRun, url: 'https://github.com/sam/notes/pull/1' }, 'owner');
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'failure' }]);
    assert.equal(polls().at(-1)!.env.GH_TOKEN, TOKENS.second, "the owner's pipeline on her project uses her token");
  });

  it('no checks reported yet is pending, on a ci_checks project too', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, []);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    await tick(fx);
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pass' }]);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'success' }]);
  });

  it('no checks at all past the no-checks window: one owner issue, still never a success', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, SAM_KEY, []);
    const t = qa(fx, SAM_KEY, prRun);
    const r = rig(fx, { intervalMs: 60_000 });
    const t0 = fx.clock.now();
    r.ext.pollExternal(t);
    while (fx.clock.now() - t0 < 15 * 60_000) await tick(fx, 60_000);
    assert.equal(fx.raised.length, 0, 'not within the 30 min window (the default)');
    while (fx.clock.now() - t0 < 45 * 60_000) await tick(fx, 60_000);
    assert.ok(await until(() => fx.raised.length > 0, 10_000), 'raised past the window');
    for (let i = 0; i < 3; i++) await tick(fx, 60_000);
    assert.equal(fx.raised.length, 1, 'once');
    assert.equal(fx.raised[0]!.account, 'owner', 'the engineer account');
    assert.ok(!r.events.some((e) => e.kind === 'external' && e.status === 'success'));
    assert.deepEqual(r.ext.polling(), [t.id], 'still waiting');
    r.ext.stop();
  });

  it('is a set: a second pollExternal starts no second timer', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pending' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t, 1);
    const one = fx.clock.pending;
    assert.ok(one >= 1);
    r.ext.pollExternal(fx.store.tasks.get(t.id)!, 1);
    r.ext.pollExternal(fx.store.tasks.get(t.id)!, 2);
    assert.equal(fx.clock.pending, one, 'no second timer');
    assert.deepEqual(r.ext.polling(), [t.id]);
    r.ext.stop();
    assert.equal(fx.clock.pending, 0);
  });

  it('a failing gh answers nothing and the poll goes on', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pass' }], { token: 'ghp_someoneElse' });
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pass' }]);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'success' }], 'the refused poll answered nothing');
  });

  it('a task cancelled while polled gets no answer and is dropped', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pending' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    fx.store.tasks.setState(t.id, 'cancelled', 'test: cancelled');
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pass' }]);
    fx.clock.advance(INTERVAL);
    assert.ok(await noTimers(fx), 'dropped');
    assert.deepEqual(r.events, []);
    assert.deepEqual(r.ext.polling(), []);
  });

  it('resume() polls every running external task, and stop() ends all polling', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pending' }]);
    const t = qa(fx, PR_KEY, prRun);
    qa(fx, BUILD_KEY, { kind: 'build', head: 'e'.repeat(40) });
    const done = qa(fx, PR_KEY, prRun);
    fx.store.tasks.setState(done.id, 'done', 'test: answered before the restart');
    const userCheck = node(fx, t.root, 'approve', 'check', { kind: 'user' }, 'needs-approval');
    const r = rig(fx);
    r.ext.resume();
    assert.ok(await answered(r), 'the build qa-run is answered at once');
    assert.ok(r.ext.polling().includes(t.id), 'the running pr check is polled again');
    assert.ok(!r.ext.polling().includes(done.id) && !r.ext.polling().includes(userCheck.id), 'only running external tasks');
    await tick(fx);
    r.ext.stop();
    assert.equal(fx.clock.pending, 0, 'stopped');
    assert.deepEqual(r.ext.polling(), []);
  });

  it('no token file: no gh, one owner issue naming the file, never a success', async () => {
    const fx = fixture(s, { keys: KEYS, tokens: ['owner'] });
    forge(fx, SAM_KEY, [{ name: 'test', bucket: 'pass' }]);
    const t = qa(fx, SAM_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    fx.clock.advance(INTERVAL);
    assert.ok(await until(() => fx.raised.length > 0, 10_000));
    for (let i = 0; i < 2; i++) {
      fx.clock.advance(INTERVAL);
      assert.equal(await until(() => fx.raised.length > 1, 1_000), false, 'no second issue on a later poll');
    }
    r.ext.stop();
    assert.equal(ghCalls(s).length, 0);
    assert.ok(!r.events.some((e) => e.kind === 'external' && e.status === 'success'));
    assert.equal(fx.raised.length, 1, JSON.stringify(fx.raised));
    assert.equal(fx.raised[0]!.account, 'owner');
    assert.ok(`${fx.raised[0]!.title}\n${fx.raised[0]!.text}`.includes('second.github'));
  });
});

describe('external:ci: impl review 1 rows (NEUTRAL, the no-final-answer window)', { skip: SKIP, timeout: 120_000 }, () => {
  const WINDOW = 3 * INTERVAL;
  /** Polls until past the window, then a few more: the issues raised by then. */
  async function pastWindow(fx: Fx): Promise<void> {
    const t0 = fx.clock.now();
    while (fx.clock.now() - t0 <= WINDOW) await tick(fx);
    assert.ok(await until(() => fx.raised.length > 0, 10_000), 'raised past the window');
    for (let i = 0; i < 2; i++) await tick(fx);
  }

  it('a NEUTRAL conclusion counts as a pass', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'neutral' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    assert.ok(await answered(r));
    assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: 'success' }]);
  });

  it('ACTION_REQUIRED waits; past the window one engineer issue names it; never a success', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'action' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx, { noChecksMs: WINDOW });
    r.ext.pollExternal(t);
    await pastWindow(fx);
    assert.equal(fx.raised.length, 1, 'once');
    assert.equal(fx.raised[0]!.account, 'owner');
    assert.ok(fx.raised[0]!.text.includes('ACTION_REQUIRED'), fx.raised[0]!.text);
    assert.deepEqual(r.events, []);
    assert.deepEqual(r.ext.polling(), [t.id]);
    r.ext.stop();
  });

  it("a ci_check never reported: past the window the issue names it; the others passing answer nothing", async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'lint', bucket: 'pass' }]);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx, { noChecksMs: WINDOW });
    r.ext.pollExternal(t);
    await pastWindow(fx);
    assert.equal(fx.raised.length, 1);
    assert.ok(fx.raised[0]!.text.includes('"test"'), fx.raised[0]!.text);
    assert.deepEqual(r.events, []);
    r.ext.stop();
  });

  it("the PR at another head than the qa-run's: passing checks answer nothing; the issue names both heads", async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pass' }]);
    sh(fx.src[PR_KEY]!, ['push', '-q', fx.forge[PR_KEY]!, `main:refs/heads/${BRANCH}`]);
    const prHead = sh(fx.src[PR_KEY]!, ['rev-parse', 'main']);
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx, { noChecksMs: WINDOW });
    r.ext.pollExternal(t);
    await pastWindow(fx);
    assert.deepEqual(r.events, [], "another head's checks are not this run's");
    assert.equal(fx.raised.length, 1);
    assert.ok(fx.raised[0]!.text.includes(prHead) && fx.raised[0]!.text.includes(prRun.head), fx.raised[0]!.text);
    r.ext.stop();
  });
  it('forge-supplied text in the issue is capped: a 5000-character check name (re-review nit)', async () => {
    const fx = fixture(s, { keys: KEYS });
    const long = 'x'.repeat(5000);
    forge(fx, SAM_KEY, [{ name: long, bucket: 'action' }]);
    const t = qa(fx, SAM_KEY, prRun);
    const r = rig(fx, { noChecksMs: WINDOW });
    r.ext.pollExternal(t);
    await pastWindow(fx);
    assert.equal(fx.raised.length, 1);
    assert.ok(fx.raised[0]!.text.length < 1000, `capped: ${fx.raised[0]!.text.length} characters`);
    assert.ok(!fx.raised[0]!.text.includes(long));
    r.ext.stop();
  });
});


// Owner's ruling 2026-11-05 (option A), measured the same day: on a private repo a fine-grained token's rollup is
// refused, so the PR is read without it and the head's commit statuses and Actions jobs decide.
describe('external:ci with the rollup refused (a fine-grained token on a private repo)', { skip: SKIP, timeout: 120_000 }, () => {
  it('statuses and Actions jobs answer: all passed → success; a failed job → failure; ci_checks match job names', async () => {
    for (const [checks, want] of [
      [[{ name: 'test', bucket: 'pass' }, { name: 'lint', bucket: 'pass', type: 'status' }], 'success'],
      [[{ name: 'test', bucket: 'fail' }], 'failure'],
      [[{ name: 'test', bucket: 'pass' }, { name: 'other', bucket: 'fail' }], 'success'],   // PR_KEY's ci_checks: ['test']
    ] as const) {
      const fx = fixture(s, { keys: KEYS });
      forge(fx, PR_KEY, [...checks], { private: true });
      const t = qa(fx, PR_KEY, prRun);
      const r = rig(fx);
      r.ext.pollExternal(t);
      await tick(fx);
      assert.ok(await answered(r), JSON.stringify(checks));
      assert.deepEqual(r.events, [{ kind: 'external', task: t.id, status: want }], JSON.stringify(checks));
      assert.ok(ghCalls(s).some((c) => c.argv[0] === 'api' && String(c.argv[1]).includes('/actions/runs')), 'the Actions runs were read');
      r.ext.stop();
    }
  });

  it('review: a REST read that fails keeps the answer pending even when every job read passed', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, SAM_KEY, [{ name: 'test', bucket: 'pass' }], { private: true, fail: { api: { code: 1, stderr: 'HTTP 502' } } });
    const t = qa(fx, SAM_KEY, { ...prRun, url: 'https://github.com/sam/notes/pull/1' }, 'owner');
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    assert.equal(await until(() => r.events.length > 0, 1_000), false, 'no success with a source unread');
    r.ext.stop();
  });

  it('a pending job waits', async () => {
    const fx = fixture(s, { keys: KEYS });
    forge(fx, PR_KEY, [{ name: 'test', bucket: 'pending' }], { private: true });
    const t = qa(fx, PR_KEY, prRun);
    const r = rig(fx);
    r.ext.pollExternal(t);
    await tick(fx);
    assert.equal(await until(() => r.events.length > 0, 1_000), false, 'no answer while a job is pending');
    r.ext.stop();
  });
});

describe('statusItems and jobItems: REST in the rollup\'s shapes', () => {
  it('maps lowercase states, statuses and conclusions; an action_required run with no jobs is one pending item', () => {
    assert.deepEqual(statusItems({ statuses: [{ context: 'ci/x', state: 'failure' }] }), [{ __typename: 'StatusContext', context: 'ci/x', state: 'FAILURE' }]);
    assert.deepEqual(statusItems(undefined), []);
    assert.deepEqual(jobItems({ name: 'w' }, { jobs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }),
      [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }]);
    assert.deepEqual(jobItems({ name: '.NET Core CI', status: 'completed', conclusion: 'action_required' }, { jobs: [] }),
      [{ __typename: 'CheckRun', name: '.NET Core CI', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }]);
    assert.equal(rollupStatus(jobItems({ name: 'w', status: 'completed', conclusion: 'action_required' }, { jobs: [] })).status, 'pending');
    // review: a run with no jobs counts as itself
    assert.equal(rollupStatus(jobItems({ name: 'w', status: 'completed', conclusion: 'startup_failure' }, { jobs: [] })).status, 'failure');
    assert.equal(rollupStatus(jobItems({ name: 'w', status: 'queued', conclusion: null }, undefined)).status, 'pending');
  });
});
