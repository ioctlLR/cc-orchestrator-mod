// 6c: integrate's conflict path (STEP-2-PLAN §3 6c; DESIGN §4 Integrate, Routing, §4a). The seam, the
// sources and rules I1–I11 are in integrate.test.ts's header; this file pins I6 (the conflict list, the
// whole-file citation of a conflict with no markers, the winners: G336), I7's conflict half (the resolved
// tree committed with both parents) and I11 (G335: `* !merge` in <clone>/info/attributes, so a
// `merge=union` in the repo never steers fleetd's merges; the implementer writes that file at
// project-create and at ensure for an existing clone, and this fixture's clone has none). Same rig as
// integrate.test.ts (integrate-rig.ts): real git, the real 6a ScriptRunner over a fake bwrap, a fake
// Bootstrapper, fixture-6c.ts's /bin/sh git shim.
//
// Until src/runners/integrate.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { integrateEvent, type IntegrateOutcome } from '../../src/runners/integrate.ts';
import { artifactDir } from '../../src/ports/artifacts.ts';
import type { CitationGroup } from '../../src/domain.ts';
import {
  CONF, SKIP, assertFleetdAuthored, edit, fixture, fleetGit, gitShim, headOf, markerRanges, mergeHead, nextIntegrate, parents,
  seedCard, seedSpec, show, statusOf, type Card, type FakeBootstrap, type Fx, type Spec,
} from './fixture-6c.ts';
import { workCommit } from './fixture-6d.ts';
import { HOOKS, rig as rigOf, type Rig } from './integrate-rig.ts';
import { markerLines, plantHook } from '../helpers/git-repo.ts';
import { Cleanup, type CleanupDeps } from '../../src/runners/cleanup.ts';
import zlib from 'node:zlib';

const g = gitShim();
const rig = (fx: Fx, boot?: FakeBootstrap): Rig => rigOf(g, fx, boot);

interface Conflicted { sp: Spec; b: Card; s1: string; bHead: string; o: IntegrateOutcome }
/**
 * Cards A and B change the same files differently (`a` and `b` give each card's commit); C, integrated
 * between them, touches only src/a.txt. A and C integrate; then B's integrate is returned.
 */
async function conflicted(fx: Fx, a: Record<string, string | null>, b: Record<string, string | null>): Promise<Conflicted> {
  const sp = await seedSpec(fx);
  const ca = await seedCard(fx, sp, 'CARD-A: lines two and eight say A');
  const cb = await seedCard(fx, sp, 'CARD-B: lines two and eight say B');
  const cc = await seedCard(fx, sp, 'CARD-C: src/a.txt only');
  const commit = (c: Card, files: Record<string, string | null>): string => {
    for (const [f, body] of Object.entries(files)) if (body === null) fs.rmSync(path.join(c.rec.worktree, f));
    return workCommit(c.rec, Object.fromEntries(Object.entries(files).filter((e): e is [string, string] => e[1] !== null)));
  };
  commit(ca, a);
  const bHead = commit(cb, b);
  commit(cc, { 'src/a.txt': 'a, by C\n' });
  for (const h of HOOKS) plantHook(path.join(fx.clone, 'hooks'), h, fx.marker);   // after the test's own commits
  assert.equal((await rig(fx).integ.run(ca.task)).kind, 'integrated', 'setup: A integrates');
  assert.equal((await rig(fx).integ.run(cc.task)).kind, 'integrated', 'setup: C integrates');
  const s1 = headOf(fx, sp.rec.branch);
  return { sp, b: cb, s1, bHead, o: await rig(fx).integ.run(cb.task) };
}
const TEXT_A = { 'conf.txt': CONF.replace('two', 'two, A').replace('eight', 'eight, A'), 'README.md': 'hello, A\n' };
const TEXT_B = { 'conf.txt': CONF.replace('two', 'two, B').replace('eight', 'eight, B'), 'README.md': 'hello, B\n' };

/** The conflict's groups checked against I6; returns the one-off files' texts. */
function checkGroups(fx: Fx, c: Conflicted, files: string[], ranges: (f: string) => [number, number][] | undefined): string[] {
  assert.equal(c.o.kind, 'conflict', JSON.stringify(c.o));
  const o = c.o as { files: string[]; groups: CitationGroup[] };
  assert.deepEqual(o.files, files);
  const words = fx.cfg.policy.citation_header_words;
  for (const gr of o.groups) assert.ok(gr.header.trim() !== '' && gr.header.trim().split(/\s+/).length <= words, `header within ${words} words: ${gr.header}`);
  for (const f of files) {
    const holding = o.groups.map((gr) => gr.citations.filter((x) => x.path === f)).filter((cs) => cs.length > 0);
    assert.equal(holding.length, 1, `${f}: one group`);
    const want = ranges(f);
    if (want === undefined) assert.ok(holding[0]!.every((x) => x.lines === undefined), `${f}: the whole file, no lines`);
    else assert.deepEqual(holding[0]!.flatMap((x) => x.lines ?? []).sort((p, q) => p[0] - q[0]), want, `${f}: the marker ranges`);
  }
  const art = fs.realpathSync(artifactDir(fx.p, c.b.task.id));
  return o.groups.flatMap((gr) => gr.citations).filter((x) => !files.includes(x.path)).map((x) => {
    assert.ok(path.isAbsolute(x.path) && fs.realpathSync(x.path).startsWith(art + path.sep), `${x.path}: a one-off file in the artifact dir`);
    assert.ok(fs.lstatSync(x.path).isFile());
    return fs.readFileSync(x.path, 'utf8');
  });
}

describe('integrate: a conflict goes back to the losing card (I6, I7)', { skip: SKIP, timeout: 180_000 }, () => {
  it('leaves the markers in the losing card\'s worktree and cites them; the winner\'s card and diff as one-off files, no one else\'s', async () => {
    const fx = fixture();
    const c = await conflicted(fx, TEXT_A, TEXT_B);
    const w = c.b.rec.worktree;
    assert.equal(markerRanges(path.join(w, 'conf.txt')).length, 2, 'both hunks marked');
    const oneOff = checkGroups(fx, c, ['README.md', 'conf.txt'], (f) => markerRanges(path.join(w, f)));
    assert.equal(headOf(fx, c.sp.rec.branch), c.s1, 'the spec branch is unchanged');
    assert.equal(mergeHead(c.sp.rec.gitDir), undefined);
    assert.equal(statusOf(c.sp.rec), '', 'the spec merge was aborted');
    assert.equal(headOf(fx, c.b.rec.branch), c.bHead, 'the card branch is not moved');
    assert.equal(mergeHead(c.b.rec.gitDir), c.s1, "the spec head is merged into the card's worktree, uncommitted");
    assert.ok(oneOff.some((t) => t.includes('CARD-A: lines two and eight say A')), "the winning card's text");
    assert.ok(oneOff.some((t) => t.includes('@@') && t.includes('+two, A')), "the winning card's diff");
    assert.ok(!oneOff.some((t) => t.includes('CARD-B')), "not the loser's own card");
    assert.ok(!oneOff.some((t) => t.includes('CARD-C') || t.includes('a, by C')), 'not C, which touched no conflicted file (G336)');
    assert.deepEqual(integrateEvent(c.b.task, c.o), { kind: 'script', task: c.b.task.id, ok: false, conflict: { groups: (c.o as { groups: CitationGroup[] }).groups } });
    assert.deepEqual(markerLines(fx.marker), [], 'no hook ran');
  });

  it('a conflict with no markers (modify/delete, binary) cites the whole file', async () => {
    const fx = fixture();
    const c = await conflicted(fx, { 'README.md': 'hello, A\n', 'bin.dat': '\u0000A\u0000\n' }, { 'README.md': null, 'bin.dat': '\u0000B\u0000\n' });
    checkGroups(fx, c, ['README.md', 'bin.dat'], () => undefined);
    assert.equal(mergeHead(c.b.rec.gitDir), c.s1);
  });

  it("10b: evidence of a card that took the spec in, cleaned after the spec's branch is gone: from the spec head it took, so other cards' work is not in it", async () => {
    const fx = fixture();
    const { sp, b, s1 } = await conflicted(fx, TEXT_A, TEXT_B);
    edit(b.rec.worktree, { 'conf.txt': CONF.replace('two', 'two, A and B').replace('eight', 'eight, A and B'), 'README.md': 'hello, A and B\n' });
    assert.equal((await rig(fx).integ.run(nextIntegrate(fx, b))).kind, 'integrated');
    fx.store.pipelines.close(b.root, 'closed');
    fx.store.pipelines.close(sp.root, 'closed');
    const c = new Cleanup({
      paths: fx.p, store: fx.store, config: () => fx.cfg, clock: fx.clock, issues: fx.issues,
      events: { handle: async (): Promise<void> => {} }, streamOpen: () => false, staleGraceMs: 1,
    } as CleanupDeps);
    await c.cleanup(sp.root);
    await c.cleanup(b.root);
    const ev = path.join(fx.p.tasks, String(b.root), 'evidence');
    const d = zlib.gunzipSync(fs.readFileSync(path.join(ev, 'diff.patch.gz'))).toString('utf8');
    assert.match(d, /two, A and B/);
    assert.doesNotMatch(d, /a, by C/, 'C integrated before B took the spec in; the start would show it');
    const items = (JSON.parse(fs.readFileSync(path.join(ev, 'manifest.json'), 'utf8')) as { items: { source: string; base?: string }[] }).items;
    assert.equal(items.find((i) => i.source === 'diff')?.base, s1);
  });

  it('the later integrate commits the resolved tree with parents [card head, the spec head it took in], though the spec moved since', async () => {
    const fx = fixture();
    const { sp, b, s1, bHead } = await conflicted(fx, TEXT_A, TEXT_B);
    const d = await seedCard(fx, sp, 'card D');
    workCommit(d.rec, { 'src/a.txt': 'a, by D\n' });
    assert.equal((await rig(fx).integ.run(d.task)).kind, 'integrated', 'setup: D integrates meanwhile');
    const s2 = headOf(fx, sp.rec.branch);
    const resolved = CONF.replace('two', 'two, A and B').replace('eight', 'eight, A and B');
    edit(b.rec.worktree, { 'conf.txt': resolved, 'README.md': 'hello, A and B\n' });
    const o = await rig(fx).integ.run(nextIntegrate(fx, b));
    assert.equal(o.kind, 'integrated', JSON.stringify(o));
    const card = headOf(fx, b.rec.branch);
    assert.deepEqual(parents(fx, card), [bHead, s1], 'commit-tree -p <card head> -p <the spec head taken in>');
    assertFleetdAuthored(fx, card);
    assert.equal(show(fx, card, 'conf.txt') + '\n', resolved);
    assert.equal(mergeHead(b.rec.gitDir), undefined, "the card's merge is concluded");
    const ups = fleetGit(g, fx).map((x) => x.args).filter((a) => a[0] === 'update-ref' && a.includes(`refs/heads/${b.rec.branch}`))
      .map((a) => a.filter((v, k) => v !== '-m' && a[k - 1] !== '-m'));
    assert.deepEqual(ups, [['update-ref', `refs/heads/${b.rec.branch}`, card, bHead]], 'moved once, guarded by the old head');
    const head = headOf(fx, sp.rec.branch);
    assert.deepEqual(parents(fx, head), [s2, card]);
    assert.equal(show(fx, head, 'src/a.txt'), 'a, by D');
  });
});

describe('integrate: the repo\'s merge attributes never steer fleetd\'s merges (I11, G335)', { skip: SKIP, timeout: 120_000 }, () => {
  it('a card\'s `* merge=union`, integrated into the spec, does not silence the next card\'s conflict', async () => {
    const fx = fixture();
    const c = await conflicted(fx, { ...TEXT_A, '.gitattributes': '* merge=union\n' }, TEXT_B);
    assert.equal(show(fx, c.s1, '.gitattributes'), '* merge=union', 'setup: the spec branch carries the union attribute');
    assert.equal(c.o.kind, 'conflict', `union would have merged both sides silently: ${JSON.stringify(c.o)}`);
    assert.equal(markerRanges(path.join(c.b.rec.worktree, 'conf.txt')).length, 2, "markers in the losing card's worktree");
    assert.equal(headOf(fx, c.sp.rec.branch), c.s1, 'nothing integrated');
  });
});
