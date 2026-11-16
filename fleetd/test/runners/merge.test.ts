// 6d: merge (STEP-2-PLAN §3 6d; DESIGN §0 merge, §2b "Git through fleetd" (the branch rules: no force, no
// delete of the target, nothing outside refs/heads/, fleetd's own fleet/* branches pushed by nobody), §4
// Merge, §12 merge.json; STEP-4-PLAN G68 with BUILD-STATUS G88, G119–G121, G138 (the ff round trip rides
// beside the wakes as ff_requests); G43 (fleetd's commits are authored fleetd)). Unit level with real git:
// fleetd-shaped clones, 2b's GitWorktrees, a local bare forge, fixture-6d.ts's recording git and fake gh on
// PATH, F1's WakeQueue over the store.
//
// Seam (src/runners/merge.ts):
//   export type MergeOutcome =
//     | { kind: 'merged'; head: string; ff?: number }   // head: what the target now is; ff: the ff_requests id queued
//     | { kind: 'target-taken'; head: string }          // the moved target merged into the spec branch: QA again
//     | { kind: 'target-conflict'; files: string[] }    // sorted repo paths; to the project judge
//     | { kind: 'failed'; report: string };             // a report file under <tasks>/<task>/reports/
//   export interface MergeDeps {
//     paths: Paths; store: Store; config: () => FleetConfig;
//     worktrees: Pick<Worktrees, 'ensureSpec' | 'envFor'>;
//     runner: Pick<ScriptRunner, 'exclusive'>;          // the spec root's mutex (6a) around the take-in
//     wakes: Pick<WakeQueue, 'requestFf'>;
//     issues: Pick<Ports, 'raiseIssue'>;
//     events: { handle(ev: EngineEvent): Promise<void> };   // pollForge's answer
//     clock: Clock; intervalMs: number;                 // pollForge's timer
//   }
//   export class Merge {
//     constructor(d: MergeDeps);
//     run(task: TaskRow): Promise<MergeOutcome>;   // the spec's running `merge` node (script:merge); delivers nothing
//     pollForge(): Promise<TaskId[]>;              // merge-approval tasks it answered
//     start(): void; stop(): void;                 // pollForge every intervalMs on deps.clock
//   }
//   export function mergeEvent(task: TaskRow, o: MergeOutcome): EngineEvent;
//
// Rules pinned here:
//   - The ancestor check first, against the clone's refs/heads/<target>: when the target is an ancestor of
//     the spec head, merge proceeds; when the target already contains the spec head (is-ancestor spec
//     target, impl review 1) it is merged with nothing written: no update-ref, no take-in, no ff request. [§4 Merge "git merge-base --is-ancestor <target> <spec branch>"]
//   - build: `update-ref [-m <msg>] refs/heads/<target> <spec head> <old head>` (exactly that, after the -c
//     set) in the clone (GIT_DIR the clone, no work tree), through fleetd's git; the outcome is merged with
//     head = the spec head. A move between the check and the update-ref is refused by the old-value guard:
//     the owner's commit stays, and merge reads the target again and, now that it is no ancestor, takes it
//     in (target-taken, below). A target that is not a valid branch name, or under fleet/, is
//     refused before any write. No other ref is written. [§4 Merge "fast-forwards the target ... with git
//     update-ref"; §2b branch rules]
//   - build, the checkout: one ff request (ff_requests, never a wake: G88) for the pipeline's account with
//     the project, the spec root, the target, the new head and the project's checkout; its id is the
//     outcome's ff. A project with no checkout gets none (the merge waits in the clone). A re-run once the
//     target is at the spec head is merged again with no second request; a target already at the spec head
//     with no request (a crash between the update-ref and the request) gets exactly one. [§4 Merge; G68]
//   - Target moved (not an ancestor), build and pr alike: under runner.exclusive(spec root), `git merge` of
//     the target into the spec branch in the spec worktree through fleetd's git. Clean → the spec branch's
//     head is a merge commit, parents [old spec head, target head], committed by fleetd; the worktree is left
//     clean (no MERGE_HEAD); the target is not moved, no ff request, no gh merge; the outcome is target-taken
//     with that head. A conflict → target-conflict naming the conflicted files; the spec branch and the target
//     are unchanged. [§4 Merge "runs git merge of the target into the spec branch in the spec worktree and
//     runs QA again; a conflict there goes to the project judge"]
//   - pr asks the forge first (impl review 1): a PR MERGED with headRefOid the spec head is merged (the
//     approval, even when the clone's target moved during QA: no take-in); MERGED at another head is failed
//     with a report naming both. Only an OPEN PR gets the clone's ancestor check and take-in, and is merged
//     only at the spec head (an OPEN PR at another head is failed, no pr merge).
//   - pr: with the PR open, `gh pr merge <fleet/spec/root>` with --repo <org>/<repo>, exactly one merge method,
//     --match-head-commit <spec head>, never --admin, GH_TOKEN the project's account's (§2b); a PR already merged
//     on the forge is merged with no `pr merge`; a closed one, or a refused `pr merge`, is failed with a
//     report that holds no token. [§4 Merge "For pr, fleetd merges the PR (gh pr merge)"]
//   - pollForge: for each `approval: merge` check by user (by its pipeline's template_def) waiting in
//     needs-approval on a pr project whose PR is MERGED on the forge, it delivers
//     { kind: 'user-check', task, decision: 'accept', by: <the pipeline's account> }; open PRs, other user
//     checks and build projects get nothing (build projects no gh at all). start() runs it on deps.clock every
//     intervalMs; stop() ends that. Merged on the forge at another head than the spec branch's is no approval
//     (re-review nit). [§4 Merge "A PR the user merged on the forge, which fleetd detects by
//     polling, counts as the approval"]
//   - mergeEvent: merged → { kind: 'script', task, ok: true }; failed → { kind: 'script', task, ok: false,
//     report }; target-taken → { kind: 'script', task, ok: false, reland: true, report }, which routing sends back
//     through land and QA (G241); target-conflict → { kind: 'script', task, ok: false, report } naming the files, so
//     routing escalates it to the user as script-failed: no project-judge route yet (G241), and a null left the task
//     running with nothing to move it.
//
// Left open: the merge commit's message and trailers; the worktree after a conflict (markers left or the
// merge aborted); (the clone following a pr merge and the forge's target before the
// ancestor check are pinned in forge-sync.test.ts); the merge method; failed's report text; how a dirty spec worktree from a
// crash mid-take-in is recovered (integrate's MERGE_HEAD → merge --abort rule is the likely one); the
// project judge vs the general one; pollForge's per-PR backoff.
//
// Until src/runners/merge.ts exists this file fails to import.

import { describe, it } from 'node:test';
import { DiskArtifacts } from '../../src/ports/artifacts.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Merge, mergeEvent, type MergeDeps, type MergeOutcome } from '../../src/runners/merge.ts';
import { WakeQueue } from '../../src/wakes/queue.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { ProjectKey, TaskId } from '../../src/domain.ts';
import {
  BUILD_KEY, NOCO_KEY, PR_KEY, TOKENS, allText, beforeUpdateRef, failNextGit, fixture, forgeFor, ghCalls, ghState, ghSub, moveTarget, node, refOf,
  seedSpec, shims, specHead, splitGit, workCommit, SKIP, type Fx, type Shims, type Rec, type Spec,
} from './fixture-6d.ts';
import { gitTry, sh, until } from '../helpers/git-repo.ts';

const s = shims();
const gitCallsFailed = (sh_: Shims): boolean => !fs.existsSync(path.join(sh_.dir, 'hook-fail'));
const KEYS = [BUILD_KEY, NOCO_KEY, PR_KEY];
const INTERVAL = 60_000;

interface Rig { merge: Merge; events: EngineEvent[]; held: TaskId[]; mergesInside: number; wakes: WakeQueue }
function rig(fx: Fx, o: { config?: () => FleetConfig } = {}): Rig {
  const events: EngineEvent[] = [];
  const r: Rig = { merge: undefined as unknown as Merge, events, held: [], mergesInside: 0, wakes: new WakeQueue(fx.store) };
  const merges = (): number => fx.fleetGit().filter((x: Rec) => splitGit(x.argv).args[0] === 'merge').length;
  const deps: MergeDeps = {
    paths: fx.p, store: fx.store, config: o.config ?? (() => fx.cfg), worktrees: fx.wt,
    runner: { exclusive: async <T>(root: TaskId, fn: () => Promise<T>): Promise<T> => {
      r.held.push(root);
      const n0 = merges();
      try { return await fn(); } finally { r.mergesInside += merges() - n0; }
    } },
    wakes: r.wakes, artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues,
    events: { handle: async (ev: EngineEvent): Promise<void> => { events.push(ev); } },
    clock: fx.clock, intervalMs: INTERVAL,
  };
  r.merge = new Merge(deps);
  return r;
}

const target = (fx: Fx, key: ProjectKey): string | null => refOf(fx, key, 'refs/heads/main');
/** fleetd's update-ref argvs, a reflog `-m <msg>` taken out. */
const updateRefs = (fx: Fx): string[][] => fx.fleetGit().map((x) => splitGit(x.argv).args).filter((a) => a[0] === 'update-ref' && !/^refs\/fleet\/[0-9]+\/base$/.test(a[1] ?? ''))   // 10b's evidence base
  .map((a) => { const i = a.indexOf('-m'); return i > 0 ? [...a.slice(0, i), ...a.slice(i + 2)] : a; });
const ffs = (fx: Fx, account = 'owner') => new WakeQueue(fx.store).repo.pendingFf(account);
const mergedPr = (fx: Fx, sp: Spec, key: ProjectKey, state: 'OPEN' | 'MERGED' | 'CLOSED'): void => {
  const branch = `fleet/spec/${sp.root}`;
  sh(fx.clone[key]!, ['push', '-q', fx.forge[key]!, `refs/heads/${branch}:refs/heads/${branch}`]);
  forgeFor(fx, key, { prs: [{ number: 3, head: branch, base: 'main', state, url: `https://github.com/acme/widget/pull/3` }] });
};
async function notMerged(p: Promise<MergeOutcome>): Promise<void> {
  try {
    const o = await p;
    assert.notEqual(o.kind, 'merged', JSON.stringify(o));
  } catch {
    // a rejection is not a merge either
  }
}

describe('merge build: the ancestor check, update-ref in the clone, the ff request', { skip: SKIP, timeout: 120_000 }, () => {
  it('fast-forwards the target with update-ref <target> <spec head> <old head> in the clone and queues one ff request', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const old = target(fx, BUILD_KEY)!;
    const r = rig(fx);
    const o = await r.merge.run(sp.merge);
    assert.equal(o.kind, 'merged', JSON.stringify(o));
    assert.equal((o as { head: string }).head, sp.head);
    assert.equal(target(fx, BUILD_KEY), sp.head, 'the target is the spec head');
    assert.equal(specHead(fx, sp.root), sp.head, 'the spec branch is not moved');
    const ups = updateRefs(fx);
    assert.deepEqual(ups, [['update-ref', 'refs/heads/main', sp.head, old]], 'exactly one guarded update-ref of the target');
    const up = fx.fleetGit().find((x) => splitGit(x.argv).args[0] === 'update-ref')!;
    assert.equal(fs.realpathSync(up.env.GIT_DIR!), fs.realpathSync(fx.clone[BUILD_KEY]!), 'in the clone');
    assert.equal(up.env.GIT_WORK_TREE, undefined, 'no work tree');
    const reqs = ffs(fx);
    assert.equal(reqs.length, 1);
    assert.deepEqual({ ...reqs[0]! }, { ...reqs[0]!, account: 'owner', project: BUILD_KEY, root: sp.root, target: 'main', head: sp.head, checkout: fx.checkout });
    assert.equal((o as { ff?: number }).ff, reqs[0]!.id);
    assert.equal(ghCalls(s).length, 0, 'no gh on a build project');
    assert.deepEqual(mergeEvent(sp.merge, o), { kind: 'script', task: sp.merge.id, ok: true });
    // A re-run (an effect re-issued after a crash): merged, no second request.
    const again = await rig(fx).merge.run(sp.merge);
    assert.equal(again.kind, 'merged');
    assert.equal(target(fx, BUILD_KEY), sp.head);
    assert.equal(ffs(fx).length, 1, 'no second ff request');
  });

  it('a crash between the update-ref and the request: the target already at the spec head, no request → exactly one', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    sh(fx.clone[BUILD_KEY]!, ['update-ref', 'refs/heads/main', sp.head]);
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'merged', JSON.stringify(o));
    assert.equal(target(fx, BUILD_KEY), sp.head);
    const reqs = ffs(fx);
    assert.equal(reqs.length, 1, 'exactly one request');
    assert.equal(reqs[0]!.head, sp.head);
    assert.equal((o as { ff?: number }).ff, reqs[0]!.id);
  });

  it('a project with no checkout gets no ff request: the merge waits in the clone', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, NOCO_KEY);
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'merged');
    assert.equal(target(fx, NOCO_KEY), sp.head);
    assert.equal(ffs(fx).length, 0);
    assert.equal((o as { ff?: number }).ff, undefined);
  });

  it('a target moved between the check and the update-ref keeps the owner\'s commit and is taken in (the old-value guard)', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const src = fx.src[BUILD_KEY]!;
    fs.writeFileSync(path.join(src, 'README.md'), 'hello again\n');
    sh(src, ['commit', '-qam', 'owner, racing']);
    const owners = sh(src, ['rev-parse', 'HEAD']);
    beforeUpdateRef(s, `env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null /usr/bin/git -C '${src}' push -q '${fx.clone[BUILD_KEY]}' main\n`);
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'target-taken', JSON.stringify(o));
    assert.equal(target(fx, BUILD_KEY), owners, "the owner's push stands");
    const head = specHead(fx, sp.root);
    assert.equal((o as { head: string }).head, head);
    assert.equal(gitTry(fx.clone[BUILD_KEY]!, ['merge-base', '--is-ancestor', owners, head]).status, 0, "the spec branch now holds the owner's commit");
    assert.equal(ffs(fx).length, 0, 'no ff request');
  });

  it('refuses a target that is not a branch name or is one of fleetd\'s own, before any write', async () => {
    for (const bad of ['main..x', 'fleet/spec/1']) {
      const fx = fixture(s, { keys: KEYS });
      const sp = await seedSpec(fx, BUILD_KEY);
      const projects = new Map(fx.cfg.projects);
      const p = projects.get(BUILD_KEY)!;
      projects.set(BUILD_KEY, { ...p, merge: { ...p.merge!, target: bad } });
      const cfg: FleetConfig = { ...fx.cfg, projects };
      const before = sh(fx.clone[BUILD_KEY]!, ['for-each-ref']);
      await notMerged(rig(fx, { config: () => cfg }).merge.run(sp.merge));
      assert.deepEqual(updateRefs(fx), [], `no update-ref for target ${bad}`);
      assert.equal(sh(fx.clone[BUILD_KEY]!, ['for-each-ref']), before, 'no ref changed');
      assert.equal(ffs(fx).length, 0);
    }
  });

  it('a target that already contains the spec head is merged with nothing written (impl review 1)', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const src = fx.src[BUILD_KEY]!;
    sh(src, ['fetch', '-q', fx.clone[BUILD_KEY]!, `refs/heads/fleet/spec/${sp.root}`]);
    sh(src, ['merge', '-q', '--ff-only', 'FETCH_HEAD']);
    const past = moveTarget(fx, BUILD_KEY, { 'README.md': 'past the spec\n' });
    const r = rig(fx);
    const o = await r.merge.run(sp.merge);
    assert.deepEqual(o, { kind: 'merged', head: past }, 'head: what the target now is');
    assert.equal(target(fx, BUILD_KEY), past, 'the target is not moved');
    assert.equal(specHead(fx, sp.root), sp.head, 'nor the spec branch');
    assert.deepEqual(updateRefs(fx), [], 'no update-ref');
    assert.deepEqual(r.held, [], 'no take-in');
    assert.equal(ffs(fx).length, 0, 'no ff request');
  });
});

describe('merge: the target moved', { skip: SKIP, timeout: 120_000 }, () => {
  it('takes the target into the spec branch under the spec mutex (a fleetd merge commit) and moves nothing else', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const owners = moveTarget(fx, BUILD_KEY, { 'README.md': 'hello, moved\n' });
    const r = rig(fx);
    const o = await r.merge.run(sp.merge);
    assert.equal(o.kind, 'target-taken', JSON.stringify(o));
    const head = specHead(fx, sp.root);
    assert.equal((o as { head: string }).head, head);
    assert.deepEqual(sh(fx.clone[BUILD_KEY]!, ['log', '-1', '--format=%P', head]).split(' '), [sp.head, owners], 'a merge commit: [old spec head, target]');
    assert.equal(sh(fx.clone[BUILD_KEY]!, ['log', '-1', '--format=%cn', head]), 'fleetd', 'committed by fleetd');
    assert.equal(target(fx, BUILD_KEY), owners, 'the target is not moved');
    assert.deepEqual(updateRefs(fx).filter((a) => a[1] === 'refs/heads/main'), [], 'no update-ref of the target');
    assert.equal(ffs(fx).length, 0, 'no ff request');
    assert.deepEqual(r.held, [sp.root], "under the spec root's mutex");
    assert.ok(r.mergesInside >= 1, 'the git merge ran inside it');
    assert.equal(fs.existsSync(path.join(sp.rec.gitDir, 'MERGE_HEAD')), false, 'no merge left in progress');
    assert.equal(sh(sp.rec.worktree, ['status', '--porcelain'], { GIT_DIR: sp.rec.gitDir, GIT_WORK_TREE: sp.rec.worktree }), '', 'clean');
    const ev = mergeEvent(sp.merge, o) as { kind: string; ok: boolean; report: string; reland?: boolean };
    assert.equal(ev.kind === 'script' && ev.ok, false);
    assert.equal(ev.reland, true, 'G241: routing sends it back through land and QA');
    assert.match(ev.report, /moved since QA and was merged into the spec branch/);
  });

  it('a conflict with the moved target is target-conflict naming the file; spec branch and target unchanged', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const owners = moveTarget(fx, BUILD_KEY, { 'conf.txt': 'one\ntwo\nthree, as the owner has it\n' });
    const o = await rig(fx).merge.run(sp.merge);
    assert.deepEqual(o, { kind: 'target-conflict', files: ['conf.txt'] });
    assert.equal(specHead(fx, sp.root), sp.head, 'the spec branch is unchanged');
    assert.equal(target(fx, BUILD_KEY), owners, 'the target is unchanged');
    assert.equal(ffs(fx).length, 0);
    assert.deepEqual(mergeEvent(sp.merge, o), { kind: 'script', task: sp.merge.id, ok: false, report: 'the merge target moved since QA and conflicts with the spec branch in: conf.txt' }, 'G241: no route to the project judge yet, so a failed script for the user');
  });

  it('on a pr project too: taken in, no gh pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'OPEN');
    moveTarget(fx, PR_KEY, { 'README.md': 'moved\n' });
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'target-taken', JSON.stringify(o));
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });
});

describe('merge pr: gh pr merge, or the PR already merged on the forge', { skip: SKIP, timeout: 120_000 }, () => {
  it('10b: a git failure while recording the evidence base does not turn a PR merged on the forge into a rejection', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'MERGED');
    failNextGit(s, 'merge-base');
    assert.equal((await rig(fx).merge.run(sp.merge)).kind, 'merged');
    assert.equal(gitCallsFailed(s), true, 'the fault fired');
  });

  it('merges the open PR with --match-head-commit <spec head>, one method, no --admin, the account\'s GH_TOKEN', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'OPEN');
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'merged', JSON.stringify(o));
    const calls = ghCalls(s).filter((c) => ghSub(c) === 'pr merge');
    assert.equal(calls.length, 1);
    const a = calls[0]!.argv;
    assert.ok(a.includes(`fleet/spec/${sp.root}`) || a.includes('3'), `the spec's PR: ${JSON.stringify(a)}`);
    const i = a.indexOf('--match-head-commit');
    assert.ok(i >= 0 && a[i + 1] === sp.head || a.includes(`--match-head-commit=${sp.head}`), 'guarded by the spec head');
    assert.ok(!a.includes('--admin'), 'never --admin');
    assert.equal(calls[0]!.env.GH_TOKEN, TOKENS.owner);
    assert.ok(!allText(a).includes(TOKENS.owner));
    // The forge merges; the clone only takes the forge's target afterwards (forge-sync.test.ts pins that).
    const forgeMain = sh(fx.forge[PR_KEY]!, ['rev-parse', 'refs/heads/main']);
    assert.deepEqual(updateRefs(fx).filter((x) => x[1] === 'refs/heads/main').map((x) => x[2]), [forgeMain], 'main moved only to the forge\'s');
  });

  it('a PR the user merged on the forge is merged with no pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'MERGED');
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'merged', JSON.stringify(o));
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('a closed PR, or a refused pr merge, is failed with a report that holds no token', async () => {
    for (const how of ['closed', 'refused'] as const) {
      const fx = fixture(s, { keys: KEYS });
      const sp = await seedSpec(fx, PR_KEY);
      mergedPr(fx, sp, PR_KEY, how === 'closed' ? 'CLOSED' : 'OPEN');
      if (how === 'refused') {
        const st = JSON.parse(fs.readFileSync(path.join(s.dir, 'gh-state.json'), 'utf8')) as Record<string, unknown>;
        fs.writeFileSync(path.join(s.dir, 'gh-state.json'), JSON.stringify({ ...st, fail: { merge: { code: 1, stderr: 'Pull request is not mergeable' } } }));
      }
      const o = await rig(fx).merge.run(sp.merge);
      assert.equal(o.kind, 'failed', `${how}: ${JSON.stringify(o)}`);
      const report = (o as { report: string }).report;
      assert.ok(report.startsWith(path.join(fx.p.tasks, String(sp.merge.id), 'reports') + path.sep), report);
      assert.ok(!fs.readFileSync(report, 'utf8').includes(TOKENS.owner));
      assert.deepEqual(mergeEvent(sp.merge, o), { kind: 'script', task: sp.merge.id, ok: false, report });
    }
  });

  it('a PR merged on the forge while the target moved during QA is merged: no take-in, no pr merge (impl review 1)', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'MERGED');
    moveTarget(fx, PR_KEY, { 'README.md': 'moved during QA\n' });
    const r = rig(fx);
    const o = await r.merge.run(sp.merge);
    assert.deepEqual(o, { kind: 'merged', head: sp.head });
    assert.equal(specHead(fx, sp.root), sp.head, 'the spec branch is not moved');
    assert.equal(fx.fleetGit().filter((x) => splitGit(x.argv).args[0] === 'merge').length, 0, 'no take-in');
    assert.deepEqual(r.held, []);
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('a PR merged on the forge at another head than the spec head is failed, the report naming both (impl review 1)', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'MERGED');
    const later = workCommit(sp.rec, { 'src/a.txt': 'after the land\n' }, 'after the land');
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'failed', JSON.stringify(o));
    const text = fs.readFileSync((o as { report: string }).report, 'utf8');
    assert.ok(text.includes(sp.head) && text.includes(later), text);
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('an open PR behind the spec head (a take-in a restart lost) is stale-land, relanded, with no pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'OPEN');
    const later = workCommit(sp.rec, { 'src/a.txt': 'after the land\n' }, 'after the land');
    const o = await rig(fx).merge.run(sp.merge);
    assert.deepEqual(o, { kind: 'stale-land', landed: sp.head, head: later });
    assert.equal((mergeEvent(sp.merge, o) as { reland?: boolean }).reland, true);
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
    assert.equal(ghState(s).prs[0]!.state, 'OPEN');
  });

  it('an open PR at a head that is not behind the spec head is failed with no pr merge (impl review 1)', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    mergedPr(fx, sp, PR_KEY, 'OPEN');
    const d = fx.src[PR_KEY]!;
    fs.writeFileSync(path.join(d, 'README.md'), 'someone else\n');
    sh(d, ['commit', '-qam', 'not ours']);
    sh(d, ['push', '-q', '-f', fx.forge[PR_KEY]!, `HEAD:refs/heads/fleet/spec/${sp.root}`]);
    const o = await rig(fx).merge.run(sp.merge);
    assert.equal(o.kind, 'failed', JSON.stringify(o));
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });
});

describe('merge: a PR merged on the forge counts as the approval (pollForge)', { skip: SKIP, timeout: 120_000 }, () => {
  it('answers a waiting merge-approval with user-check accept by the pipeline\'s account, on its timer; nothing else', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY, { approval: 'needs-approval' });
    await seedSpec(fx, BUILD_KEY, { approval: 'needs-approval' });
    node(fx, sp.root, 'approve', 'check', { kind: 'user' }, 'needs-approval');
    mergedPr(fx, sp, PR_KEY, 'OPEN');
    const r = rig(fx);
    assert.deepEqual(await r.merge.pollForge(), [], 'open: nothing');
    assert.deepEqual(r.events, []);
    mergedPr(fx, sp, PR_KEY, 'MERGED');
    const before = ghCalls(s).length;
    r.merge.start();
    try {
      fx.clock.advance(INTERVAL);
      assert.ok(await until(() => r.events.length > 0, 20_000), 'the timer polled the forge');
    } finally {
      r.merge.stop();
    }
    const want: EngineEvent = { kind: 'user-check', task: sp.approval.id, decision: 'accept', by: 'owner' };
    for (const ev of r.events) assert.deepEqual(ev, want, 'only the merge-approval, accepted by the pipeline\'s account');
    const polled = ghCalls(s).slice(before);
    assert.ok(polled.length >= 1);
    assert.ok(polled.every((c) => c.argv.includes(`fleet/spec/${sp.root}`) || c.argv.includes('3') || c.argv.includes('--head')), 'only the pr project\'s PR is asked about');
    assert.equal(fx.clock.pending, 0, 'stopped: no timer left');
  });
  it("a PR merged on the forge at another head than the spec branch's is no approval (re-review nit)", async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY, { approval: 'needs-approval' });
    mergedPr(fx, sp, PR_KEY, 'MERGED');
    workCommit(sp.rec, { 'src/a.txt': 'after the land\n' }, 'after the land');
    const r = rig(fx);
    assert.deepEqual(await r.merge.pollForge(), []);
    assert.deepEqual(r.events, []);
    assert.ok(ghCalls(s).some((c) => ghSub(c) === 'pr view'), 'the forge was asked');
  });
});

