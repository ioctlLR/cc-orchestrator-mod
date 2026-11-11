// 6c implementation review 1's regression rows (integrate.ts, test-run.ts). Same rig as
// integrate.test.ts (integrate-rig.ts, fixture-6c.ts): real git, the real 6a ScriptRunner over a fake
// bwrap, a fake Bootstrapper.
//
//   R1 G374: a held merge's resolution is built against `merge-tree <card head> <spec head>`: the spec's
//      `.gitignore` change, a new nested `.gitignore` and a file it un-ignored survive; a conflicted
//      `.gitignore` is taken as the worktree resolved it.
//   R2 a rejection after a clean merge (the unit-test run faulting) aborts and resets the spec, then rejects.
//   R3 G375: an input the resync rewrote is staged into the integrate commit; after a red run that followed
//      a resync the spec worktree is resynced again.
//   R4 a resolution still holding conflict markers is red: nothing committed, the card's merge kept.
//   R5 a winner's diff is limited to the conflicted files.
//   R7 (review 2, 3) only conflicted paths are scanned for markers, attributes ignored; one over the scan
//      cap is red; each issue kind has its own standalone key.
//   R6 no unit_test: integrate and test-run resolve `failed` (no event) with one issue keyed
//      `unit-test-config:<project key>`.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Integrate, MARKER_SCAN_MAX, integrateEvent } from '../../src/runners/integrate.ts';
import { ScriptRunner, type RunSpec } from '../../src/runners/run.ts';
import { TestRun, testRunEvent } from '../../src/runners/test-run.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import { waitingOnAsk, type BootstrapResult } from '../../src/runners/bootstrap/index.ts';
import {
  CONF, KEY, SKIP, edit, fakeBootstrap, fixture, headOf, mergeHead, nextIntegrate, parents, seedCard, seedSpec, show, statusOf,
  gitShim, type FakeBootstrap, type Fx,
} from './fixture-6c.ts';
import { workCommit } from './fixture-6d.ts';
import { rig as rigOf, type Rig } from './integrate-rig.ts';

const g = gitShim();
const rig = (fx: Fx, boot?: FakeBootstrap): Rig => rigOf(g, fx, boot);

describe('integrate review 1: the held merge\'s reference tree (R1, G374)', { skip: SKIP, timeout: 180_000 }, () => {
  it('keeps the spec\'s .gitignore change, a new nested .gitignore and an un-ignored file; takes a conflicted .gitignore as resolved', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const b = await seedCard(fx, sp, 'B');
    workCommit(a.rec, { 'conf.txt': CONF.replace('two', 'two, A'), '.gitignore': 'build/\n', 'sub/.gitignore': 'tmp\n', 'dist/keep.txt': 'k\n' });
    workCommit(b.rec, { 'conf.txt': CONF.replace('two', 'two, B') });
    assert.equal((await rig(fx).integ.run(a.task)).kind, 'integrated');
    assert.equal((await rig(fx).integ.run(b.task)).kind, 'conflict');
    edit(b.rec.worktree, { 'conf.txt': CONF.replace('two', 'two, A and B') });
    assert.equal((await rig(fx).integ.run(nextIntegrate(fx, b))).kind, 'integrated');
    const card = headOf(fx, b.rec.branch);
    const head = headOf(fx, sp.rec.branch);
    for (const rev of [card, head]) {
      assert.equal(show(fx, rev, '.gitignore'), 'build/', 'the spec\'s .gitignore change is not reverted');
      assert.equal(show(fx, rev, 'sub/.gitignore'), 'tmp', 'the spec\'s new nested .gitignore is kept');
      assert.equal(show(fx, rev, 'dist/keep.txt'), 'k', 'the file the spec un-ignored is kept');
    }
  });

  it('a .gitignore both sides changed is committed as the fixer resolved it', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const b = await seedCard(fx, sp, 'B');
    workCommit(a.rec, { '.gitignore': 'dist/\na-out/\n' });
    workCommit(b.rec, { '.gitignore': 'dist/\nb-out/\n' });
    assert.equal((await rig(fx).integ.run(a.task)).kind, 'integrated');
    const o = await rig(fx).integ.run(b.task);
    assert.equal(o.kind, 'conflict', JSON.stringify(o));
    assert.deepEqual((o as { files: string[] }).files, ['.gitignore']);
    edit(b.rec.worktree, { '.gitignore': 'dist/\na-out/\nb-out/\n' });
    assert.equal((await rig(fx).integ.run(nextIntegrate(fx, b))).kind, 'integrated');
    assert.equal(show(fx, headOf(fx, b.rec.branch), '.gitignore'), 'dist/\na-out/\nb-out/');
    assert.equal(show(fx, headOf(fx, sp.rec.branch), '.gitignore'), 'dist/\na-out/\nb-out/');
  });
});

describe('integrate review 1: faults and resyncs (R2, R3)', { skip: SKIP, timeout: 180_000 }, () => {
  it('a unit-test run that rejects after a clean merge leaves no merge and no merged files in the spec', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    workCommit(a.rec, { 'src/a.txt': 'a, by A\n' });
    const old = headOf(fx, sp.rec.branch);
    const real = new ScriptRunner({ paths: fx.p, worktrees: fx.wt, home: fx.home, bwrap: fx.bwrap });
    const runner = {
      exclusive: <T>(root: TaskId, fn: () => Promise<T>): Promise<T> => real.exclusive(root, fn),
      run: async (_s: RunSpec): Promise<never> => { throw new Error('bwrap: could not be started'); },
    };
    const integ = new Integrate({ paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt, runner, bootstrap: fakeBootstrap(), artifacts: fx.artifacts, issues: fx.issues });
    await assert.rejects(integ.run(a.task), /could not be started/);
    assert.equal(headOf(fx, sp.rec.branch), old);
    assert.equal(mergeHead(sp.rec.gitDir), undefined, 'no MERGE_HEAD left');
    assert.equal(statusOf(sp.rec), '', 'no merged file left');
    assert.equal(fs.readFileSync(path.join(sp.rec.worktree, 'src/a.txt'), 'utf8'), 'a\n');
  });

  function lockBoot(): FakeBootstrap & { worktree?: string } {
    const b = fakeBootstrap() as FakeBootstrap & { worktree?: string };
    b.inputs = () => ['package.json', 'package-lock.json'];
    b.resync = async (x: { root: TaskId; task: TaskId }): Promise<BootstrapResult> => {
      b.resyncs.push(x);
      b.order.push('resync');
      if (b.worktree !== undefined) fs.writeFileSync(path.join(b.worktree, 'package-lock.json'), `{"lock":${b.resyncs.length}}\n`);
      return { ok: true, reports: [] };
    };
    return b;
  }

  it('an input the resync rewrote is committed in the integrate merge', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    workCommit(a.rec, { 'package.json': '{"name":"scratch","dependencies":{"left-pad":"1.3.0"}}\n' });
    const boot = lockBoot();
    boot.worktree = sp.rec.worktree;
    const o = await rig(fx, boot).integ.run(a.task);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    assert.equal(show(fx, headOf(fx, sp.rec.branch), 'package-lock.json'), '{"lock":1}');
    assert.equal(statusOf(sp.rec), '');
  });

  it('a red run after a resync resyncs the spec worktree again at its head', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    workCommit(a.rec, { 'package.json': '{"name":"scratch","dependencies":{"x":"1.0.0"}}\n', 'conf.txt': 'RED\n' });
    const boot = lockBoot();
    const o = await rig(fx, boot).integ.run(a.task);
    assert.equal(o.kind, 'red', JSON.stringify(o));
    assert.deepEqual(boot.resyncs, [{ root: sp.root, task: a.task.id }, { root: sp.root, task: a.task.id }], 'resynced, then resynced back');
    assert.equal(mergeHead(sp.rec.gitDir), undefined);
  });
});

describe('integrate review 1: markers left, the winner diff, no unit_test (R4–R6)', { skip: SKIP, timeout: 180_000 }, () => {
  async function conflicted(fx: Fx, aExtra: Record<string, string> = {}) {
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'CARD-A');
    const b = await seedCard(fx, sp, 'CARD-B');
    workCommit(a.rec, { 'conf.txt': CONF.replace('two', 'two, A'), ...aExtra });
    const bHead = workCommit(b.rec, { 'conf.txt': CONF.replace('two', 'two, B') });
    assert.equal((await rig(fx).integ.run(a.task)).kind, 'integrated');
    const o = await rig(fx).integ.run(b.task);
    assert.equal(o.kind, 'conflict', JSON.stringify(o));
    return { sp, b, bHead, o };
  }

  it('a resolution with markers left is red; the card branch and its merge are kept', async () => {
    const fx = fixture();
    const { sp, b, bHead } = await conflicted(fx);
    const specHead = headOf(fx, sp.rec.branch);
    edit(b.rec.worktree, { 'README.md': 'hello, fixed\n' });   // conf.txt still holds the markers
    const again = nextIntegrate(fx, b);
    const o = await rig(fx).integ.run(again);
    assert.equal(o.kind, 'red', JSON.stringify(o));
    assert.match(fs.readFileSync((o as { report: string }).report, 'utf8'), /conf\.txt:\d+-\d+: a conflict block is left/);
    assert.deepEqual(integrateEvent(again, o), { kind: 'script', task: again.id, ok: false, report: (o as { report: string }).report });
    assert.equal(headOf(fx, b.rec.branch), bHead, 'nothing committed onto the card');
    assert.equal(mergeHead(b.rec.gitDir), specHead, "the card's merge is kept for the fixer");
    assert.equal(headOf(fx, sp.rec.branch), specHead);
  });

  async function conflictedB(fx: Fx, bExtra: Record<string, string>) {
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'CARD-A');
    const b = await seedCard(fx, sp, 'CARD-B');
    workCommit(a.rec, { 'conf.txt': CONF.replace('two', 'two, A') });
    workCommit(b.rec, { 'conf.txt': CONF.replace('two', 'two, B'), ...bExtra });
    assert.equal((await rig(fx).integ.run(a.task)).kind, 'integrated');
    assert.equal((await rig(fx).integ.run(b.task)).kind, 'conflict');
    return { sp, b };
  }

  it('marker-like lines the card committed in a file that did not conflict are not leftovers (review 2)', async () => {
    const fx = fixture();
    const fixtureText = 'x\n<<<<<<< ours\ny\n=======\nz\n>>>>>>> theirs\n';
    const { sp, b } = await conflictedB(fx, { 'fixture.txt': fixtureText });
    edit(b.rec.worktree, { 'conf.txt': CONF.replace('two', 'two, A and B') });
    const o = await rig(fx).integ.run(nextIntegrate(fx, b));
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    assert.equal(show(fx, headOf(fx, sp.rec.branch), 'fixture.txt') + '\n', fixtureText);
  });

  it("a card's `-diff` attribute does not hide markers left in a conflicted file (review 2)", async () => {
    const fx = fixture();
    const { sp, b } = await conflictedB(fx, { '.gitattributes': 'conf.txt -diff\n' });
    const specHead = headOf(fx, sp.rec.branch);
    const o = await rig(fx).integ.run(nextIntegrate(fx, b));   // conf.txt still holds the markers
    assert.equal(o.kind, 'red', JSON.stringify(o));
    assert.match(fs.readFileSync((o as { report: string }).report, 'utf8'), /conf\.txt:\d+-\d+/);
    assert.equal(headOf(fx, sp.rec.branch), specHead, 'nothing integrated');
    assert.ok(!show(fx, headOf(fx, sp.rec.branch), 'conf.txt').includes('<<<<<<<'));
  });

  it('a conflicted file over the scan cap is red: it cannot be shown free of markers (review 3 nit)', async () => {
    const fx = fixture();
    const body = 'filler line of text\n'.repeat(Math.ceil((MARKER_SCAN_MAX + 1024) / 20));
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'CARD-A');
    const b = await seedCard(fx, sp, 'CARD-B');
    workCommit(a.rec, { 'big.txt': `A\n${body}` });
    workCommit(b.rec, { 'big.txt': `B\n${body}` });
    assert.equal((await rig(fx).integ.run(a.task)).kind, 'integrated');
    const c = await rig(fx).integ.run(b.task);
    assert.equal(c.kind, 'conflict', JSON.stringify(c).slice(0, 300));
    edit(b.rec.worktree, { 'big.txt': `A and B\n${body}` });   // resolved, but too big to scan
    const o = await rig(fx).integ.run(nextIntegrate(fx, b));
    assert.equal(o.kind, 'red', JSON.stringify(o));
    assert.match(fs.readFileSync((o as { report: string }).report, 'utf8'), /big\.txt: \d+ bytes, over \d+: not scanned/);
  });

  it('a failed spec bootstrap raises its own keyed issue, not the spec root\'s (review 2 nit)', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const o = await rig(fx, fakeBootstrap({ status: { ok: false, reason: 'npm fetch failed', reports: [] } })).integ.run(a.task);
    assert.equal(o.kind, 'failed');
    assert.deepEqual(fx.raised.map((i) => [(i as { standalone_key?: string }).standalone_key, i.root]), [[`spec-bootstrap:${sp.root}`, undefined]]);
  });

  it('a plain spec bootstrap failure is not bootstrapped again (a re-run would raise a fresh ask)', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const boot = fakeBootstrap({ status: { ok: false, reason: 'npm fetch failed', reports: [] } });
    assert.equal((await rig(fx, boot).integ.run(a.task)).kind, 'failed');
    assert.deepEqual(boot.bootstraps, []);
  });

  it('a spec bootstrap that waited on an ask runs again; still pending: an outage, no issue, nothing merged', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const old = headOf(fx, sp.rec.branch);
    const pending = { ok: false, pending: true as const, ask: 13, reason: 'ask 13 waits for approval', reports: [] };
    const boot = fakeBootstrap({ status: pending, bootstrap: pending });
    const o = await rig(fx, boot).integ.run(a.task);
    assert.deepEqual(boot.bootstraps, [{ root: sp.root, kind: 'spec' }]);
    assert.equal(o.kind, 'pending', JSON.stringify(o));
    assert.deepEqual(integrateEvent(a.task, o), { kind: 'outage', task: a.task.id, reason: waitingOnAsk(13) });
    assert.deepEqual(fx.raised, []);
    assert.equal(headOf(fx, sp.rec.branch), old);
  });

  it('a spec bootstrap that waited on an ask, now answered and run again, lets the integrate go on', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const boot = fakeBootstrap({ status: { ok: false, pending: true, ask: 13, reports: [] } });
    const o = await rig(fx, boot).integ.run(a.task);
    assert.deepEqual(boot.bootstraps, [{ root: sp.root, kind: 'spec' }]);
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
  });

  it("the winner's diff names the conflicted files only", async () => {
    const fx = fixture();
    const { o } = await conflicted(fx, { 'notes.txt': 'ONLY-IN-A-NOTES\n' });
    const files = (o as { groups: CitationGroup[] }).groups.flatMap((gr) => gr.citations).filter((x) => path.isAbsolute(x.path));
    const diff = files.map((x) => fs.readFileSync(x.path, 'utf8')).find((t) => t.includes('@@'));
    assert.ok(diff !== undefined && diff.includes('+two, A'), 'the diff of conf.txt');
    assert.ok(!diff.includes('ONLY-IN-A-NOTES') && !diff.includes('notes.txt\n'), 'not the file that did not conflict');
  });

  it('no unit_test: integrate and test-run resolve failed with no event and one keyed issue', async () => {
    const fx = fixture();
    const sp = await seedSpec(fx);
    const a = await seedCard(fx, sp, 'A');
    const projects = new Map(fx.cfg.projects);
    const pr = projects.get(KEY)!;
    projects.set(KEY, { ...pr, merge: { ...pr.merge!, unit_test: '' } });
    const cfg = { ...fx.cfg, projects };
    const integ = new Integrate({
      paths: fx.p, store: fx.store, config: () => cfg, worktrees: fx.wt, runner: new ScriptRunner({ paths: fx.p, worktrees: fx.wt, home: fx.home, bwrap: fx.bwrap }),
      bootstrap: fakeBootstrap(), artifacts: fx.artifacts, issues: fx.issues,
    });
    const o = await integ.run(a.task);
    assert.equal(o.kind, 'failed');
    assert.equal(integrateEvent(a.task, o), null);
    const tr = new TestRun({ paths: fx.p, store: fx.store, config: () => cfg, worktrees: fx.wt, runner: { run: async () => { throw new Error('ran'); } }, issues: fx.issues, artifacts: fx.artifacts });
    const ev = await tr.run(a.task);
    assert.equal(ev.kind, 'failed');
    assert.equal(testRunEvent(ev), null);
    const keys = fx.raised.map((i) => (i as { standalone_key?: string }).standalone_key);
    assert.deepEqual(keys, [`unit-test-config:${KEY}`, `unit-test-config:${KEY}`], 'one key for the project');
    assert.ok(fx.raised.every((i) => i.root === undefined));
    assert.deepEqual(parents(fx, headOf(fx, sp.rec.branch)).length, 0, 'nothing merged');
  });
});
