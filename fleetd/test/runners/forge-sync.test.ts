// forge-sync: a `pr` project's target taken in from the forge (DESIGN §4 Merge, owner 2026-11-15 20:01 -06:00: no
// hand-synced second copy). Unit level with real git: fixture-6d.ts's clones, local bare forges, recording git and
// fake gh (whose `pr merge` now writes the merge or squash commit to the forge's base, as GitHub does).
//
// Rules pinned here:
//   - syncTarget: a build project is skipped with no git. On a pr project the forge's target is fetched with the
//     account's credential helper, fsck on, no tags, no FETCH_HEAD, into refs/fleet/forge/heads/<target>; then
//     equal → same, clone behind → update-ref <forge> <old> → moved, clone ahead → ahead, neither → diverged; a
//     failed fetch → failed. Only refs/heads/<target> and the scratch ref are written; nothing moves backward.
//   - syncAndReport: a divergence, or a forge target that went backward since the last fetch (rewound), raises one
//     engineer issue keyed per project and kind. A corrupt object from the forge is refused (fsck) and moves nothing.
//   - merge, pr, open PR: a failed sync is `retry` (mergeEvent null: the scheduler runs it again), a divergence
//     failed, and a PR base (baseRefOid) other than the fetched forge head just before `gh pr merge` is `retry`;
//     none of them runs `gh pr merge`.
//   - merge, build: the latest done land's qa-runs[] head other than the spec head is stale-land (relanded), with
//     the target unmoved; equal, the merge goes on.
//   - merge, pr: after `gh pr merge` (and after a PR merged on the forge) the clone's target is the forge's, and the
//     ff request names that head (a merge commit, or a squash that does not contain the spec head). Before an open
//     PR's checks, a target moved on the forge is taken in (target-taken), with no `gh pr merge`.
//   - worktrees: a new spec branch of a pr project starts at the forge's target.

import { describe, it } from 'node:test';
import { DiskArtifacts } from '../../src/ports/artifacts.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncAndReport, syncTarget } from '../../src/runners/forge-sync.ts';
import { Merge, mergeEvent, type MergeDeps } from '../../src/runners/merge.ts';
import { GitWorktrees } from '../../src/git/worktrees.ts';
import { WakeQueue } from '../../src/wakes/queue.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { ProjectKey, TaskId } from '../../src/domain.ts';
import {
  BUILD_KEY, PR_KEY, fixture, forgeFor, ghCalls, ghState, ghSub, givenConfig, moveTarget, refOf, seedSpec, setGh, shims, splitGit, workCommit, SKIP, type Fx,
} from './fixture-6d.ts';
import { sh } from '../helpers/git-repo.ts';
import { spawnSync } from 'node:child_process';

/** git with stdin, in a bare repo (sh has none). */
function gitIn(gitDir: string, args: string[], input: string): string {
  const r = spawnSync('/usr/bin/git', ['--git-dir', gitDir, ...args], { input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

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
    wakes: new WakeQueue(fx.store), artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues,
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
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, PR_KEY), { kind: 'same', head: old, forge: old });
    const moved = forgeMove(fx, PR_KEY, { 'README.md': 'on github\n' });
    const refs = (): Map<string, string> => new Map(sh(fx.clone[PR_KEY]!, ['for-each-ref', '--format=%(refname) %(objectname)']).split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));
    const before = refs();
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, PR_KEY), { kind: 'moved', head: moved, forge: moved });
    const after = refs();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((r) => before.get(r) !== after.get(r)).sort();
    assert.deepEqual(changed, ['refs/fleet/forge/heads/main', 'refs/heads/main'], 'only the scratch ref and the target');
    assert.equal(after.get('refs/fleet/forge/heads/main'), moved);
    assert.equal(target(fx, PR_KEY), moved);
    const fetch = fx.fleetGit().find((r) => splitGit(r.argv).args[0] === 'fetch')!;
    const args = splitGit(fetch.argv).args;
    for (const f of ['--no-tags', '--no-write-fetch-head', '--no-recurse-submodules']) assert.ok(args.includes(f), f);
    assert.ok(args.includes('+refs/heads/main:refs/fleet/forge/heads/main'), JSON.stringify(args));
    const conf = givenConfig(fetch);
    assert.ok(conf.includes('fetch.fsckObjects=true') && conf.includes('transfer.fsckObjects=true'));
    assert.ok(conf.includes('credential.helper='), 'the helper list is reset');
    const helper = conf.find((c) => c.startsWith('credential.https://github.com.helper='));
    assert.ok(helper !== undefined && helper.includes(fx.tokenFile('owner')), 'the account\'s token file, by path');
    assert.ok(!JSON.stringify(fetch.argv).includes('ghp_'), 'no token in argv');
    const ups = fx.fleetGit().map((r) => splitGit(r.argv).args).filter((a) => a[0] === 'update-ref');
    assert.equal(ups.length, 1);
    assert.deepEqual(ups[0]!.slice(-3), ['refs/heads/main', moved, old]);
  });

  it('ahead (the owner pushed to fleet only) moves nothing', async () => {
    const fx = fixture(s, { keys: KEYS });
    const mine = moveTarget(fx, PR_KEY, { 'README.md': 'fleet only\n' });
    assert.deepEqual(await syncTarget(fx.p, fx.cfg, PR_KEY), { kind: 'ahead', head: mine, forge: forgeMain(fx, PR_KEY) });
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

  it('a forge target that went backward since the last fetch is ahead with rewound, and raises one issue', async () => {
    const fx = fixture(s, { keys: KEYS });
    const first = forgeMove(fx, PR_KEY, { 'README.md': 'a bad commit\n' });
    assert.equal((await syncTarget(fx.p, fx.cfg, PR_KEY)).kind, 'moved');
    const parent = sh(fx.forge[PR_KEY]!, ['rev-parse', `${first}^`]);
    sh(fx.forge[PR_KEY]!, ['update-ref', 'refs/heads/main', parent]);   // reset on GitHub
    const o = await syncAndReport({ paths: fx.p, config: () => fx.cfg, issues: fx.issues }, PR_KEY);
    assert.deepEqual(o, { kind: 'ahead', head: first, forge: parent, rewound: true });
    assert.equal(target(fx, PR_KEY), first, 'nothing moves backward');
    assert.deepEqual(fx.raised.map((i) => i.standalone_key), [`forge-rewound:${PR_KEY}`]);
    const again = await syncTarget(fx.p, fx.cfg, PR_KEY);
    assert.deepEqual(again, { kind: 'ahead', head: first, forge: parent }, 'reported once: the scratch ref holds the rewound head now');
  });

  it('a corrupt object on the forge is refused by fsck and moves nothing', async () => {
    const fx = fixture(s, { keys: KEYS });
    const old = target(fx, PR_KEY);
    const f = fx.forge[PR_KEY]!;
    const blob = gitIn(f, ['hash-object', '-w', '--stdin'], 'x\n');
    const tree = gitIn(f, ['mktree'], `100644 blob ${blob}\t.git\n`);   // fsck: hasDotgit
    const commit = sh(f, ['commit-tree', tree, '-p', forgeMain(fx, PR_KEY), '-m', 'bad'], { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@invalid', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@invalid' });
    sh(f, ['update-ref', 'refs/heads/main', commit]);
    const o = await syncTarget(fx.p, fx.cfg, PR_KEY);
    assert.equal(o.kind, 'failed', JSON.stringify(o));
    assert.equal(target(fx, PR_KEY), old);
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
  it('an open PR with a failed sync is retry (no event), with no gh pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'OPEN');
    const broken = { ...fx.cfg, projects: new Map([...fx.cfg.projects].map(([k, v]) => [k, k === PR_KEY ? { ...v, forge_remote: path.join(fx.root, 'nowhere.git') } : v])) };
    const o = await mergeOf(fx, broken).run(sp.merge);
    assert.equal(o.kind, 'retry', JSON.stringify(o));
    assert.equal(mergeEvent(sp.merge, o), null);
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('an open PR on a diverged target is failed, with no gh pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'OPEN');
    moveTarget(fx, PR_KEY, { 'README.md': 'fleet only\n' });
    forgeMove(fx, PR_KEY, { 'src/a.txt': 'github only\n' });
    const o = await mergeOf(fx, fx.cfg).run(sp.merge);
    assert.equal(o.kind, 'failed', JSON.stringify(o));
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('a PR base other than the fetched forge head just before the merge is retry, with no gh pr merge', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    openPr(fx, sp.root, 'OPEN');
    setGh(s, { ...ghState(s), baseOid: 'f'.repeat(40) });
    const o = await mergeOf(fx, fx.cfg).run(sp.merge);
    assert.equal(o.kind, 'retry', JSON.stringify(o));
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr merge'));
  });

  it('build: a spec head past the latest land\'s QA\'d head is stale-land (the target unmoved); at it, merged', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const art = new DiskArtifacts({ store: fx.store, paths: fx.p });
    fx.store.db.prepare(`UPDATE tasks SET state = 'done', out_artifacts = '["qa-runs[]"]' WHERE id = ?`).run(sp.land.id);
    art.writeArtifact(fx.store.tasks.get(sp.land.id)!, 'qa-runs[]', [{ input: { kind: 'build', head: sp.head } }]);
    const old = target(fx, BUILD_KEY);
    const later = workCommit(sp.rec, { 'src/a.txt': 'a take-in a restart lost\n' }, 'take-in');
    const o = await mergeOf(fx, fx.cfg).run(sp.merge);
    assert.deepEqual(o, { kind: 'stale-land', landed: sp.head, head: later });
    assert.equal(target(fx, BUILD_KEY), old, 'the target is unmoved');
    assert.equal((mergeEvent(sp.merge, o) as { reland?: boolean }).reland, true);
    art.writeArtifact(fx.store.tasks.get(sp.land.id)!, 'qa-runs[]', [{ input: { kind: 'build', head: later } }]);
    assert.equal((await mergeOf(fx, fx.cfg).run(sp.merge)).kind, 'merged');
    assert.equal(target(fx, BUILD_KEY), later);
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
