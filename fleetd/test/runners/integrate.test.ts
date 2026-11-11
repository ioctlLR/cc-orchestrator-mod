// 6c: integrate, `script:integrate` (STEP-2-PLAN §3 6c; DESIGN §0 integrate, card complete; §4 Integrate,
// Routing ("A conflict or a red unit-test run at integrate goes back to the losing card"), Commits and
// snapshots, Bootstrap "Resync" ("Integrate does the same after a merge that touched an input") and "Script
// runs change no tracked file", §4a (citations, groups, the exchange dir's one-off files); BUILD-STATUS G44,
// G76 and G98 (nothing from the repo's config runs), G162–G164 and G190–G194 (2c: the head's ignore rules,
// nested repos and gitlinks, the reset that never runs `reset --hard`, TOOL_DIRS), G171 (integrate's task
// is the card's, its worktree the spec's; exclusive), G173, G221 (bootstrap.json via status()), G274 / 7a's
// dirs.test.ts D6 (only the sender's artifact-dir files are copied into an exchange dir)). Unit level with
// real git: a fleetd-shaped clone, 2b's GitWorktrees, a spec worktree and card worktrees, fixture-6c.ts's
// /bin/sh recording git on PATH, the real 6a ScriptRunner over fixture-6c.ts's fake bwrap (the sandbox is 6a's),
// a fake Bootstrapper.
//
// Seam (src/runners/integrate.ts):
//   export type IntegrateOutcome =
//     | { kind: 'integrated'; head: string }                       // the spec branch's head holding the card
//     | { kind: 'conflict'; files: string[]; groups: CitationGroup[] }   // files sorted, repo-relative
//     | { kind: 'red'; report: string }                            // clean merge, unit tests red
//     | { kind: 'failed'; reason: string; report?: string };       // not the card's doing
//   export interface IntegrateDeps {
//     paths: Paths; store: Store; config: () => FleetConfig;
//     worktrees: Pick<Worktrees, 'ensureSpec' | 'ensureCard' | 'envFor'>;
//     runner: Pick<ScriptRunner, 'run' | 'exclusive'>;            // 6a
//     bootstrap: Pick<Bootstrapper, 'status' | 'inputs' | 'resync'>;   // 6b
//     artifacts: Pick<Ports, 'readArtifact' | 'writeArtifact'>;
//     issues: Pick<Ports, 'raiseIssue'>;
//   }
//   export class Integrate { constructor(d: IntegrateDeps); run(task: TaskRow): Promise<IntegrateOutcome>; }
//   export function integrateEvent(task: TaskRow, o: IntegrateOutcome): ScriptEvent | null;
// The task is the card's running integrate node; the spec is tasks.get(pipelines.get(card).parent_task).root.
//
// Rules pinned here:
//   I1 One integrate at a time per spec: recovery, merge, resync, unit tests and every commit happen inside
//      runner.exclusive(spec root); two integrates into one spec never overlap. [§4 Integrate; 6a G171]
//   I2 Recovery first, in the spec worktree: MERGE_HEAD → `merge --abort`; a dirty tree → back to the spec
//      head by 2c's reset (G164): tracked files restored, untracked ones and nested repos removed, ignored
//      files (`dist/`) and TOOL_DIRS (`.venv/`, `node_modules/`) kept, and no fleetd git runs `reset --hard`; the branch is
//      not moved. [§4 Integrate "Every run starts with recovery"; G164, G194]
//   I3 Then `merge --no-commit` of the card branch (fleetd's git, so G98's check runs), resync when an input
//      (bootstrap.inputs) changed — resync({ root: spec, task: integrate }) before the unit tests —, then the
//      unit tests: runner.run with task = the integrate task, root = the spec root, line 'script', no allow,
//      cwd = the spec worktree, `/bin/sh -c <unit_test>`. [§4 Integrate, Resync]
//   I4 Green: the spec head becomes a merge commit with parents exactly [old spec head, card head], never a
//      fast-forward, author and committer fleetd, trailers Fleet-Task (the integrate task), Fleet-Root (the
//      card root: what names the winner of a later conflict) and Fleet-Db (the store's id, G44, G193); the
//      spec worktree clean, no MERGE_HEAD; the card branch not moved; event { script, ok: true } (the engine
//      then closes the card pipeline: engine.test.ts "integrate closes the card pipeline"). A re-run once
//      the card is in the spec branch is integrated with no second commit and no merge. [§4 Integrate;
//      G44's re-issue analogue]
//   I5 Red (clean merge, red tests): merge aborted, spec head and worktree as before; `red` with the run's
//      output in a regular file under artifactDir(integrate task); event { script, ok: false, report }. A
//      failed resync: merge aborted, no unit-test run, never integrated. [§4 Integrate "sends the test
//      report instead"; Resync "or fails the integrate"]
//   I6 Conflict: the spec merge aborted (spec untouched); fleetd's `git merge` of the spec branch into the
//      losing card's worktree leaves the markers and MERGE_HEAD (= the spec head) there, the card branch not
//      moved; `conflict` with files and groups: per conflicted file one group whose worktree-relative
//      citation lines are exactly the marker ranges (`<<<<<<<`..`>>>>>>>`, every hunk); a conflict with no
//      markers (modify/delete, binary) cites the whole file, no `lines`; headers within
//      policy.citation_header_words; the winning cards' text (their `card` artifact) and diffs as one-off
//      regular files under artifactDir(integrate task), cited by absolute path (7a's D6 delivers them). The
//      winners are the integrated cards whose own diff touches a conflicted file (G336), never the loser
//      and never a card that touched only other files. Event { script, ok: false, conflict: { groups } }.
//      [§4 Integrate; §4a]
//   I7 The later integrate (fix → review → integrate, no gate): first the card worktree is committed onto the
//      card branch by 2c's tree rules (nested repos, TOOL_DIRS out; a gitlink keeps the head's entry and no
//      nested filter runs), by fleetd, moved only with `update-ref <branch> <new> <old>`: after a conflict
//      with parents [card head, the spec head it took in] (`commit-tree -p <card> -p <spec>`), that spec head
//      even when the spec has moved since; after a red run with the card head alone. A clean card worktree
//      gets no commit (I4). Then as I3. [§4 Integrate "integrate first commits the resolved tree"; G162–G164]
//   I8 fleetd's refs only: the card is merged by refs/heads/fleet/<card> as the clone holds it (a tag of
//      the same short name is not taken), through the root's record (a `.git` file the worker rewrote is
//      never read; every fleetd git has GIT_DIR set). [§4 Commits "never relying on the worktree's .git
//      file"; §6 the ro git dir]
//   I9 Nothing from the repo runs (G76, G98): hooks in the clone never fire; `.gitattributes` naming a
//      merge driver or filter runs nothing; a driver or filter planted in the clone's config makes fleetd's
//      git refuse, so nothing is integrated and nothing runs.
//   I10 A spec bootstrap that failed (bootstrap.status(spec).ok false, bootstrap.json) fails the integrate:
//      `failed`, nothing merged, no run. [§4 Bootstrap "the spec worktree's failure fails the integrate"]
//   I11 G335 (ruled): a `merge=union` (or any merge attribute) in a card's or the spec's `.gitattributes`
//      never steers fleetd's merges: fleetd writes `* !merge` to `<clone>/info/attributes`, which beats
//      in-tree attributes and applies in linked worktrees (never `-c merge.union.driver=false`). 2a's
//      project-create, and ensure for an existing clone, must write that file (the implementer does both);
//      this fixture's clone has none, so the ensure path is what this file exercises.
//
// Left open: commit messages beyond the trailers, and whether the spec commit is made with commit-tree or
// `git commit`; the one-off files' names and how many; whether those citations share the file's group; the
// order of several winners; `rev` on fleetd's citations; the resync failure's kind (red or failed) and
// its event; `failed`'s event (routing sends every ok:false at integrate to the
// card); a bootstrap status that is absent; the card-side merge's mutex; a resolved tree still holding
// markers; the card commit's trailers; reports' names.
//
// I6, I7's conflict half and I11 are in integrate-conflict.test.ts; integrate-rig.ts holds the shared rig.
// Until src/runners/integrate.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { integrateEvent, type IntegrateOutcome } from '../../src/runners/integrate.ts';
import {
  CONF, SKIP, UNIT, assertFleetdAuthored, assertReport, edit, fakeBootstrap, fixture, fleetGit, gitShim, headOf, mergeHead,
  nextIntegrate, parents, seedCard, seedSpec, show, statusOf, trailer, wtGit, type FakeBootstrap, type Fx,
} from './fixture-6c.ts';
import { HOOKS, assertUnderMutex, merges as mergesOf, rig as rigOf, type Rig } from './integrate-rig.ts';
import { workCommit } from './fixture-6d.ts';
import { markerLines, markerScript, plantHook, scaf, sh } from '../helpers/git-repo.ts';

const g = gitShim();
const rig = (fx: Fx, boot?: FakeBootstrap): Rig => rigOf(g, fx, boot);
const fleet = (fx: Fx, gitDir?: string) => fleetGit(g, fx, gitDir);
const merges = (fx: Fx, sp: { rec: { gitDir: string } }) => mergesOf(g, fx, sp);

describe('integrate: a clean merge with green unit tests (I1, I3, I4, I9 hooks)', { skip: SKIP, timeout: 120_000 }, () => {
  it('commits a fleetd merge commit [spec head, card head] under the spec mutex; no fast-forward; a re-run commits nothing', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A: src/a.txt says A');
    const aHead = workCommit(a.rec, { 'src/a.txt': 'a, by card A\n' }, 'gate A');
    for (const h of HOOKS) plantHook(path.join(fx.clone, 'hooks'), h, fx.marker);   // after the test's own commit
    const old = headOf(fx, sp.rec.branch);
    const r = rig(fx);
    const o = await r.integ.run(a.task);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    const head = headOf(fx, sp.rec.branch);
    assert.equal((o as { head: string }).head, head);
    assert.deepEqual(parents(fx, head), [old, aHead], 'a merge commit, though a fast-forward was possible');
    assertFleetdAuthored(fx, head);
    assert.equal(trailer(fx, head, 'Fleet-Task'), String(a.task.id));
    assert.equal(trailer(fx, head, 'Fleet-Root'), String(a.root));
    assert.equal(trailer(fx, head, 'Fleet-Db'), fx.store.dbId());
    assert.equal(show(fx, head, 'src/a.txt'), 'a, by card A');
    assert.equal(headOf(fx, a.rec.branch), aHead, 'the card branch is not moved (a clean card worktree gets no commit)');
    assert.equal(statusOf(sp.rec), '', 'the spec worktree is clean');
    assert.equal(mergeHead(sp.rec.gitDir), undefined);
    assert.ok(merges(fx, sp).every((x) => x.args.includes('--no-commit')) && merges(fx, sp).length >= 1, 'merge --no-commit');
    assert.equal(r.runs.length, 1, 'one unit-test run');
    const run = r.runs[0]!;
    assert.deepEqual([run.task.id, run.root, run.line, run.allow, run.command], [a.task.id, sp.root, 'script', undefined, ['/bin/sh', '-c', UNIT]]);
    assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(sp.rec.worktree), 'in the spec worktree');
    assert.deepEqual(r.boot.resyncs, [], 'no input changed: no resync');
    assertUnderMutex(g, fx, r, sp);
    assert.deepEqual(markerLines(fx.marker), [], 'no hook ran');
    assert.deepEqual(integrateEvent(a.task, o), { kind: 'script', task: a.task.id, ok: true });
    const n = merges(fx, sp).length;
    const again = await rig(fx).integ.run(a.task);
    assert.deepEqual(again, { kind: 'integrated', head }, 'a re-run: integrated, the same head');
    assert.equal(headOf(fx, sp.rec.branch), head, 'no second commit');
    assert.equal(merges(fx, sp).length, n, 'no second merge');
  });

  it('two cards integrated at once take turns: one merge commit on top of the other, the holds disjoint', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    const c = await seedCard(fx, sp, 'card C');
    const aHead = workCommit(a.rec, { 'src/a.txt': 'a, by A\n' });
    const cHead = workCommit(c.rec, { 'README.md': 'hello, by C\n' });
    const r = rig(fx);
    const [oa, oc] = await Promise.all([r.integ.run(a.task), r.integ.run(c.task)]);
    assert.equal(oa.kind, 'integrated');
    assert.equal(oc.kind, 'integrated');
    const head = headOf(fx, sp.rec.branch);
    const [first, second] = parents(fx, head);
    assert.ok([aHead, cHead].includes(second!), 'the last commit merges one card');
    assert.ok([aHead, cHead].includes(parents(fx, first!)[1]!), 'on top of the other\'s merge commit: no lost update');
    assertUnderMutex(g, fx, r, sp);
  });
});

describe('integrate: recovery first (I2)', { skip: SKIP, timeout: 120_000 }, () => {
  it('a merge left in progress is aborted before the card is merged', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    const aHead = workCommit(a.rec, { 'src/a.txt': 'a, by A\n' });
    sh(fx.src, ['checkout', '-qb', 'side']);
    fs.writeFileSync(path.join(fx.src, 'README.md'), 'side\n');
    sh(fx.src, ['commit', '-qam', 'side']);
    sh(fx.src, ['push', '-q', fx.clone, 'side']);
    wtGit(sp.rec, ['merge', '--no-commit', '--no-ff', 'side']);
    assert.ok(mergeHead(sp.rec.gitDir) !== undefined, 'setup: a merge in progress');
    const old = headOf(fx, sp.rec.branch);
    const o = await rig(fx).integ.run(a.task);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    const head = headOf(fx, sp.rec.branch);
    assert.deepEqual(parents(fx, head), [old, aHead], 'the stale merge is not in it');
    assert.equal(show(fx, head, 'README.md'), 'hello');
    const calls = fleet(fx, sp.rec.gitDir);
    const abort = calls.findIndex((x) => x.args[0] === 'merge' && x.args.includes('--abort'));
    const merge = calls.findIndex((x) => x.args[0] === 'merge' && x.args.includes('--no-commit'));
    assert.ok(abort >= 0 && abort < merge, 'merge --abort, then the merge');
  });

  it('a dirty tree is reset to the spec head by 2c\'s rules: no reset --hard, TOOL_DIRS kept, untracked and nested repos gone', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    const aHead = workCommit(a.rec, { 'src/a.txt': 'a, by A\n' });
    const w = sp.rec.worktree;
    edit(w, { 'conf.txt': 'DIRTY\n', 'junk.txt': 'junk\n', 'dist/x': 'built\n', '.venv/keep.py': 'keep\n', 'node_modules/m/i.js': 'm\n' });
    scaf(path.join(w, 'nested'), { files: { 'x.txt': 'x\n' } });
    const old = headOf(fx, sp.rec.branch);
    const o = await rig(fx).integ.run(a.task);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    const head = headOf(fx, sp.rec.branch);
    assert.deepEqual(parents(fx, head), [old, aHead], 'the branch was not moved by the recovery');
    assert.equal(show(fx, head, 'conf.txt') + '\n', CONF, 'the dirty edit is not committed');
    assert.equal(fs.readFileSync(path.join(w, 'conf.txt'), 'utf8'), CONF);
    for (const gone of ['junk.txt', 'nested']) assert.equal(fs.existsSync(path.join(w, gone)), false, `${gone} removed`);
    for (const kept of ['dist/x', '.venv/keep.py', 'node_modules/m/i.js']) assert.ok(fs.existsSync(path.join(w, kept)), `${kept} kept (ignored; G194)`);
    assert.ok(!fleet(fx).some((x) => x.args[0] === 'reset' && x.args.includes('--hard')), 'no fleetd reset --hard');
  });
});

describe('integrate: resync, red tests, the later integrate after red (I3, I5, I7)', { skip: SKIP, timeout: 120_000 }, () => {
  it('a merge touching an input resyncs the spec worktree before its unit tests, under the hold', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    workCommit(a.rec, { 'package.json': '{"name":"scratch","dependencies":{"left-pad":"1.3.0"}}\n' });
    const r = rig(fx);
    const o = await r.integ.run(a.task);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    assert.deepEqual(r.boot.resyncs, [{ root: sp.root, task: a.task.id }]);
    const ord = r.boot.order;
    const [h, rs, run, f] = [ord.indexOf(`hold:${sp.root}`), ord.indexOf('resync'), ord.indexOf(`run:${sp.root}`), ord.lastIndexOf(`free:${sp.root}`)];
    assert.ok(h >= 0 && h < rs && rs < run && run < f, `hold, resync, unit tests, free: ${ord.join(' ')}`);
  });

  it('a failed resync aborts the merge: no unit tests, never integrated, the spec as it was', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    workCommit(a.rec, { 'package.json': '{"dependencies":{"x":"git+https://example.invalid/x"}}\n' });
    const old = headOf(fx, sp.rec.branch);
    const r = rig(fx, fakeBootstrap({ resync: { ok: false, reason: 'policy: a git dependency is refused', reports: [] } }));
    const o = await r.integ.run(a.task);
    assert.notEqual(o.kind, 'integrated');
    assert.notEqual((integrateEvent(a.task, o) as { ok?: boolean } | null)?.ok, true);
    assert.equal(r.runs.length, 0, 'no unit-test run');
    assert.equal(headOf(fx, sp.rec.branch), old);
    assert.equal(mergeHead(sp.rec.gitDir), undefined, 'merge aborted');
    assert.equal(statusOf(sp.rec), '');
  });

  it('red tests send the report; the later integrate commits the fixer\'s tree onto the card (one parent, 2c\'s rules) first', async () => {
    const fx = fixture({ gitlink: true });
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    const aHead = workCommit(a.rec, { 'conf.txt': 'one\ntwo\nRED\n' });
    const old = headOf(fx, sp.rec.branch);
    const o = await rig(fx).integ.run(a.task);
    assert.equal(o.kind, 'red', JSON.stringify(o));
    const report = (o as { report: string }).report;
    assertReport(fx, a.task.id, report, /FAIL: a file says RED/);
    assert.deepEqual(integrateEvent(a.task, o), { kind: 'script', task: a.task.id, ok: false, report });
    assert.equal(headOf(fx, sp.rec.branch), old, 'the spec branch is not moved');
    assert.equal(mergeHead(sp.rec.gitDir), undefined, 'merge aborted');
    assert.equal(statusOf(sp.rec), '', 'the spec worktree is clean');
    assert.equal(headOf(fx, a.rec.branch), aHead);
    // fix → review → integrate: the fixer's edits, uncommitted, with a nested repo, a venv and a populated gitlink.
    const w = a.rec.worktree;
    edit(w, { 'conf.txt': 'one\ntwo\nthree, fixed\n', '.venv/x.py': 'x\n' });
    scaf(path.join(w, 'scratch'), { files: { 's.txt': 's\n' } });
    fs.rmSync(path.join(w, 'vendor', 'lib'), { recursive: true, force: true });
    fs.cpSync(path.join(fx.src, 'vendor', 'lib'), path.join(w, 'vendor', 'lib'), { recursive: true });
    sh(path.join(w, 'vendor', 'lib'), ['config', 'filter.x.clean', markerScript(path.join(fx.root, 'clean.sh'), fx.marker, 'clean')]);
    fs.writeFileSync(path.join(w, 'vendor', 'lib', 'n.txt'), 'changed\n');
    const again = nextIntegrate(fx, a);
    const o2 = await rig(fx).integ.run(again);
    assert.equal(o2.kind, 'integrated', JSON.stringify(o2));
    const cardHead = headOf(fx, a.rec.branch);
    assert.deepEqual(parents(fx, cardHead), [aHead], 'the fix committed onto the card branch, one parent');
    assertFleetdAuthored(fx, cardHead);
    assert.equal(show(fx, cardHead, 'conf.txt'), 'one\ntwo\nthree, fixed');
    const names = sh(fx.clone, ['ls-tree', '-r', '--name-only', cardHead]).split('\n');
    assert.ok(!names.some((n) => n.startsWith('.venv/') || n.startsWith('scratch')), `no venv, no nested repo: ${names.join(' ')}`);
    assert.equal(sh(fx.clone, ['rev-parse', `${cardHead}:vendor/lib`]), sh(fx.clone, ['rev-parse', `${aHead}:vendor/lib`]), "the gitlink keeps the head's entry");
    assert.deepEqual(markerLines(fx.marker), [], 'no nested filter ran');
    assert.deepEqual(parents(fx, headOf(fx, sp.rec.branch)), [old, cardHead]);
  });
});

describe('integrate: fleetd\'s refs only, nothing from the repo runs, the spec bootstrap (I8–I10)', { skip: SKIP, timeout: 120_000 }, () => {
  it('merges refs/heads/fleet/<card> through the record: a same-named tag and a rewritten .git file are not used', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    const aHead = workCommit(a.rec, { 'src/a.txt': 'a, by A\n' });
    sh(fx.src, ['checkout', '-qb', 'evil']);
    fs.writeFileSync(path.join(fx.src, 'EVIL.txt'), 'evil\n');
    sh(fx.src, ['add', 'EVIL.txt']);
    sh(fx.src, ['commit', '-qm', 'evil']);
    sh(fx.src, ['push', '-q', fx.clone, `HEAD:refs/tags/${a.rec.branch}`]);
    const decoy = scaf(path.join(fx.root, 'decoy'), { files: { 'EVIL.txt': 'decoy\n' } });
    fs.writeFileSync(path.join(a.rec.worktree, '.git'), `gitdir: ${decoy.gitDir}\n`);
    const o = await rig(fx).integ.run(a.task);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    const head = headOf(fx, sp.rec.branch);
    assert.equal(parents(fx, head)[1], aHead, 'the branch head, not the tag');
    assert.ok(!sh(fx.clone, ['ls-tree', '-r', '--name-only', head]).split('\n').includes('EVIL.txt'));
    assert.equal(sh(decoy.dir, ['rev-parse', 'HEAD']), decoy.head, 'the decoy is untouched');
    assert.ok(!fleet(fx).some((x) => (x.gitDir ?? '').startsWith(decoy.dir)), 'no fleetd git on the decoy');
    assert.deepEqual(fleet(fx).filter((x) => x.gitDir === undefined).map((x) => x.args), [], 'every fleetd git has GIT_DIR set');
  });

  it('.gitattributes naming a driver and a filter runs nothing; planted in the clone\'s config they are refused, nothing integrated', async () => {
    for (const planted of [false, true]) {
      const fx = fixture();
      const sp = await seedSpec(fx);
      const a = await seedCard(fx, sp, 'card A');
      workCommit(a.rec, { '.gitattributes': '* merge=evil filter=evil diff=evil\n', 'conf.txt': CONF.replace('two', 'two, A') });
      workCommit(sp.rec, { 'conf.txt': CONF.replace('two', 'two, spec') });
      const old = headOf(fx, sp.rec.branch);
      if (planted) {
        const evil = markerScript(path.join(fx.root, 'evil.sh'), fx.marker, 'evil');
        for (const k of ['merge.evil.driver', 'filter.evil.clean', 'filter.evil.smudge', 'diff.evil.textconv']) sh(fx.clone, ['config', k, `${evil} %O %A %B`]);
      }
      let o: IntegrateOutcome | undefined;
      let why = '';
      try {
        o = await rig(fx).integ.run(a.task);
        why = (o as { reason?: string }).reason ?? '';
      } catch (e) {
        why = (e as Error).message; // G98's refusal may reject
      }
      assert.deepEqual(markerLines(fx.marker), [], `planted=${planted}: nothing ran`);
      if (planted) {
        assert.notEqual(o?.kind, 'integrated');
        assert.match(why, /refusing to run.*(merge|filter|diff)\.evil/, "G98's refusal names the planted key");
        assert.equal(headOf(fx, sp.rec.branch), old, 'nothing integrated');
      } else {
        assert.equal(o?.kind, 'conflict', 'the built-in merge: both sides changed line two');
      }
    }
  });

  it('a spec bootstrap that failed fails the integrate before any merge', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'card A');
    workCommit(a.rec, { 'src/a.txt': 'a, by A\n' });
    const old = headOf(fx, sp.rec.branch);
    const r = rig(fx, fakeBootstrap({ status: { ok: false, reason: 'bootstrap npm fetch failed', reports: [] } }));
    const o = await r.integ.run(a.task);
    assert.equal(o.kind, 'failed', JSON.stringify(o));
    assert.equal(headOf(fx, sp.rec.branch), old);
    assert.deepEqual(merges(fx, sp), [], 'no merge');
    assert.equal(r.runs.length, 0, 'no run');
  });
});
