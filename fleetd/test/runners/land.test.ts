// 6d: land (STEP-2-PLAN §3 6d; DESIGN §0 land, §2b "GitHub" and "Git through fleetd", §4 Land and QA,
// Templates (`build-ref`, `qa-runs[]`), §6 Script runs, §12 merge.json and accounts/<name>.github, §12b CI
// after a `pr` land; BUILD-STATUS G83, G130, G170–G172 and the L1 ruling on full refspecs). Unit level with
// real git: fleetd-shaped clones, 2b's GitWorktrees, a local bare "forge" per GitHub project, and
// fixture-6d.ts's shims first on PATH (a recording `git`, a fake `gh` over a JSON state). The build itself
// goes through a recording stand-in for 6a's ScriptRunner (6a's own tests and runners.int.test.ts cover the
// sandbox).
//
// Seam (src/runners/land.ts):
//   export type ScriptEvent = Extract<EngineEvent, { kind: 'script' }>;
//   export interface LandDeps {
//     paths: Paths; store: Store; config: () => FleetConfig;
//     worktrees: Pick<Worktrees, 'ensureSpec' | 'envFor'>;
//     runner: Pick<ScriptRunner, 'run'>;                 // 6a
//     artifacts: Pick<Ports, 'writeArtifact'>;           // FleetPorts' (DiskArtifacts, G47)
//     issues: Pick<Ports, 'raiseIssue'>;
//   }
//   export function githubTokenFile(p: Paths, account: AccountName): string;  // <configDir>/accounts/<account>.github
//   export class Land {
//     constructor(d: LandDeps);
//     run(task: TaskRow): Promise<ScriptEvent>;   // the spec's running `land` node (script:land); the event for
//   }                                              // the engine, which the caller (8b) delivers; run delivers nothing
//
// Rules pinned here:
//   - The pipeline is the task's root; project, account and merge.json are the root's pipeline's, read from
//     config() at the call. [§4 Land: "fleetd lands it by project (merge.json land: pr | build)"]
//   - build: exactly one runner.run with task = the land task, root = the spec root, line 'script' (no
//     network) and no allow, cwd = the spec worktree (ensureSpec's record), the command running merge.json's
//     `build` through a shell. ok → the artifact `build-ref` on the land task, holding { head: the spec branch
//     head the build ran on, report: the run's report }, and `qa-runs[]` as one item whose input is
//     { kind: 'build', head } (G83); the event is { kind: 'script', task, ok: true }. A red run (a non-zero
//     exit or a tracked change, 6a) → ok false with the run's report and no qa-runs[] written. No git push and
//     no gh. [§4 Land "build runs the project's build command in the spec worktree, inside the sandbox with no
//     network like the test runs, its output in the artifact dir as build-ref"; G83]
//   - pr, the push: from the clone (GIT_DIR the clone), through fleetd's git (its gitconfig), to the
//     project's forge_remote, with the spec head it read as the source and the full destination ref,
//     <spec head>:refs/heads/fleet/spec/<root> (impl review 1: the head QA gets is the head pushed), never forced (no --force*, no '+'): a forge branch the spec head does not contain refuses the land.
//     [§2b "Nobody can force-push", "GitHub"; the L1 full-refspec ruling]
//   - pr, the token: the push is given a credential helper (credential.* config, as -c or GIT_CONFIG_*) that
//     answers `git credential fill` with the account's accounts/<name>.github, trimmed, read at each use (a
//     rotated file answers the new token). The token itself is in no git argv, no git env and no gh argv; gh
//     gets it as GH_TOKEN only. It is the project's account's token (each token is scoped to its account's
//     repos, §2b), whichever account's pipeline lands; never another's. Nothing fleetd
//     writes (reports, issue texts, the event) holds it. [§2b "git gets it from a credential helper fleetd
//     sets per command, gh from GH_TOKEN"; G130]
//   - pr, the PR: gh with --repo <org>/<repo> of the key; with no PR for the head branch, `pr create` with
//     --head fleet/spec/<root> and --base <target>, after the push; with one open, it is updated (`pr edit`),
//     never a second one; never `pr merge`. A fork's open PR whose head branch has the same name
//     (isCrossRepository) is never taken for it (impl review 1). qa-runs[] is one item whose input is { kind: 'pr', number, url,
//     branch: 'fleet/spec/<root>', head }. [§4 Land "pushes the spec branch and opens or updates the PR"]
//   - pr, failures: no token file → ok false, nothing pushed, no gh run, and an issue for the owner (the
//     engineer account) naming accounts/<account>.github; a project with no forge_remote → ok false and an
//     owner issue, nothing run; a refused push → ok false with a report file under <tasks>/<task>/reports/,
//     and no `pr create`. [STEP-2-PLAN 6d "no token file → the land fails with an owner issue"; §3 Accounts]
//
// Left open: PR titles and bodies; how an existing PR is found (view or list); the report's text and name;
// build-ref's and the qa-run's other fields; issue kinds and titles; gh's env beyond GH_TOKEN and the
// canaries; where `--repo` comes from when forge_remote names another repo (G132); a pr land's CI secrets
// (§12b, per repo); a real https forge, where the helper is actually asked (step 7).
//
// Until src/runners/land.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Land, githubTokenFile, type LandDeps, type ScriptEvent } from '../../src/runners/land.ts';
import type { RunResult, RunSpec } from '../../src/runners/run.ts';
import { DiskArtifacts, artifactFile } from '../../src/ports/artifacts.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { ProjectKey } from '../../src/domain.ts';
import {
  BUILD_CMD, BUILD_KEY, PR_KEY, SAM_KEY, SKIP, TOKENS, allText, credentialFill, filesText, fixture, forgeFor, ghCalls,
  ghState, ghSub, gitCalls, givenConfig, seedSpec, shims, specHead, splitGit, workCommit, type Fx, type Rec,
} from './fixture-6d.ts';
import { sh } from '../helpers/git-repo.ts';

const s = shims();
const KEYS = [BUILD_KEY, PR_KEY, SAM_KEY];
const CANARY = 'sk-6d-land-canary';
process.env.ANTHROPIC_API_KEY = CANARY;

interface Rig { land: Land; runs: RunSpec[]; reports: string[]; result: Partial<RunResult>; onRun?: (s: RunSpec) => void }
function rig(fx: Fx, o: { config?: () => FleetConfig; bootstrap?: LandDeps['bootstrap'] } = {}): Rig {
  const runs: RunSpec[] = [];
  const reports: string[] = [];
  const r: Rig = { land: undefined as unknown as Land, runs, reports, result: {} };
  const runner = {
    run: async (spec: RunSpec): Promise<RunResult> => {
      runs.push(spec);
      r.onRun?.(spec);
      const dir = path.join(fx.p.tasks, String(spec.task.id), 'reports');
      fs.mkdirSync(dir, { recursive: true });
      const report = path.join(dir, `${spec.name}-${runs.length}.log`);
      fs.writeFileSync(report, 'built\n');
      reports.push(report);
      return { ok: true, code: 0, report, trackedChanges: [], ...r.result };
    },
  };
  const deps: LandDeps = {
    paths: fx.p, store: fx.store, config: o.config ?? (() => fx.cfg), worktrees: fx.wt, runner,
    artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues,
    ...(o.bootstrap !== undefined ? { bootstrap: o.bootstrap } : {}),
  };
  r.land = new Land(deps);
  return r;
}

const read = (fx: Fx, task: number, name: string): unknown => new DiskArtifacts({ store: fx.store, paths: fx.p }).readArtifact(fx.store.tasks.get(task)!, name);
const pushes = (fx: Fx): Rec[] => fx.fleetGit().filter((r) => splitGit(r.argv).args[0] === 'push');
const forgeRef = (fx: Fx, key: ProjectKey, ref: string): string => sh(fx.forge[key]!, ['for-each-ref', '--format=%(objectname)', ref]);
const ownerIssues = (fx: Fx) => fx.raised.filter((i) => i.account === 'owner');

describe('land build: the build in the spec worktree, build-ref, one qa-run (G83)', { skip: SKIP, timeout: 120_000 }, () => {
  it('runs merge.json build offline in the spec worktree through 6a and writes build-ref and qa-runs[]', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx);
    const ev: ScriptEvent = await r.land.run(sp.land);
    assert.equal(r.runs.length, 1, 'one run');
    const run = r.runs[0]!;
    assert.equal(run.task.id, sp.land.id);
    assert.equal(run.root, sp.root, "the spec root's worktree and mutex");
    assert.equal(run.line, 'script', 'no network');
    assert.equal(run.allow, undefined);
    assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(sp.rec.worktree));
    assert.ok(run.command.join(' ').includes(BUILD_CMD), `the command runs ${BUILD_CMD}: ${JSON.stringify(run.command)}`);
    assert.deepEqual({ kind: ev.kind, task: ev.task, ok: ev.ok }, { kind: 'script', task: sp.land.id, ok: true });
    assert.ok(fs.existsSync(artifactFile(fx.p, sp.land.id, 'build-ref')), 'build-ref is in the land task\'s artifact dir');
    const ref = read(fx, sp.land.id, 'build-ref') as { head: string; report: string };
    assert.equal(ref.head, sp.head, 'the spec head the build ran on');
    assert.equal(ref.report, r.reports[0], "the run's report");
    const runs = read(fx, sp.land.id, 'qa-runs[]') as { input: { kind: string; head: string } }[];
    assert.equal(runs.length, 1, 'one qa-run');
    assert.equal(runs[0]!.input.kind, 'build');
    assert.equal(runs[0]!.input.head, sp.head);
    assert.equal(ghCalls(s).length, 0, 'no gh');
    assert.equal(pushes(fx).length, 0, 'no push');
  });

  it('a red build (or one that changed a tracked file) is ok:false with its report and writes no qa-runs[]', async () => {
    for (const result of [{ ok: false, code: 2, reason: 'exit 2' }, { ok: false, code: 0, trackedChanges: ['conf.txt'], reason: 'changed conf.txt' }]) {
      const fx = fixture(s, { keys: KEYS });
      const sp = await seedSpec(fx, BUILD_KEY);
      const r = rig(fx);
      r.result = result;
      const ev = await r.land.run(sp.land);
      assert.equal(ev.ok, false, JSON.stringify(result));
      assert.equal(ev.report, r.reports[0], "the run's report");
      assert.equal(read(fx, sp.land.id, 'qa-runs[]'), undefined, 'nothing for QA');
    }
  });
});

describe('land pr: push with a credential helper, open or update the PR', { skip: SKIP, timeout: 120_000 }, () => {
  it('pushes the spec branch to the forge with the full refspec, unforced, from the clone, then creates the PR', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    const ev = await rig(fx).land.run(sp.land);
    assert.equal(ev.ok, true, JSON.stringify(ev));
    const branch = `fleet/spec/${sp.root}`;
    assert.equal(forgeRef(fx, PR_KEY, `refs/heads/${branch}`), sp.head, 'the forge has the spec head');
    const ps = pushes(fx);
    assert.equal(ps.length, 1, 'one push');
    const push = ps[0]!;
    const args = splitGit(push.argv).args;
    assert.equal(fs.realpathSync(push.env.GIT_DIR!), fs.realpathSync(fx.clone[PR_KEY]!), 'from the clone');
    assert.ok(args.includes(fx.forge[PR_KEY]!), `to forge_remote: ${JSON.stringify(args)}`);
    assert.ok(args.includes(`${sp.head}:refs/heads/${branch}`), `the head read, to the full ref: ${JSON.stringify(args)}`);
    assert.ok(!args.some((a) => a.startsWith('--force') || a === '-f' || a.startsWith('+')), 'never forced');
    const st = ghState(s);
    assert.equal(st.prs.length, 1, 'one PR');
    assert.deepEqual({ head: st.prs[0]!.head, base: st.prs[0]!.base, state: st.prs[0]!.state }, { head: branch, base: 'main', state: 'OPEN' });
    const subs = ghCalls(s).map(ghSub);
    assert.ok(subs.includes('pr create'), JSON.stringify(subs));
    assert.ok(!subs.includes('pr merge'), 'land never merges');
    for (const c of ghCalls(s)) assert.ok(c.argv.includes('--repo') || c.argv.includes('-R') || c.argv.some((a) => a.startsWith('--repo=')), 'gh is told the repo');
    const runs = read(fx, sp.land.id, 'qa-runs[]') as { input: { kind: string; number: number; url: string; branch: string; head: string } }[];
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0]!.input, { ...runs[0]!.input, kind: 'pr', number: 1, url: st.prs[0]!.url, branch, head: sp.head });
  });

  it('the credential helper answers the account\'s token file, read at each use; the token is in no argv or git env', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    await rig(fx).land.run(sp.land);
    const cred = givenConfig(pushes(fx)[0]!).filter((kv) => kv.startsWith('credential.'));
    assert.ok(cred.some((kv) => /^credential\.([^=]*\.)?helper=./.test(kv)), `the push is given a helper: ${JSON.stringify(cred)}`);
    assert.match(credentialFill(fx, cred), new RegExp(`^password=${TOKENS.owner}$`, 'm'), 'it answers the token file');
    fs.writeFileSync(fx.tokenFile('owner'), 'ghp_rotatedTOKEN\n');
    assert.match(credentialFill(fx, cred), /^password=ghp_rotatedTOKEN$/m, 'read at each use, not baked in');
    assert.equal(githubTokenFile(fx.p, 'owner'), fx.tokenFile('owner'));
    for (const r of gitCalls(s)) {
      assert.ok(!allText(r.argv).includes(TOKENS.owner), `no git argv holds the token: ${JSON.stringify(r.argv)}`);
      assert.ok(!allText(r.env).includes(TOKENS.owner), 'no git env holds the token');
    }
    for (const c of ghCalls(s)) {
      assert.ok(!allText(c.argv).includes(TOKENS.owner), 'no gh argv holds the token');
      assert.equal(c.env.GH_TOKEN, TOKENS.owner, 'gh gets GH_TOKEN');
      assert.equal(c.env.ANTHROPIC_API_KEY, undefined, "fleetd's own env does not reach gh");
    }
  });

  it("uses the project's account's token: the owner's pipeline on the second person's project gets hers", async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, SAM_KEY);
    const sp = await seedSpec(fx, SAM_KEY, { account: 'owner' });
    const ev = await rig(fx).land.run(sp.land);
    assert.equal(ev.ok, true, JSON.stringify(ev));
    const cred = givenConfig(pushes(fx)[0]!).filter((kv) => kv.startsWith('credential.'));
    assert.match(credentialFill(fx, cred, 'sam/notes'), new RegExp(`^password=${TOKENS.second}$`, 'm'));
    for (const c of ghCalls(s)) assert.equal(c.env.GH_TOKEN, TOKENS.second);
    for (const r of gitCalls(s)) assert.ok(!allText(r).includes(TOKENS.second) && !allText(r).includes(TOKENS.owner));
  });

  it('a second land updates the open PR and fast-forwards the forge branch; no second PR', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    await rig(fx).land.run(sp.land);
    const next = workCommit(sp.rec, { 'src/a.txt': 'a, after QA\n' }, 'more');
    const ev = await rig(fx).land.run(sp.land);
    assert.equal(ev.ok, true, JSON.stringify(ev));
    assert.equal(forgeRef(fx, PR_KEY, `refs/heads/fleet/spec/${sp.root}`), next);
    const st = ghState(s);
    assert.equal(st.prs.length, 1, 'updated, not opened again');
    assert.equal(ghCalls(s).filter((c) => ghSub(c) === 'pr create').length, 1);
    assert.ok(ghCalls(s).some((c) => ghSub(c) === 'pr edit'), 'the open PR is updated');
  });

  it("a fork's open PR with the same head name is never taken: fleetd opens its own (impl review 1)", async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, PR_KEY);
    const branch = `fleet/spec/${sp.root}`;
    forgeFor(fx, PR_KEY, { prs: [{ number: 1, head: branch, base: 'main', state: 'OPEN', url: 'https://github.com/acme/widget/pull/1', cross: true }] });
    const ev = await rig(fx).land.run(sp.land);
    assert.equal(ev.ok, true, JSON.stringify(ev));
    const st = ghState(s);
    assert.equal(st.prs.length, 2, 'a PR of its own');
    assert.equal(st.prs[1]!.cross, undefined);
    assert.equal(st.prs[0]!.edits, undefined, 'the fork PR is not edited');
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr edit'));
    const runs = read(fx, sp.land.id, 'qa-runs[]') as { input: { number: number } }[];
    assert.equal(runs[0]!.input.number, 2, "QA reads fleetd's PR, not the fork's");
  });
});

describe('land pr: failures', { skip: SKIP, timeout: 120_000 }, () => {
  it('no token file: ok:false, nothing pushed, no gh, an owner issue naming accounts/<account>.github', async () => {
    const fx = fixture(s, { keys: KEYS, tokens: ['owner'] });
    forgeFor(fx, SAM_KEY);
    const sp = await seedSpec(fx, SAM_KEY);
    const ev = await rig(fx).land.run(sp.land);
    assert.equal(ev.ok, false);
    assert.equal(forgeRef(fx, SAM_KEY, `refs/heads/fleet/spec/${sp.root}`), '', 'nothing pushed');
    assert.equal(pushes(fx).length, 0);
    assert.equal(ghCalls(s).length, 0, 'no gh');
    assert.equal(fx.raised.length, 1, `one issue: ${JSON.stringify(fx.raised)}`);
    const mine = ownerIssues(fx);
    assert.equal(mine.length, 1, 'for the owner (the engineer), not the second person');
    assert.ok(`${mine[0]!.title}\n${mine[0]!.text}`.includes('second.github'), 'it names the missing file');
  });

  it('a pr project with no forge_remote: ok:false and an owner issue, nothing run', async () => {
    const fx = fixture(s, { keys: KEYS });
    const projects = new Map(fx.cfg.projects);
    const p = projects.get(BUILD_KEY)!;
    projects.set(BUILD_KEY, { ...p, merge: { ...p.merge!, land: 'pr' } });
    const cfg: FleetConfig = { ...fx.cfg, projects };
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx, { config: () => cfg });
    const ev = await r.land.run(sp.land);
    assert.equal(ev.ok, false);
    assert.equal(r.runs.length + pushes(fx).length + ghCalls(s).length, 0, 'nothing run');
    assert.equal(ownerIssues(fx).length, 1);
  });

  it('a forge branch the spec head does not contain refuses the push (never forced); no PR; nothing holds the token', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    const branch = `fleet/spec/${sp.root}`;
    const other = workCommit({ ...sp.rec }, { 'conf.txt': 'someone else\n' }, 'diverge');
    sh(fx.clone[PR_KEY]!, ['push', '-q', fx.forge[PR_KEY]!, `${other}:refs/heads/${branch}`]);
    sh(sp.rec.worktree, ['reset', '-q', '--hard', sp.head], { GIT_DIR: sp.rec.gitDir, GIT_WORK_TREE: sp.rec.worktree });
    assert.equal(specHead(fx, sp.root), sp.head);
    const forgeBefore = forgeRef(fx, PR_KEY, `refs/heads/${branch}`);
    assert.equal(forgeBefore, other);
    const ev = await rig(fx).land.run(sp.land);
    assert.equal(ev.ok, false, 'refused');
    assert.equal(forgeRef(fx, PR_KEY, `refs/heads/${branch}`), other, "the forge's branch is not overwritten");
    assert.equal(ghState(s).prs.length, 0, 'no PR');
    assert.ok(!ghCalls(s).some((c) => ghSub(c) === 'pr create'));
    assert.equal(typeof ev.report, 'string');
    assert.ok(ev.report!.startsWith(path.join(fx.p.tasks, String(sp.land.id), 'reports') + path.sep), ev.report);
    assert.ok(fs.existsSync(ev.report!));
    const written = filesText(path.join(fx.p.tasks, String(sp.land.id))) + allText(ev) + allText(fx.raised);
    assert.ok(!written.includes(TOKENS.owner), 'no report, issue or event holds the token');
  });
});

/** fx.cfg with one project's merge.json changed (D-P10). */
function withMerge(fx: Fx, key: ProjectKey, extra: Record<string, unknown>): () => FleetConfig {
  const projects = new Map(fx.cfg.projects);
  const p = projects.get(key)!;
  projects.set(key, { ...p, merge: { ...p.merge!, ...extra } });
  const cfg = { ...fx.cfg, projects };
  return () => cfg;
}

describe('land, D-P10: a pr project builds before the push (R4) and keeps its outputs', { skip: SKIP, timeout: 120_000 }, () => {
  it('a pr project with a build runs it in the spec worktree before the push; red stops the push', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    const r = rig(fx, { config: withMerge(fx, PR_KEY, { build: BUILD_CMD }) });
    r.onRun = () => assert.equal(pushes(fx).length, 0, 'the build runs before any push');
    r.result = { ok: false, code: 1, reason: 'exit 1' };
    const red = await r.land.run(sp.land);
    assert.equal(red.ok, false);
    assert.equal(red.report, r.reports[0]);
    assert.equal(pushes(fx).length, 0, 'a red build pushes nothing');
    assert.equal(ghCalls(s).length, 0, 'and opens no PR');
    r.result = {};
    const green = await r.land.run(sp.land);
    assert.equal(green.ok, true, JSON.stringify(green));
    assert.equal(r.runs.length, 2);
    assert.equal(r.runs[1]!.line, 'script');
    assert.ok(r.runs[1]!.command.join(' ').includes(BUILD_CMD));
    assert.equal(pushes(fx).length, 1, 'pushed after the green build');
  });

  it('a pr project without a build runs nothing before the push', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    const r = rig(fx);
    assert.equal((await r.land.run(sp.land)).ok, true);
    assert.equal(r.runs.length, 0);
  });

  it('outputs: matches become output artifacts; a symlink out of the worktree and a dir are skipped', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const outside = path.join(fx.p.tasks, 'secret.txt');
    fs.mkdirSync(fx.p.tasks, { recursive: true });
    fs.writeFileSync(outside, 'secret');
    const r = rig(fx, { config: withMerge(fx, BUILD_KEY, { outputs: ['out/*.apk', 'out/leak*', 'nothing/*.apk'] }) });
    r.onRun = (spec) => {
      fs.mkdirSync(path.join(spec.cwd, 'out', 'dir.apk'), { recursive: true });
      fs.writeFileSync(path.join(spec.cwd, 'out', 'app-debug.apk'), 'APK');
      fs.symlinkSync(outside, path.join(spec.cwd, 'out', 'leak.txt'));
    };
    assert.equal((await r.land.run(sp.land)).ok, true);
    const row = fx.store.artifacts.get(sp.land.id, 'app-debug.apk');
    assert.ok(row !== undefined, 'the APK is an artifact');
    assert.equal(row.kind, 'output');
    assert.equal(row.bytes, 3);
    assert.equal(fs.readFileSync(row.path, 'utf8'), 'APK');
    assert.ok(row.path.startsWith(path.join(fx.p.tasks, String(sp.land.id)) + path.sep), 'inside the task dir');
    assert.equal(fx.store.artifacts.get(sp.land.id, 'leak.txt'), undefined, 'no symlink out');
    assert.equal(fx.store.artifacts.get(sp.land.id, 'dir.apk'), undefined, 'no dir');
  });

  it('a red build keeps no outputs', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx, { config: withMerge(fx, BUILD_KEY, { outputs: ['out/*'] }) });
    r.onRun = (spec) => { fs.mkdirSync(path.join(spec.cwd, 'out'), { recursive: true }); fs.writeFileSync(path.join(spec.cwd, 'out', 'a.apk'), 'x'); };
    r.result = { ok: false, code: 1, reason: 'exit 1' };
    assert.equal((await r.land.run(sp.land)).ok, false);
    assert.equal(fx.store.artifacts.get(sp.land.id, 'a.apk'), undefined);
  });
});

/** buildOnly's result, asserted to be a script event (the outage case is asserted on its own). */
async function build(r: Rig, t: Parameters<Land['buildOnly']>[0]): Promise<ScriptEvent> {
  const ev = await r.land.buildOnly(t);
  assert.equal(ev.kind, 'script', JSON.stringify(ev));
  return ev as ScriptEvent;
}

describe('script:build (the build template; owner, 2026-11-08): build only, whatever the land mode', { skip: SKIP, timeout: 120_000 }, () => {
  it('a pr project: the build runs on the root worktree, outputs and build-ref kept; no push, no gh, no qa-runs[]', async () => {
    const fx = fixture(s, { keys: KEYS });
    forgeFor(fx, PR_KEY);
    const sp = await seedSpec(fx, PR_KEY);
    const r = rig(fx, { config: withMerge(fx, PR_KEY, { build: BUILD_CMD, outputs: ['out/*.apk'] }) });
    r.onRun = (spec) => { fs.mkdirSync(path.join(spec.cwd, 'out'), { recursive: true }); fs.writeFileSync(path.join(spec.cwd, 'out', 'app-debug.apk'), 'APK'); };
    const ev = await build(r, sp.land);
    assert.deepEqual({ ok: ev.ok, report: ev.report }, { ok: true, report: r.reports[0] });
    assert.equal(r.runs.length, 1);
    assert.equal(r.runs[0]!.line, 'script', 'no network');
    assert.equal(fs.realpathSync(r.runs[0]!.cwd), fs.realpathSync(sp.rec.worktree));
    assert.equal(fx.store.artifacts.get(sp.land.id, 'app-debug.apk')?.kind, 'output');
    assert.equal((read(fx, sp.land.id, 'build-ref') as { head: string }).head, sp.head);
    assert.equal(read(fx, sp.land.id, 'qa-runs[]'), undefined);
    assert.equal(pushes(fx).length, 0);
    assert.equal(ghCalls(s).length, 0);
  });

  it('red: ok false with the report, no outputs; no build command: refused with an owner issue, nothing run', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx, { config: withMerge(fx, BUILD_KEY, { outputs: ['out/*'] }) });
    r.onRun = (spec) => { fs.mkdirSync(path.join(spec.cwd, 'out'), { recursive: true }); fs.writeFileSync(path.join(spec.cwd, 'out', 'a.apk'), 'x'); };
    r.result = { ok: false, code: 1, reason: 'exit 1' };
    const red = await build(r, sp.land);
    assert.deepEqual({ ok: red.ok, report: red.report }, { ok: false, report: r.reports[0] });
    assert.equal(fx.store.artifacts.get(sp.land.id, 'a.apk'), undefined);

    const fx2 = fixture(s, { keys: KEYS });
    forgeFor(fx2, PR_KEY);
    const sp2 = await seedSpec(fx2, PR_KEY);
    const r2 = rig(fx2);
    assert.equal((await build(r2, sp2.land)).ok, false);
    assert.equal(r2.runs.length, 0);
    assert.ok(ownerIssues(fx2).some((i) => /no build command/.test(i.text)), JSON.stringify(fx2.raised));
  });
});

describe('script:deploy (D-P15): the offline build, then the deploy on the net line with only its hosts', { skip: SKIP, timeout: 120_000 }, () => {
  const CF = 'cf-DEPLOY-canary-token';
  const DEPLOY = { command: 'npx wrangler pages deploy dist', hosts: ['api.cloudflare.com'], env: { WRANGLER_SEND_METRICS: 'false' } };
  const cfToken = (fx: Fx): void => {
    const f = path.join(fx.p.configDir, 'accounts', 'owner.cloudflare');
    fs.writeFileSync(f, `${CF}\n`, { mode: 0o600 });
    fs.chmodSync(f, 0o600);
  };

  it('build offline, then the deploy command on the net line with the hosts, the env and the token; build-ref kept', async () => {
    const fx = fixture(s, { keys: KEYS });
    cfToken(fx);
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx, { config: withMerge(fx, BUILD_KEY, { deploy: DEPLOY }) });
    const ev = await r.land.deployOnly(sp.land);
    assert.deepEqual(ev, { kind: 'script', task: sp.land.id, ok: true, report: r.reports[1] });
    assert.deepEqual(r.runs.map((x) => [x.name, x.line]), [['build', 'script'], ['deploy', 'net']]);
    const d = r.runs[1]!;
    assert.deepEqual(d.allow, ['api.cloudflare.com']);
    assert.equal(fs.realpathSync(d.cwd), fs.realpathSync(sp.rec.worktree));
    assert.ok(d.command.join(' ').includes(DEPLOY.command));
    assert.deepEqual(d.env, { WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: CF });
    assert.equal(r.runs[0]!.env?.CLOUDFLARE_API_TOKEN, undefined, 'the build never sees the token');
    assert.equal((read(fx, sp.land.id, 'build-ref') as { head: string }).head, sp.head);
    assert.ok(!JSON.stringify(fx.raised).includes(CF));
  });

  it('a red build stops before the deploy; no deploy config or no token: refused with an owner issue, nothing run', async () => {
    const fx = fixture(s, { keys: KEYS });
    cfToken(fx);
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx, { config: withMerge(fx, BUILD_KEY, { deploy: DEPLOY }) });
    r.result = { ok: false, code: 1, reason: 'exit 1' };
    assert.equal((await r.land.deployOnly(sp.land) as ScriptEvent).ok, false);
    assert.deepEqual(r.runs.map((x) => x.name), ['build']);

    const none = rig(fx);
    assert.equal((await none.land.deployOnly(sp.land) as ScriptEvent).ok, false);
    assert.equal(none.runs.length, 0);
    assert.ok(ownerIssues(fx).some((i) => /no deploy/.test(i.text)), JSON.stringify(fx.raised));

    const fx2 = fixture(s, { keys: KEYS });
    const sp2 = await seedSpec(fx2, BUILD_KEY);
    const r2 = rig(fx2, { config: withMerge(fx2, BUILD_KEY, { deploy: DEPLOY }) });
    assert.equal((await r2.land.deployOnly(sp2.land) as ScriptEvent).ok, false);
    assert.equal(r2.runs.length, 0);
    assert.ok(ownerIssues(fx2).some((i) => /owner\.cloudflare.*missing/.test(i.text)), JSON.stringify(fx2.raised));
  });
});

describe('script:build bootstraps the root first (a script node gets no launch bootstrap)', { skip: SKIP, timeout: 120_000 }, () => {
  const fake = (results: { ok: boolean; pending?: true; ask?: number; reason?: string }[]) => {
    const calls: number[] = [];
    let last: { ok: boolean; reports: string[] } | undefined;
    return { calls, b: {
      status: () => last as never,
      bootstrap: async (o: { root: number }) => { calls.push(o.root); last = { reports: [], ...results.shift()! }; return last as never; },
    } };
  };

  it('pending: the task goes back as an outage (no attempt used), nothing run; then ok runs, and a later build does not bootstrap again', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const f = fake([{ ok: false, pending: true, ask: 7 }, { ok: true }]);
    const r = rig(fx, { bootstrap: f.b });
    assert.deepEqual(await r.land.buildOnly(sp.land),
      { kind: 'outage', task: sp.land.id, reason: 'waiting for a person to answer bootstrap ask 7 (in the inbox)' });
    assert.equal(r.runs.length, 0);
    assert.equal((await build(r, sp.land)).ok, true);
    assert.equal(r.runs.length, 1);
    await r.land.buildOnly(sp.land);
    assert.deepEqual(f.calls, [sp.root, sp.root], 'bootstrapped once ok, never again');
  });

  it('a failed bootstrap: refused with its reason, nothing run', async () => {
    const fx = fixture(s, { keys: KEYS });
    const sp = await seedSpec(fx, BUILD_KEY);
    const r = rig(fx, { bootstrap: fake([{ ok: false, reason: 'npm ci exited 1' }]).b });
    assert.equal((await build(r, sp.land)).ok, false);
    assert.equal(r.runs.length, 0);
    assert.ok(ownerIssues(fx).some((i) => /npm ci exited 1/.test(i.text)), JSON.stringify(fx.raised));
  });
});
