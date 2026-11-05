// src/policy/citations.ts (5b; DESIGN §4a, STEP-1-PLAN §2.5, G26):
//
//   export interface TreeView { rev: string; lineCount(path: string): number | null; blob(path: string): string | null;
//     blobAt(rev: string, path: string): string | null }
//   export interface CitationValidator {
//     validate(groups: CitationGroup[], ctx: { tree: TreeView; artifactDir: string; headerWords: number; required: boolean }):
//       { ok: true; pinned: CitationGroup[] } | { ok: false; reason: string };
//     manifest(groups: CitationGroup[], current: TreeView): string;
//   }
//   export function createCitationValidator(): CitationValidator;
//
// Two additions to §2.5, both because the plan leaves no other way:
// - TreeView.blobAt(rev, path): the blob id of path in the tree at rev, null when absent there
//   or rev is unknown. manifest() gets only the current view and a Citation carries only `rev`,
//   so "changed since cited" compares current.blob(path) with current.blobAt(c.rev, path).
//   Step 2's git-backed view answers it with `rev:path`; test/helpers/tree-view.ts with a
//   shared history.
// - ctx.required (G26): the caller (5c) says whether the node's tool must cite. required and
//   no groups → refused; not required and no groups → { ok: true, pinned: [] }.
//
// Rules pinned here where DESIGN and the plan are silent:
// - rev: every pinned citation gets ctx.tree.rev, overwriting any rev the agent supplied;
//   artifact-dir citations get the same rev. The input groups are not mutated. Header, path,
//   lines/seconds/region and note are kept as given; a pinned citation has exactly the
//   agent's fields plus rev (no added undefined-valued keys).
// - Header: words are whitespace-separated non-empty tokens; a header of only whitespace is
//   empty and refused. Over the cap, the reason is exactly
//   "header of group N has W words, the cap is C", N 1-based, C = ctx.headerWords.
// - A group with no citations is refused (a group is a header followed by its citations).
// - Presence: a tree path is present when tree.blob(path) !== null (lineCount is null for
//   binary files too). A missing file is refused with a reason containing the path.
// - Paths: relative → the worktree tree, normalized; one that escapes it (`..`) is refused as
//   outside. Absolute → must lie under artifactDir (path-segment boundary, after
//   normalizing), read from the file system for presence and line count; any other absolute
//   path, including one into the worktree, is refused. The check compares
//   realpath(path) with realpath(artifactDir), so a symlink under artifactDir pointing out
//   of it (file or directory) is refused as outside. Relative paths are answered by the
//   TreeView alone (the validator has no worktree path; the tree holds what the snapshot
//   holds, and the fs helper holds no symlinks). The "outside" reason contains the
//   word "outside" and the path as cited (not normalized).
// - Lines: 1-based inclusive [from, to], integers, 1 <= from <= to <= lineCount ([5,5] is
//   valid); a file whose lineCount is null (binary) cannot be cited by lines. Line counting
//   for artifact files matches git: "a\nb\n" → 2. No lines/seconds/region → whole file.
// - Audio seconds: finite, 0 <= from < to (media probing is later, G26). Image region: four
//   finite fractions in [0,1] with x0 < x1 and y0 < y1. A citation carries at most one of
//   lines, seconds, region.
// - Any failing range or citation refuses the call with one reason containing the path.
// - manifest(): groups in order; each header appears before its citations and after the
//   previous group's. One line per citation holding the path as cited, its line ranges as
//   "from-to" (also when from === to: "2-2"), the note, and the current line count as "<n> lines"; never file content.
//   "changed since cited" appears on a citation's line when its blob in `current` differs
//   from its blob at its rev, including when the file is gone from `current`.
//   blobAt(rev, path) is null for a path not in the tree at rev, absolute paths included;
//   "gone" counts as changed only when the blob at rev is non-null. Absolute (artifact-dir)
//   citations are never marked changed, and their line count comes from disk.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CitationGroup } from '../../src/domain.ts';
import { ARTIFACT_COUNT_CAP_BYTES, createCitationValidator } from '../../src/policy/citations.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from '../helpers/tmp.ts';
import { fsTreeView, type FsTreeView } from '../helpers/tree-view.ts';

const SENTINEL = 'SENTINEL-CONTENT-7f3a';
const tenLines = Array.from({ length: 10 }, (_, i) => (i === 4 ? `const s = '${SENTINEL}';` : `line ${i + 1}`)).join('\n') + '\n';

interface Fixture { base: string; wt: string; art: string; tree: FsTreeView }

function fixture(): Fixture {
  const base = tmpDir('fleetd-cite-');
  const wt = join(base, 'wt');
  const art = join(base, 'art');
  mkdirSync(join(wt, 'src'), { recursive: true });
  mkdirSync(join(wt, 'media'), { recursive: true });
  mkdirSync(join(art, 'logs'), { recursive: true });
  mkdirSync(join(base, 'art-x'), { recursive: true });
  writeFileSync(join(wt, 'src/a.ts'), tenLines);
  writeFileSync(join(wt, 'src/b.md'), 'one\ntwo\nthree\n');
  writeFileSync(join(wt, 'src/same.ts'), `x\ny\n${SENTINEL}\n`);
  writeFileSync(join(wt, 'src/gone.ts'), 'bye\n');
  writeFileSync(join(wt, 'empty.txt'), '');
  writeFileSync(join(wt, 'media/clip.wav'), Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x0a, 0x00]));
  writeFileSync(join(wt, 'media/pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a]));
  writeFileSync(join(art, 'report.txt'), 'a\nb\nc\n');
  writeFileSync(join(art, 'logs/qa.log'), 'q1\nq2\n');
  writeFileSync(join(base, 'outside.txt'), 'out\n');
  writeFileSync(join(base, 'art-x/f.txt'), 'x\n');
  return { base, wt, art, tree: fsTreeView(wt, 'rev-1') };
}

const v = createCitationValidator();

function ctxOf(f: Fixture, over: Partial<{ headerWords: number; required: boolean }> = {}) {
  return { tree: f.tree, artifactDir: f.art, headerWords: 40, required: true, ...over };
}

function accepted(r: ReturnType<typeof v.validate>): CitationGroup[] {
  if (!r.ok) assert.fail(`expected ok, got refused: ${r.reason}`);
  return r.pinned;
}

function refused(r: ReturnType<typeof v.validate>, ...mustContain: (string | RegExp)[]): string {
  if (r.ok) assert.fail('expected refused, got ok');
  for (const m of mustContain) {
    if (typeof m === 'string') assert.ok(r.reason.includes(m), `reason ${JSON.stringify(r.reason)} lacks ${JSON.stringify(m)}`);
    else assert.match(r.reason, m);
  }
  return r.reason;
}

const one = (path: string, extra: Partial<CitationGroup['citations'][number]> = {}): CitationGroup[] =>
  [{ header: 'the place', citations: [{ path, ...extra }] }];

const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

describe('validate: pinning', () => {
  it('pins the tree rev on every citation, overwriting a supplied rev, and keeps everything else', () => {
    const f = fixture();
    const groups: CitationGroup[] = [
      { header: 'where the parser starts', citations: [
        { path: 'src/a.ts', lines: [[1, 3], [8, 10]], note: 'entry point' },
        { path: 'src/b.md', rev: 'stale-rev' },
      ] },
      { header: 'the media', citations: [
        { path: 'media/clip.wav', seconds: [[0, 2.5]] },
        { path: 'media/pic.png', region: [0, 0, 0.5, 0.5] },
      ] },
    ];
    const before = structuredClone(groups);
    const pinned = accepted(v.validate(groups, ctxOf(f)));
    assert.deepEqual(groups, before, 'input groups are not mutated');
    assert.equal(pinned.length, 2);
    for (const g of pinned) for (const c of g.citations) assert.equal(c.rev, 'rev-1');
    const expected = before.map((g) => ({ ...g, citations: g.citations.map((c) => ({ ...c, rev: 'rev-1' })) }));
    assert.deepEqual(pinned, expected);
  });
});

describe('validate: headers', () => {
  it('accepts a header at the cap and refuses one over it with the exact reason (N is 1-based)', () => {
    const f = fixture();
    accepted(v.validate([{ header: words(40), citations: [{ path: 'src/a.ts' }] }], ctxOf(f)));
    const r = v.validate([
      { header: 'fine', citations: [{ path: 'src/a.ts' }] },
      { header: words(41), citations: [{ path: 'src/b.md' }] },
    ], ctxOf(f));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason, 'header of group 2 has 41 words, the cap is 40');
  });

  it('takes the cap from ctx.headerWords and counts whitespace-separated tokens', () => {
    const f = fixture();
    accepted(v.validate([{ header: ' a  b\n c\td   e ', citations: [{ path: 'src/a.ts' }] }], ctxOf(f, { headerWords: 5 })));
    const r = v.validate([{ header: words(6), citations: [{ path: 'src/a.ts' }] }], ctxOf(f, { headerWords: 5 }));
    assert.equal(!r.ok && r.reason, 'header of group 1 has 6 words, the cap is 5');
  });

  it('refuses an empty or whitespace-only header', () => {
    const f = fixture();
    refused(v.validate([{ header: '', citations: [{ path: 'src/a.ts' }] }], ctxOf(f)), /group 1/, /empty/);
    refused(v.validate([
      { header: 'ok', citations: [{ path: 'src/a.ts' }] },
      { header: '  \n\t', citations: [{ path: 'src/a.ts' }] },
    ], ctxOf(f)), /group 2/, /empty/);
  });

  it('refuses a group with no citations', () => {
    const f = fixture();
    refused(v.validate([{ header: 'nothing here', citations: [] }], ctxOf(f)), /group 1/, /no citations/);
  });
});

describe('validate: files and ranges', () => {
  it('refuses a missing file, naming it', () => {
    const f = fixture();
    refused(v.validate(one('src/nope.ts'), ctxOf(f)), 'src/nope.ts');
    refused(v.validate([{ header: 'h', citations: [{ path: 'src/a.ts' }, { path: 'docs/missing.md', lines: [[1, 1]] }] }], ctxOf(f)),
      'docs/missing.md');
  });

  it('accepts ranges within the file, including a single line and the last line', () => {
    const f = fixture();
    accepted(v.validate(one('src/a.ts', { lines: [[1, 10]] }), ctxOf(f)));
    accepted(v.validate(one('src/a.ts', { lines: [[5, 5], [10, 10]] }), ctxOf(f)));
    accepted(v.validate(one('src/a.ts'), ctxOf(f))); // no lines: the whole file
  });

  it('refuses a range past the line count', () => {
    const f = fixture();
    refused(v.validate(one('src/a.ts', { lines: [[10, 11]] }), ctxOf(f)), 'src/a.ts');
    refused(v.validate(one('src/a.ts', { lines: [[1, 2], [11, 12]] }), ctxOf(f)), 'src/a.ts');
    refused(v.validate(one('empty.txt', { lines: [[1, 1]] }), ctxOf(f)), 'empty.txt');
  });

  it('refuses a reversed range', () => {
    const f = fixture();
    refused(v.validate(one('src/a.ts', { lines: [[6, 4]] }), ctxOf(f)), 'src/a.ts');
  });

  it('refuses a zero, negative or non-integer line', () => {
    const f = fixture();
    refused(v.validate(one('src/a.ts', { lines: [[0, 3]] }), ctxOf(f)), 'src/a.ts');
    refused(v.validate(one('src/a.ts', { lines: [[-2, 3]] }), ctxOf(f)), 'src/a.ts');
    refused(v.validate(one('src/a.ts', { lines: [[-3, -1]] }), ctxOf(f)), 'src/a.ts');
    refused(v.validate(one('src/a.ts', { lines: [[1.5, 3]] }), ctxOf(f)), 'src/a.ts');
  });

  it('refuses line ranges on a file that is not text, and accepts it whole', () => {
    const f = fixture();
    refused(v.validate(one('media/pic.png', { lines: [[1, 1]] }), ctxOf(f)), 'media/pic.png');
    accepted(v.validate(one('media/pic.png'), ctxOf(f)));
  });
});

describe('validate: artifact dir and paths outside', () => {
  it('accepts and pins a file in the artifact dir by absolute path, with ranges checked on disk', () => {
    const f = fixture();
    const report = join(f.art, 'report.txt');
    const qa = join(f.art, 'logs/qa.log');
    const pinned = accepted(v.validate([{ header: 'the test report', citations: [
      { path: report, lines: [[1, 3]], note: 'failures' },
      { path: qa },
    ] }], ctxOf(f)));
    assert.deepEqual(pinned, [{ header: 'the test report', citations: [
      { path: report, lines: [[1, 3]], note: 'failures', rev: 'rev-1' },
      { path: qa, rev: 'rev-1' },
    ] }]);
    refused(v.validate(one(report, { lines: [[1, 4]] }), ctxOf(f)), report);
    const missing = join(f.art, 'nope.txt');
    refused(v.validate(one(missing), ctxOf(f)), missing);
  });

  it('refuses a path outside the worktree and the artifact dir', () => {
    const f = fixture();
    const cases = [
      '../outside.txt',
      'src/../../outside.txt',
      join(f.base, 'outside.txt'),
      join(f.wt, 'src/a.ts'),            // absolute into the worktree: agents cite worktree-relative
      join(f.base, 'art-x/f.txt'),       // shares artifactDir's string prefix, not its directory
      `${f.art}/../outside.txt`,         // under artifactDir only before normalizing
    ];
    for (const p of cases) refused(v.validate(one(p), ctxOf(f)), /outside/, p);
  });

  it('refuses a symlink under the artifact dir that resolves outside it (realpath check)', () => {
    const f = fixture();
    symlinkSync('../outside.txt', join(f.art, 'link.txt'));
    symlinkSync('../art-x', join(f.art, 'sub'));
    const link = join(f.art, 'link.txt');
    const viaDir = join(f.art, 'sub/f.txt');
    refused(v.validate(one(link), ctxOf(f)), /outside/, link);
    refused(v.validate(one(viaDir), ctxOf(f)), /outside/, viaDir);
  });
});

describe('validate: required citations (G26)', () => {
  it('refuses an empty group list when the tool requires citations', () => {
    const f = fixture();
    refused(v.validate([], ctxOf(f, { required: true })), /citation/);
  });

  it('accepts an empty group list when it does not', () => {
    const f = fixture();
    assert.deepEqual(v.validate([], ctxOf(f, { required: false })), { ok: true, pinned: [] });
  });
});

describe('validate: audio and image shapes (G26)', () => {
  it('accepts ordered non-negative seconds and refuses the rest', () => {
    const f = fixture();
    accepted(v.validate(one('media/clip.wav', { seconds: [[0, 2.5], [3, 4]] }), ctxOf(f)));
    for (const seconds of [[[3, 1]], [[-1, 2]], [[2, 2]], [[0, 1], [5, 4]], [[0, Number.POSITIVE_INFINITY]]] as [number, number][][]) {
      refused(v.validate(one('media/clip.wav', { seconds }), ctxOf(f)), 'media/clip.wav');
    }
  });

  it('accepts a region of four fractions with x0<x1, y0<y1 and refuses the rest', () => {
    const f = fixture();
    accepted(v.validate(one('media/pic.png', { region: [0, 0, 1, 1] }), ctxOf(f)));
    accepted(v.validate(one('media/pic.png', { region: [0.1, 0.2, 0.5, 0.9] }), ctxOf(f)));
    const bad = [
      [0.5, 0, 0.5, 1], [0.6, 0, 0.5, 1], [0, 0.6, 1, 0.5], [0, 0.5, 1, 0.5],
      [-0.1, 0, 1, 1], [0, 0, 1.2, 1], [0, Number.NaN, 1, 1],
    ] as [number, number, number, number][];
    for (const region of bad) refused(v.validate(one('media/pic.png', { region }), ctxOf(f)), 'media/pic.png');
    refused(v.validate(one('media/pic.png', { region: [0, 0, 1] as unknown as [number, number, number, number] }), ctxOf(f)),
      'media/pic.png');
  });

  it('refuses a citation carrying more than one of lines, seconds and region', () => {
    const f = fixture();
    refused(v.validate(one('src/a.ts', { lines: [[1, 1]], seconds: [[0, 1]] }), ctxOf(f)), 'src/a.ts');
    refused(v.validate(one('media/pic.png', { seconds: [[0, 1]], region: [0, 0, 1, 1] }), ctxOf(f)), 'media/pic.png');
  });
});

describe('manifest', () => {
  const groupsFor = (): CitationGroup[] => [
    { header: 'Where parsing begins', citations: [
      { path: 'src/a.ts', lines: [[3, 5], [8, 9]], note: 'the entry point' },
      { path: 'src/same.ts', note: 'helper kept as is' },
    ] },
    { header: 'Docs to update afterwards', citations: [
      { path: 'src/b.md', lines: [[2, 2]] },
      { path: 'src/gone.ts', note: 'removed later' },
    ] },
  ];

  const lineWith = (m: string, needle: string): string => {
    const hits = m.split('\n').filter((l) => l.includes(needle));
    assert.equal(hits.length, 1, `exactly one manifest line names ${needle}:\n${m}`);
    return hits[0] as string;
  };

  it('lists headers, then per citation the path, ranges, note and line count, in order', () => {
    const f = fixture();
    const pinned = accepted(v.validate(groupsFor(), ctxOf(f)));
    const m = v.manifest(pinned, f.tree);
    const order = ['Where parsing begins', 'src/a.ts', 'src/same.ts', 'Docs to update afterwards', 'src/b.md', 'src/gone.ts']
      .map((s) => m.indexOf(s));
    for (const i of order) assert.ok(i >= 0, m);
    assert.deepEqual([...order].sort((a, b) => a - b), order, `headers precede their citations, groups in order:\n${m}`);

    const a = lineWith(m, 'src/a.ts');
    for (const s of ['3-5', '8-9', 'the entry point', '10 lines']) assert.ok(a.includes(s), `${JSON.stringify(a)} lacks ${s}`);
    const same = lineWith(m, 'src/same.ts');
    for (const s of ['helper kept as is', '3 lines']) assert.ok(same.includes(s), `${JSON.stringify(same)} lacks ${s}`);
    const b = lineWith(m, 'src/b.md');
    for (const s of ['2-2', '3 lines']) assert.ok(b.includes(s), `${JSON.stringify(b)} lacks ${s}`);
    assert.ok(!m.includes('changed since cited'), `nothing changed at the same tree:\n${m}`);
  });

  it('never includes file content', () => {
    const f = fixture();
    const m = v.manifest(accepted(v.validate(groupsFor(), ctxOf(f))), f.tree);
    assert.ok(!m.includes(SENTINEL), m);
    assert.ok(!m.includes('three'), m);
  });

  it('marks "changed since cited" where the current blob differs from the blob at rev', () => {
    const f = fixture();
    const pinned = accepted(v.validate(groupsFor(), ctxOf(f)));
    writeFileSync(join(f.wt, 'src/a.ts'), tenLines + 'eleven\ntwelve\n');
    rmSync(join(f.wt, 'src/gone.ts'));
    const later = fsTreeView(f.wt, 'rev-2', f.tree.history);
    assert.equal(f.tree.lineCount('src/a.ts'), 10, 'the first view is a snapshot');

    const m = v.manifest(pinned, later);
    const a = lineWith(m, 'src/a.ts');
    assert.ok(a.includes('changed since cited'), a);
    assert.ok(a.includes('12 lines'), `line count is the current tree's: ${a}`);
    assert.ok(lineWith(m, 'src/gone.ts').includes('changed since cited'), 'a file gone from the current tree has changed');
    assert.ok(!lineWith(m, 'src/same.ts').includes('changed since cited'));
    assert.ok(!lineWith(m, 'src/b.md').includes('changed since cited'));
  });

  it('marks "changed since cited" when the blob changed but the line count did not', () => {
    const f = fixture();
    const pinned = accepted(v.validate(groupsFor(), ctxOf(f)));
    writeFileSync(join(f.wt, 'src/b.md'), 'one\nTWO\nthree\n');
    const m = v.manifest(pinned, fsTreeView(f.wt, 'rev-2', f.tree.history));
    const b = lineWith(m, 'src/b.md');
    assert.ok(b.includes('changed since cited'), b);
    assert.ok(b.includes('3 lines'), b);
    assert.ok(!lineWith(m, 'src/same.ts').includes('changed since cited'));
  });

  it('never marks an artifact-dir citation changed, and reads its line count from disk', () => {
    const f = fixture();
    const report = join(f.art, 'report.txt');
    const pinned = accepted(v.validate([{ header: 'the test report', citations: [{ path: report, lines: [[1, 3]] }] }], ctxOf(f)));
    writeFileSync(report, 'a\nb\nc\nd\n');
    const m = v.manifest(pinned, fsTreeView(f.wt, 'rev-2', f.tree.history));
    const line = lineWith(m, report);
    assert.ok(line.includes('4 lines'), line);
    assert.ok(!line.includes('changed since cited'), line);
  });
});

describe('artifact files read safely; control characters escaped (7a review)', () => {
  it('a FIFO, a symlink or an over-cap file in the artifact dir: no line count, and nothing blocks', () => {
    const f = fixture();
    const fifo = join(f.art, 'pipe');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0, 'mkfifo');
    // In a child, so a manifest or validate that blocks on the FIFO fails here instead of hanging the run.
    const mod = new URL('../../src/policy/citations.ts', import.meta.url).href;
    const code = `const m = await import(${JSON.stringify(mod)});
      const v = m.createCitationValidator();
      const tree = { rev: 't', blob: () => null, lineCount: () => null, blobAt: () => null };
      const r = v.validate([{ header: 'h', citations: [{ path: process.env.FIFO }] }], { tree, artifactDir: process.env.ART, headerWords: 40, required: true });
      process.stdout.write(JSON.stringify({ m: v.manifest([{ header: 'h', citations: [{ path: process.env.FIFO }] }], tree), r }));`;
    const env: NodeJS.ProcessEnv = { ...process.env, FIFO: fifo, ART: f.art };
    delete env.NODE_TEST_CONTEXT;
    const cwd = fileURLToPath(new URL('../..', import.meta.url));
    const c = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd, env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(c.signal, null, `returned within 20 s (blocked on the FIFO otherwise): ${c.stderr}`);
    assert.equal(c.status, 0, c.stderr);
    const out = JSON.parse(c.stdout) as { m: string; r: { ok: boolean; reason?: string } };
    assert.doesNotMatch(out.m, /lines\)/, out.m);
    assert.equal(out.r.ok, false, 'a FIFO is not a file in the artifact dir');

    symlinkSync('report.txt', join(f.art, 'link.txt'));
    writeFileSync(join(f.art, 'big.txt'), Buffer.alloc(ARTIFACT_COUNT_CAP_BYTES + 1, 0x0a));
    const report = join(f.art, 'report.txt');
    const m = v.manifest([{ header: 'h', citations: [{ path: join(f.art, 'link.txt') }, { path: join(f.art, 'big.txt') }, { path: report }] }], f.tree);
    const at = (p: string): string => m.split('\n').find((l) => l.startsWith(p))!;
    assert.doesNotMatch(at(join(f.art, 'link.txt')), /lines\)/, 'a symlink is not followed');
    assert.doesNotMatch(at(join(f.art, 'big.txt')), /lines\)/, 'over the cap: not read');
    assert.match(at(report), /\(3 lines\)/, 'control: a plain file is counted');
    refused(v.validate(one(join(f.art, 'big.txt'), { lines: [[1, 1]] }), ctxOf(f)), 'big.txt');
    accepted(v.validate(one(join(f.art, 'big.txt')), ctxOf(f)));
  });

  it('a header, path or note cannot forge a line: control characters are escaped', () => {
    const f = fixture();
    const m = v.manifest([{ header: 'real header\nForged: header', citations: [
      { path: 'src/a.ts', note: 'note\r\nForged: note\u001b[2J\u2028x' },
      { path: 'src/odd\nForged: path' },
    ] }], f.tree);
    for (const l of m.split('\n')) assert.ok(!l.startsWith('Forged'), `a forged line in:\n${m}`);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/.test(m), JSON.stringify(m));
    assert.ok(m.includes('real header\\nForged: header'), 'escaped, not dropped');
  });
});


// 3l (the owner's ruling, 2026-11-05): with ctx.exchangeDir, what the agent was handed is citable too.
describe('validate: the exchange dir (3l)', () => {
  it('accepts a file under ctx.exchangeDir; refuses it without one, and refuses a symlink there that points out', () => {
    const f = fixture();
    const ex = join(f.base, 'ex');
    mkdirSync(join(ex, '2'), { recursive: true });
    writeFileSync(join(ex, '2', 'spec.md'), 's1\ns2\n');
    symlinkSync(join(f.base, 'outside.txt'), join(ex, 'link.txt'));
    accepted(v.validate(one(join(ex, '2', 'spec.md'), { lines: [[1, 2]] }), { ...ctxOf(f), exchangeDir: ex }));
    accepted(v.validate(one(join(f.art, 'report.txt')), { ...ctxOf(f), exchangeDir: ex }));
    refused(v.validate(one(join(ex, '2', 'spec.md')), ctxOf(f)), 'outside the worktree and artifact dir');
    refused(v.validate(one(join(ex, 'link.txt')), { ...ctxOf(f), exchangeDir: ex }), 'outside the worktree, the artifact dir and the exchange dir');
    refused(v.validate(one(join(f.base, 'outside.txt')), { ...ctxOf(f), exchangeDir: ex }), 'outside the worktree, the artifact dir and the exchange dir');
  });
});
