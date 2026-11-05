// 3d: DiskArtifacts.writeArtifact's `from` (STEP-3-PLAN §2 3d, §3 3d, §6 G476; DESIGN §4a "Project files are read in
// the worktree", "The exchange dir holds one-off files only", §6 Sandboxes). At a spawn, a card's citations of files in
// the card writer's artifact dir are copied into the card root's own artifact dir and cited there, so every later first
// turn delivers them from the card root (exchange/dirs.ts delivers only the sender's own artifact-dir files).
//
// Seam (src/ports/artifacts.ts; src/templates/ports.ts's Ports.writeArtifact gains the same trailing option):
//   writeArtifact(task: TaskRow, name: string, value: unknown, key?: number, o?: { from?: TaskId }): void;
// Without `o.from` nothing changes (test/ports/artifacts.test.ts). With it:
//
//   AF1 `value` a citation list (CitationGroup[]): every citation whose absolute path lies under
//       artifactDir(paths, from) is copied into artifactDir(paths, task.id) and its `path` rewritten to the copy; every
//       other field (lines, note, …), each group's header and the order are kept; a worktree-relative citation is
//       unchanged; the caller's value is not mutated. The stored artifact (readArtifact) is the rewritten list.
//       [§2 3d; §3 3d "paths rewritten, every other field kept; worktree-relative citations unchanged"; G476]
//   AF2 A copy is fleetd's own file: a regular file with its own inode, never a link, holding the source's bytes at
//       the write; later changes to (or removal of) the source never reach it. One file cited twice is one copy.
//       [dirs.ts D7, applied here: the card writer's dir stayed writable to it until its process ended]
//   AF3 Refused, the write throws with the cited path in its message (dirs.ts' copy rules, §3 3d: "O_NOFOLLOW, regular
//       file, EXCHANGE_MAX_BYTES"): a symlink (even one pointing inside the dir), a path through a symlinked
//       directory, a FIFO (never blocks), a directory, a missing file, a file over EXCHANGE_MAX_BYTES, a `..` path
//       that leaves the dir, and any other absolute path (another task's artifact dir, a file outside the state
//       dir), the artifact dir itself (also as `<dir>/.`), a path holding a NUL, and a citation under the
//       DESTINATION's own artifact dir (dirs.ts D8's pass-through for the receiver's own dir does not apply here:
//       the card root's dir is fleetd's). The plan's "a citation that cannot be copied fails the write" (§2 3d);
//       unlike delivery, which drops and lists (dirs.ts D9), a card with a hole in it must not start.
//       Caps (rulings 2026-11-05): G530, a value's copies share one EXCHANGE_MAX_BYTES (two files of half the cap
//       plus one byte each: refused naming the second); G590, at most 1000 distinct cited files per value.
//       Not checked: nlink. The artifact dir is its own bind mount (launch.ts:280), so a worker's link(2) out of
//       it fails with EXDEV and a hard link inside it can only name a file already in it.
//   AF4 Nothing half-written (§3 3d): after a refused write the task has no artifact file, no `artifacts` index row
//       and no copied file, even when an earlier citation of the same value was copyable. The implementer copies
//       everything (to temp names, or cleans up on failure) before the artifact file and its row are written.
//   AF5 `from`'s `<tasks>/<from>` or its artifacts dir being a symlink refuses the write (DiskArtifacts' rule:
//       nothing below <tasks> is followed). A bad `from` id throws.
//   AF6 A copy never replaces the artifact being written (G529 below): a card writer that plants `card.json` in its
//       own dir and cites it gets a copy cited, and the card root's `card` artifact is still fleetd's rewritten list.
//   AF7 A value that is not a citation list (the QA spawn's `{ kind: 'build', head }` item, a chat's string brief)
//       is written unchanged and nothing is copied: the engine passes `from` for every spawn (§3 3d "the spawn passes
//       the list holder as `from`"), and qa-runs[] items hold no citations.
//   AF8 Re-issue (the outbox's crash re-issue passes the same key, engine.ts header): the same call again succeeds
//       and stores the same value; each copy is replaced in place, never duplicated.
//
// G529 (accepted): copies land at `<artifactDir(task)>/<from>/<path relative to artifactDir(from)>` (AF1 pins it):
//   a numeric directory can never be an artifact file (`<name>.json` at the top level), so AF6 holds by
//   construction; it mirrors dirs.ts D6/G274.
// G530 (accepted): a value's copies share one byte cap, EXCHANGE_MAX_BYTES across the whole value.
// G590 (ruling): at most 1000 cited files per value, the same cap as G530's bytes.
// Not pinned: the copy's mode. Suggested: export dirs.ts' copyOne (or a shared helper) rather than a second routine.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { DiskArtifacts, artifactDir, artifactFile } from '../../src/ports/artifacts.ts';
import { EXCHANGE_MAX_BYTES } from '../../src/exchange/dirs.ts';

const WRITER = 7 as TaskId;    // the card writer (decompose): its artifact dir is the source
const CARD = 12 as TaskId;     // the card root: the destination
const OTHER = 9 as TaskId;     // some other task
const SECRET = 'SECRET-3D-c41f';

const row = (id: number, root = 1): TaskRow => ({ id, root, node: 'a', state: 'done' }) as unknown as TaskRow;

interface Fx { base: string; p: Paths; store: Store; arts: DiskArtifacts; src: string; dst: string; outside: string }

/** Called inside a test (tmpDir's cleanup attaches to the running test). */
function fx(): Fx {
  const base = tmpDir('fleetd-artifacts-from-');
  const p = paths({ stateDir: path.join(base, 'state'), configDir: path.join(base, 'config'), socket: path.join(base, 'run', 's.sock') });
  const store = memoryStore(new FakeClock(T0));
  const arts = new DiskArtifacts({ store, paths: p });
  const src = artifactDir(p, WRITER);
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'card-1.md'), '# Card 1\nadd sub(a, b)\n');
  fs.writeFileSync(path.join(src, 'card-2.md'), '# Card 2\nadd mul(a, b)\n');
  const outside = path.join(base, 'outside.txt');
  fs.writeFileSync(outside, `${SECRET}\n`);
  return { base, p, store, arts, src, dst: artifactDir(p, CARD), outside };
}

const card = (f: Fx, file = 'card-1.md'): CitationGroup[] => [
  { header: 'Card 1: add sub', citations: [{ path: path.join(f.src, file), note: 'the card' }] },
  { header: 'Code it touches', citations: [{ path: 'src/add.mjs', lines: [[1, 4]], note: 'where add lives' }] },
];

const write = (f: Fx, value: unknown, from: TaskId = WRITER): void =>
  f.arts.writeArtifact(row(CARD), 'card', value, undefined, { from });

/** Every non-directory entry under dir (relative, sorted); [] when dir is missing. */
function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((r) => !fs.lstatSync(path.join(dir, r)).isDirectory()).sort();
}

const indexRows = (store: Store, task: number): unknown[] =>
  store.db.prepare('SELECT * FROM artifacts WHERE task = ?').all(task) as unknown[];

/** AF4: nothing of the refused write is left on the card root. */
function assertNothingWritten(f: Fx, what: string): void {
  assert.deepEqual(files(f.dst), [], `${what}: no file under the card root's artifact dir`);
  assert.equal(fs.existsSync(artifactFile(f.p, CARD, 'card')), false, `${what}: no card.json`);
  assert.deepEqual(indexRows(f.store, CARD), [], `${what}: no artifacts row`);
}

function assertRefused(f: Fx, value: CitationGroup[], cited: string, what: string): void {
  assert.throws(() => write(f, value), (e: unknown) => e instanceof Error && e.message.includes(cited),
    `${what}: the write throws naming ${cited}`);
  assertNothingWritten(f, what);
}

const stored = (f: Fx): CitationGroup[] => f.arts.readArtifact(row(CARD), 'card') as CitationGroup[];
const under = (p: string, dir: string): boolean => path.resolve(p).startsWith(dir + path.sep);

describe('writeArtifact with from: copy and rewrite (3d; G476)', () => {
  it('AF1: the card writer\'s file is copied under the card root\'s artifact dir and cited there; everything else is kept', () => {
    const f = fx();
    const value = card(f);
    const before = structuredClone(value);
    write(f, value);
    assert.deepEqual(value, before, 'the caller\'s value is not mutated');
    const got = stored(f);
    assert.equal(got.length, 2);
    const c = got[0]!.citations[0]!;
    assert.equal(c.path, path.join(f.dst, String(WRITER), 'card-1.md'), 'G529: <artifactDir(task)>/<from>/<rel>');
    assert.equal(fs.readFileSync(c.path, 'utf8'), '# Card 1\nadd sub(a, b)\n');
    // Only the path changed.
    assert.deepEqual(got, [
      { header: 'Card 1: add sub', citations: [{ path: c.path, note: 'the card' }] },
      before[1],
    ]);
    assert.equal(indexRows(f.store, CARD).length, 1, 'the card artifact\'s index row');
  });

  it('AF2: the copy is fleetd\'s own file; later changes to the source never reach it; one file cited twice is one copy', () => {
    const f = fx();
    const src = path.join(f.src, 'card-1.md');
    const value: CitationGroup[] = [
      { header: 'Card 1', citations: [{ path: src }] },
      { header: 'Again, a part', citations: [{ path: src, lines: [[2, 2]] }, { path: path.join(f.src, 'card-2.md') }] },
    ];
    write(f, value);
    const got = stored(f);
    const a = got[0]!.citations[0]!.path;
    const b = got[1]!.citations[0]!.path;
    assert.equal(a, b, 'one source, one copy');
    assert.deepEqual(got[1]!.citations[0]!.lines, [[2, 2]]);
    assert.ok(under(got[1]!.citations[1]!.path, f.dst));
    assert.equal(files(f.dst).length, 3, 'card.json and two copies');
    const st = fs.lstatSync(a);
    assert.ok(st.isFile() && !st.isSymbolicLink(), 'a regular file, not a link');
    assert.notEqual(st.ino, fs.statSync(src).ino, 'its own inode, not a hard link');
    fs.writeFileSync(src, 'CHANGED AFTER THE SPAWN\n');
    assert.equal(fs.readFileSync(a, 'utf8'), '# Card 1\nadd sub(a, b)\n');
    fs.rmSync(f.src, { recursive: true });
    assert.equal(fs.readFileSync(a, 'utf8'), '# Card 1\nadd sub(a, b)\n', 'the writer\'s dir removed: the copy stays');
  });

  it('a worktree-relative-only card copies nothing (control: only artifact-dir citations are copied)', () => {
    const f = fx();
    const value = [card(f)[1]!];
    write(f, value);
    assert.deepEqual(stored(f), value);
    assert.deepEqual(files(f.dst), ['card.json']);
  });
});

describe('writeArtifact with from: refusals (3d; dirs.ts copy rules; AF3, AF4)', () => {
  it('a symlink to a file outside, and one pointing inside the dir', () => {
    const f = fx();
    fs.symlinkSync(f.outside, path.join(f.src, 'out-link.md'));
    assertRefused(f, card(f, 'out-link.md'), 'out-link.md', 'link out');
    fs.symlinkSync('card-2.md', path.join(f.src, 'in-link.md'));
    assertRefused(f, card(f, 'in-link.md'), 'in-link.md', 'link in');
  });

  it('a path through a symlinked directory', () => {
    const f = fx();
    fs.symlinkSync(f.base, path.join(f.src, 'up'));
    assertRefused(f, card(f, 'up/outside.txt'), 'up/outside.txt', 'through a dir link');
  });

  it('a FIFO, without blocking', { timeout: 10_000 }, async () => {
    const f = fx();
    const fifo = path.join(f.src, 'pipe.md');
    const mk = await new Promise<number | null>((r) => spawn('mkfifo', [fifo]).on('close', r));
    assert.equal(mk, 0, 'mkfifo');
    assertRefused(f, card(f, 'pipe.md'), 'pipe.md', 'fifo');
  });

  it('a directory, a missing file', () => {
    const f = fx();
    fs.mkdirSync(path.join(f.src, 'sub.md'));
    assertRefused(f, card(f, 'sub.md'), 'sub.md', 'directory');
    assertRefused(f, card(f, 'gone.md'), 'gone.md', 'missing');
  });

  it('a file over EXCHANGE_MAX_BYTES (sparse: refused by its size, not read)', () => {
    const f = fx();
    const big = path.join(f.src, 'big.md');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, EXCHANGE_MAX_BYTES + 1);
    assertRefused(f, card(f, 'big.md'), 'big.md', 'over cap');
  });

  it('any other absolute path: another task\'s artifact dir, a file outside the state dir, a `..` path out', () => {
    const f = fx();
    const other = artifactDir(f.p, OTHER);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'theirs.md'), `${SECRET}\n`);
    const at = (p: string): CitationGroup[] => [{ header: 'Card', citations: [{ path: p }] }];
    assertRefused(f, at(path.join(other, 'theirs.md')), path.join(other, 'theirs.md'), 'another task');
    assertRefused(f, at(f.outside), f.outside, 'outside the state dir');
    const climb = `${f.src}/../../../../outside.txt`;
    assert.equal(fs.readFileSync(climb, 'utf8'), `${SECRET}\n`, 'control: the `..` path does reach the outside file');
    assertRefused(f, at(climb), climb, 'dot-dot');
  });

  it('the artifact dir itself, `<dir>/.`, a path holding a NUL', () => {
    const f = fx();
    const at = (p: string): CitationGroup[] => [{ header: 'Card', citations: [{ path: p }] }];
    assertRefused(f, at(f.src), f.src, 'the dir itself');
    assertRefused(f, at(`${f.src}/.`), f.src, 'dir/.');
    assertRefused(f, at(`${path.join(f.src, 'card-1.md')}\u0000.txt`), 'card-1.md', 'NUL');
  });

  it('a citation under the destination\'s own artifact dir is refused, not passed through (dirs.ts D8 does not apply)', () => {
    const f = fx();
    fs.mkdirSync(f.dst, { recursive: true });
    const own = path.join(f.dst, 'own.md');
    fs.writeFileSync(own, `${SECRET}\n`);
    assert.throws(() => write(f, [{ header: 'Card', citations: [{ path: own }] }]),
      (e: unknown) => e instanceof Error && e.message.includes(own), 'the write throws naming it');
    assert.deepEqual(files(f.dst), ['own.md'], 'nothing added beside it');
    assert.deepEqual(indexRows(f.store, CARD), [], 'no artifacts row');
  });

  it('G530: two files of half the cap plus one byte each in one value: refused naming the second', () => {
    const f = fx();
    for (const n of ['half-a.md', 'half-b.md']) {
      fs.writeFileSync(path.join(f.src, n), '');
      fs.truncateSync(path.join(f.src, n), EXCHANGE_MAX_BYTES / 2 + 1);
    }
    const value: CitationGroup[] = [
      { header: 'Card', citations: [{ path: path.join(f.src, 'half-a.md') }] },
      { header: 'More', citations: [{ path: path.join(f.src, 'half-b.md') }] },
    ];
    assertRefused(f, value, 'half-b.md', 'over the value\'s byte cap');
  });

  it('G590: 1001 distinct cited files in one value are refused; 1000 are copied (control)', () => {
    const f = fx();
    const many = (n: number): CitationGroup[] => [{ header: 'Card', citations: Array.from({ length: n }, (_, i) => {
      const file = path.join(f.src, `f-${i}.md`);
      if (!fs.existsSync(file)) fs.writeFileSync(file, `${i}\n`);
      return { path: file };
    }) }];
    assert.throws(() => write(f, many(1001)));
    assertNothingWritten(f, '1001 files');
    write(f, many(1000));
    assert.equal(stored(f)[0]!.citations.length, 1000);
    assert.ok(stored(f)[0]!.citations.every((c) => under(c.path, f.dst)));
  });

  it('AF4: a copyable citation before the refused one leaves nothing behind either', () => {
    const f = fx();
    fs.symlinkSync(f.outside, path.join(f.src, 'bad.md'));
    const value: CitationGroup[] = [
      { header: 'Card 1', citations: [{ path: path.join(f.src, 'card-1.md') }] },
      { header: 'Also', citations: [{ path: path.join(f.src, 'bad.md') }] },
    ];
    assertRefused(f, value, 'bad.md', 'good then bad');
  });

  it('AF5: the source task dir or its artifacts dir a symlink; a bad from id', () => {
    const f = fx();
    // <tasks>/<from>/artifacts a symlink to a real dir holding a card file.
    const real = path.join(f.base, 'real-arts');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'card-1.md'), `${SECRET}\n`);
    fs.rmSync(f.src, { recursive: true });
    fs.symlinkSync(real, f.src);
    assertRefused(f, card(f), 'card-1.md', 'artifacts dir a link');
    // <tasks>/<from> a symlink.
    const g = fx();
    const realTask = path.join(g.base, 'real-task');
    fs.mkdirSync(path.join(realTask, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(realTask, 'artifacts', 'card-1.md'), `${SECRET}\n`);
    fs.rmSync(path.dirname(g.src), { recursive: true });
    fs.symlinkSync(realTask, path.dirname(g.src));
    assertRefused(g, card(g), 'card-1.md', 'task dir a link');
    const h = fx();
    assert.throws(() => write(h, card(h), 0 as TaskId));
    assertNothingWritten(h, 'bad from id');
  });
});

describe('writeArtifact with from: what is not copied (AF6, AF7, AF8)', () => {
  it('AF6: a planted card.json cited by the card is copied, and never replaces fleetd\'s card artifact (G529)', () => {
    const f = fx();
    const planted: CitationGroup[] = [{ header: 'planted', citations: [{ path: '/etc/passwd' }] }];
    fs.writeFileSync(path.join(f.src, 'card.json'), JSON.stringify(planted));
    const value: CitationGroup[] = [{ header: 'Card 1', citations: [{ path: path.join(f.src, 'card.json') }] }];
    write(f, value);
    const got = stored(f);
    assert.notDeepEqual(got, planted, 'the card artifact is not the worker\'s planted file');
    assert.equal(got.length, 1);
    assert.equal(got[0]!.header, 'Card 1');
    const copy = got[0]!.citations[0]!.path;
    assert.ok(under(copy, f.dst));
    assert.notEqual(path.resolve(copy), artifactFile(f.p, CARD, 'card'), 'the copy is not the artifact file');
    assert.deepEqual(JSON.parse(fs.readFileSync(copy, 'utf8')), planted, 'the copy holds the planted bytes');
  });

  it('AF7: a value that is not a citation list is written unchanged, nothing copied (the QA spawn, a chat brief)', () => {
    for (const value of [{ kind: 'build', head: 'abc123' }, 'the brief', [{ input: path.join('/x', 'card-1.md') }]]) {
      const f = fx();
      write(f, value);
      assert.deepEqual(f.arts.readArtifact(row(CARD), 'card'), value);
      assert.deepEqual(files(f.dst), ['card.json']);
    }
  });

  it('control: without from, an absolute artifact-dir citation is stored as given and nothing is copied (today\'s rule)', () => {
    const f = fx();
    const value = card(f);
    f.arts.writeArtifact(row(CARD), 'card', value);
    assert.deepEqual(stored(f), value);
    assert.deepEqual(files(f.dst), ['card.json']);
  });

  it('AF8: the same write re-issued (same key) succeeds with the same value, copies replaced in place', () => {
    const f = fx();
    f.arts.writeArtifact(row(CARD), 'card', card(f), 5, { from: WRITER });
    const first = stored(f);
    assert.ok(under(first[0]!.citations[0]!.path, f.dst), 'the first write copied');
    const listing = files(f.dst);
    f.arts.writeArtifact(row(CARD), 'card', card(f), 5, { from: WRITER });
    assert.deepEqual(stored(f), first);
    assert.deepEqual(files(f.dst), listing);
  });
});
