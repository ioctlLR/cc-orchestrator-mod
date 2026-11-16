// forge-sync: a `pr` project's target taken in from the forge (DESIGN §4 Merge, owner 2026-11-15 20:01 -06:00: no
// hand-synced second copy). Unit level with real git: fixture-6d.ts's clones, local bare forges, recording git and
// fake gh (whose `pr merge` now writes the merge or squash commit to the forge's base, as GitHub does).
//
// Rules pinned here:
//   - syncTarget: a build project is skipped with no git. On a pr project the forge's target is fetched with the
//     account's credential helper, fsck on, no tags, no FETCH_HEAD, into refs/fleet/forge/heads/<target>; then
//     equal → same, clone behind → update-ref <forge> <old> → moved, clone ahead → ahead, neither → diverged; a
//     failed fetch → failed. Only refs/heads/<target> and the scratch ref are written; nothing moves backward.
//   - syncAndReport: a divergence raises one engineer issue keyed per project.
//   - merge, pr: after `gh pr merge` (and after a PR merged on the forge) the clone's target is the forge's, and the
//     ff request names that head (a merge commit, or a squash that does not contain the spec head). Before an open
//     PR's checks, a target moved on the forge is taken in (target-taken), with no `gh pr merge`.
//   - worktrees: a new spec branch of a pr project starts at the forge's target.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncAndReport, syncTarget } from '../../src/runners/forge-sync.ts';
import { Merge, type MergeDeps } from '../../src/runners/merge.ts';
import { GitWorktrees } from '../../src/git/worktrees.ts';
import { WakeQueue } from '../../src/wakes/queue.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { ProjectKey, TaskId } from '../../src/domain.ts';
import {
  BUILD_KEY, PR_KEY, fixture, forgeFor, ghCalls, ghSub, givenConfig, moveTarget, refOf, seedSpec, shims, splitGit, SKIP, type Fx,
} from './fixture-6d.ts';
import { sh } from '../helpers/git-repo.ts';

const s = shims();
const KEYS = [BUILD_KEY, PR_KEY];

/** A commit pushed to the forge's main only (someone merged on GitHub), made from the forge's current main. */
function forgeMove(fx: Fx, key: ProjectKey, files: Record<string, string>, parent?: string): string {
  const d = fx.src[key]!;
  sh(d, ['fetch', '-q', fx.forge[key]!, 'main']);
  sh(d, ['checkout', '-q', '-B', 'forge-side', parent ?? 'FETCH_HEAD']);
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(d, rel), body);
  sh(d, ['add', '-A']);
  sh(d, ['commit', '-q', '-m', 'merged on GitHub']);
  sh(d, ['push', '-q', '-f', fx.forge[key]!, 'HEAD:main']);
  const h = sh(d, ['rev-parse', 'HEAD']);
  sh(d, ['checkout', '-q', 'main']);
  return h;
}
const forgeMain = (fx: Fx, key: ProjectKey): string => sh(fx.forge[key]!, ['rev-parse', 'refs/heads/main']);
const target = (fx: Fx, key: ProjectKey): string | null => refOf(fx, key, 'refs/heads/main');
const withCheckout = (fx: Fx): FleetConfig => ({
  ...fx.cfg, projects: new Map([...fx.cfg.projects].map(([k, v]) => [k, k === PR_KEY ? { ...v, checkout: fx.checkout } : v])),
});
function mergeOf(fx: Fx, cfg: FleetConfig): Merge {
  const deps: MergeDeps = {
    paths: fx.p, store: fx.store, config: () => cfg, worktrees: fx.wt,
    runner: { exclusive: async <T>(_r: TaskId, fn: () => Promise<T>): Promise<T> => fn() },
    wakes: new WakeQueue(fx.store), issues: fx.issues,
    events: { handle: async () => undefined }, clock: fx.clock, intervalMs: 60_000,
  };
  return new Merge(deps);
}
function openPr(fx: Fx, root: TaskId, state: 'OPEN' | 'MERGED'): void {
  const branch = `fleet/spec/${root}`;
  sh(fx.clone[PR_KEY]!, ['push', '-q', fx.forge[PR_KEY]!, `refs/heads/${branch}:refs/heads/${branch}`]);
  forgeFor(fx, PR_KEY, { prs: [{ number: 3, head: branch, base: 'main', state, url: 'https://github.com/acme/widget/pull/3' }] });
}

describe('syncTarget', { skip: SKIP, timeout: 120_000 }, () => {
  it('a build project is skipped with no git', async () => {
    const fx = fixture(s, { keys: KEYS });
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, BUILD_KEY), { kind: 'skipped' });
    assert.equal(fx.fleetGit().length, 0);
  });

  it('same, then moved forward to the forge with update-ref <forge> <old>, fetched with fsck, no tags, no FETCH_HEAD', async () => {
    const fx = fixture(s, { keys: KEYS });
    const old = target(fx, PR_KEY)!;
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, PR_KEY), { kind: 'same', head: old });
    const moved = forgeMove(fx, PR_KEY, { 'README.md': 'on github\n' });
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, PR_KEY), { kind: 'moved', head: moved });
    assert.equal(target(fx, PR_KEY), moved);
    const fetch = fx.fleetGit().find((r) => splitGit(r.argv).args[0] === 'fetch')!;
    const args = splitGit(fetch.argv).args;
    for (const f of ['--no-tags', '--no-write-fetch-head', '--no-recurse-submodules']) assert.ok(args.includes(f), f);
    assert.ok(args.includes('+refs/heads/main:refs/fleet/forge/heads/main'), JSON.stringify(args));
    assert.ok(givenConfig(fetch).includes('fetch.fsckObjects=true'));
    const ups = fx.fleetGit().map((r) => splitGit(r.argv).args).filter((a) => a[0] === 'update-ref');
    assert.equal(ups.length, 1);
    assert.deepEqual(ups[0]!.slice(-3), ['refs/heads/main', moved, old]);
  });

  it('ahead (the owner pushed to fleet only) moves nothing', async () => {
    const fx = fixture(s, { keys: KEYS });
    const mine = moveTarget(fx, PR_KEY, { 'README.md': 'fleet only\n' });
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, PR_KEY), { kind: 'ahead', head: mine });
    assert.equal(target(fx, PR_KEY), mine);
  });

  it('diverged moves nothing; syncAndReport raises one engineer issue per project', async () => {
    const fx = fixture(s, { keys: KEYS });
    const mine = moveTarget(fx, PR_KEY, { 'README.md': 'fleet only\n' });
    const theirs = forgeMove(fx, PR_KEY, { 'conf.txt': 'github only\n' });
    const o = await syncAndReport({ paths: fx.p, config: () => fx.cfg, issues: fx.issues }, PR_KEY, 7);
    assert.deepEqual(o, { kind: 'diverged', clone: mine, forge: theirs });
    assert.equal(target(fx, PR_KEY), mine);
    assert.equal(fx.raised.length, 1);
    assert.equal(fx.raised[0]!.standalone_key, `forge-diverged:${PR_KEY}`);
    assert.equal(fx.raised[0]!.account, 'owner');
  });

  it('a failed fetch is failed, never throws, and moves nothing', async () => {
    const fx = fixture(s, { keys: KEYS });
    const old = target(fx, PR_KEY);
    fs.rmSync(fx.forge[PR_KEY]!, { recursive: true });
    const o = await syncTarget(fx.p, fx.cfg, PR_KEY);
    assert.equal(o.kind, 'failed');
    assert.equal(target(fx, PR_KEY), old);
  });
});

describe('merge pr follows the forge', { skip: SKIP, timeout: 120_000 }, () => {
  it('after gh pr merge: the clone\'s target is the forge\'s merge commit, and the ff request names it', async () => {
    const fx = fixture(s, { keys: KEYS });
    const cfg = withCheckout(fx);
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'OPEN');
    const o = await mergeOf(fx, cfg).run(sp.merge);
    assert.equal(o.kind, 'merged', o.kind === 'failed' ? fs.readFileSync(o.report, 'utf8') : JSON.stringify(o));
    const m = forgeMain(fx, PR_KEY);
    assert.notEqual(m, sp.head, 'GitHub made a merge commit');
    assert.equal(target(fx, PR_KEY), m);
    const ff = new WakeQueue(fx.store).repo.pendingFf('owner');
    assert.equal(ff.length, 1);
    assert.equal(ff[0]!.head, m);
    assert.equal(o.kind === 'merged' ? o.ff : undefined, ff[0]!.id);
  });

  it('a PR squash-merged on the forge: the clone takes the squash (not containing the spec head) and the ff names it', async () => {
    const fx = fixture(s, { keys: KEYS });
    const cfg = withCheckout(fx);
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'MERGED');
    const squash = forgeMove(fx, PR_KEY, { 'conf.txt': 'one\ntwo\nthree, as the spec has it\n' });
    const o = await mergeOf(fx, cfg).run(sp.merge);
    assert.equal(o.kind, 'merged', o.kind === 'failed' ? fs.readFileSync(o.report, 'utf8') : JSON.stringify(o));
    assert.equal(target(fx, PR_KEY), squash);
    assert.equal(new WakeQueue(fx.store).repo.pendingFf('owner')[0]?.head, squash);
  });

  it('an open PR whose target moved on the forge is taken in (target-taken), with no gh pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'OPEN');
    forgeMove(fx, PR_KEY, { 'README.md': 'someone else merged\n' });
    const o = await mergeOf(fx, fx.cfg).run(sp.merge);
    assert.equal(o.kind, 'target-taken', JSON.stringify(o));
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('a failed sync after a merge changes no outcome and queues no ff', async () => {
    const fx = fixture(s, { keys: KEYS });
    const cfg = withCheckout(fx);
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'MERGED');
    const broken = { ...cfg, projects: new Map([...cfg.projects].map(([k, v]) => [k, k === PR_KEY ? { ...v, forge_remote: path.join(fx.root, 'nowhere.git') } : v])) };
    const o = await mergeOf(fx, broken).run(sp.merge);
    assert.equal(o.kind, 'merged', o.kind === 'failed' ? fs.readFileSync(o.report, 'utf8') : JSON.stringify(o));
    assert.equal(new WakeQueue(fx.store).repo.pendingFf('owner').length, 0);
  });
});

describe('a new pr spec starts from the forge', { skip: SKIP, timeout: 120_000 }, () => {
  it('the spec branch starts at the forge\'s target', async () => {
    const fx = fixture(s, { keys: KEYS });
    const moved = forgeMove(fx, PR_KEY, { 'README.md': 'merged on github\n' });
    fx.wt = new GitWorktrees({
      paths: fx.p, store: fx.store, config: () => fx.cfg,
      syncTarget: (key) => syncAndReport({ paths: fx.p, config: () => fx.cfg, issues: fx.issues }, key),
    });
    const sp = await seedSpec(fx, PR_KEY, { work: null });
    assert.equal(sp.head, moved);
  });
});
