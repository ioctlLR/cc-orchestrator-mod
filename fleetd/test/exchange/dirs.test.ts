// 7a: exchange dirs and the copy of one-off files into them (STEP-2-PLAN §3 7a; DESIGN §4a "The exchange
// dir holds one-off files only", "Out", §6 Sandboxes (the exchange dir read-only), §8 Storage; G47).
//
// Seam (src/exchange/dirs.ts, new):
//   export const EXCHANGE_MAX_BYTES: number;
//   export function exchangeDir(p: Paths, task: TaskId, attempt: number, session: number): string;   // pure
//   export function ensureExchangeDir(p: Paths, task: TaskId, attempt: number, session: number): string;
//   export interface Delivery { groups: CitationGroup[]; undelivered: { path: string; reason: string }[] }
//   export function deliverCitations(o: { paths: Paths; dir: string; receiver: TaskId; sender: TaskId;
//     groups: CitationGroup[]; maxBytes?: number }): Delivery | Promise<Delivery>;   // tests await it
// The caller (9b's launcher, through first-turn.ts) makes the dir before launch and passes it as
// LaunchSpec.exchangeDir; 1b's buildDelegate mounts it ro_binds (test/esa/delegate-spec.test.ts) and the
// gate denies file-tool writes into it (test/policy/evaluate.test.ts, P5). Neither is re-tested here.
//
// Rules pinned here (the source, or "chosen"):
//   D1  The dir is `<tasks>/<task>/exchange/<attempt>-<session>` (plan §3 7a): `attempt` is the attempts
//       row id (LaunchSpec.attemptId, what tool_calls and asks hold) and `session` the session's seq in
//       that attempt, 1-based (sessions.seq, not the sessions row id: the row is written at session start,
//       after the dir is made; manifests.session is the row id, attached then by 5b).
//       Chosen, G273. One dir per fleetd launch: ESA binds are per job, so a relay inside one job (X11)
//       keeps its launch's dir (G273).
//   D2  Ids must be positive safe integers, else exchangeDir throws (as artifactDir does).
//   D3  ensureExchangeDir creates each missing level 0750 whatever the umask (ARTIFACT_DIR_MODE's rule),
//       is idempotent, and refuses a level that is a symlink or not a directory (chosen: DiskArtifacts's
//       rule; <tasks> is trusted, nothing below it is followed).
//   D4  deliverCitations only writes inside `dir`, which must be an exchange dir of `receiver` (one level
//       under `<tasks>/<receiver>/exchange/`, after normalizing: not that dir itself, and not a path that
//       climbs out with '..'), else it throws before anything is copied (chosen).
//   D5  Worktree-relative citations pass unchanged and nothing is copied for them (§4a "Project files are
//       read in the worktree ... fleetd copies nothing").
//   D6  A citation by absolute path under the sender's artifact dir (`<tasks>/<sender>/artifacts`) is
//       copied to `<dir>/<sender>/<its path relative to that artifact dir>` and cited there; every other
//       field (lines, seconds, region, rev, note) and the groups' headers and order are kept (§4a; the
//       layout is chosen, G274: two senders' report.txt never collide).
//   D7  The copy is a regular file of its own (a new inode, never a link) with no write bit, holding the
//       source's bytes at delivery; later changes to the source do not reach it. Delivered again into the
//       same dir, it is the same path, one file, the latest bytes.
//   D8  A citation under the receiver's own artifact dir is left as it is, not copied: that dir is
//       mounted read-write for the receiver (chosen).
//   D9  What cannot be delivered is dropped from its group (a group left empty is dropped) and listed in
//       `undelivered` with a reason containing the path; nothing is written for it: a symlink (even one
//       pointing inside the artifact dir: the copy opens with O_NOFOLLOW), a path through a symlinked
//       directory that leaves the artifact dir, a FIFO (opened non-blocking: delivery never waits on it), a
//       directory, a missing file, a file over maxBytes (default EXCHANGE_MAX_BYTES), and any other absolute
//       path (another task's artifacts, the receiver's worktree, /etc). The validator refused most of these
//       when the sender cited them (§4a Out); delivery is the second line, since the sender's artifact dir
//       stays writable to it (chosen, G274).
//   D10 EXCHANGE_MAX_BYTES >= REPORT_CAP_BYTES, so a test report the runner kept always fits (chosen).
//
// Open: one-off files fleetd writes itself (an integrate conflict diff, store records for a judge, the
// diff between two attempts, earlier handoffs, §7) need a "write this text into the exchange dir and cite
// it" helper; it belongs here when 6c needs it (not pinned).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deliverCitations, ensureExchangeDir, exchangeDir, EXCHANGE_MAX_BYTES } from '../../src/exchange/dirs.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { artifactDir } from '../../src/ports/artifacts.ts';
import { REPORT_CAP_BYTES } from '../../src/runners/run.ts';
import type { Citation, CitationGroup } from '../../src/domain.ts';
import { tmpDir } from '../helpers/tmp.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fleetdDir = path.resolve(here, '../..');

const SENDER = 5;
const OTHER = 6;
const RECEIVER = 9;
const SENTINEL = 'SENTINEL-EXCHANGE-41c2';

interface Fx { root: string; p: Paths; send: string; own: string; other: string; dir: string; wt: string }

async function fx(): Promise<Fx> {
  const root = tmpDir('fleetd-exch-');
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 's.sock') });
  const send = artifactDir(p, SENDER);
  const own = artifactDir(p, RECEIVER);
  const other = artifactDir(p, OTHER);
  for (const d of [send, own, other]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(send, 'logs'));
  fs.writeFileSync(path.join(send, 'report.txt'), `r1\nr2 ${SENTINEL}\nr3\n`);
  fs.writeFileSync(path.join(send, 'logs/qa.log'), 'q1\nq2\n');
  fs.writeFileSync(path.join(other, 'report.txt'), 'other\n');
  fs.writeFileSync(path.join(own, 'mine.txt'), 'mine\n');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, 'a.ts'), 'a\n');
  fs.writeFileSync(path.join(root, 'outside.txt'), `outside ${SENTINEL}\n`);
  const dir = ensureExchangeDir(p, RECEIVER, 31, 1);
  return { root, p, send, own, other, dir, wt };
}

interface Delivery { groups: CitationGroup[]; undelivered: { path: string; reason: string }[] }

const deliver = async (f: Fx, groups: CitationGroup[], over: { sender?: number; maxBytes?: number; dir?: string } = {}): Promise<Delivery> =>
  await deliverCitations({ paths: f.p, dir: over.dir ?? f.dir, receiver: RECEIVER, sender: over.sender ?? SENDER, groups,
    ...(over.maxBytes !== undefined ? { maxBytes: over.maxBytes } : {}) });

const one = (c: Citation, header = 'the report'): CitationGroup[] => [{ header, citations: [c] }];

/** Every file under dir, relative, sorted. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map(String)
    .filter((rel) => !fs.lstatSync(path.join(dir, rel)).isDirectory()).sort();
}

// ---- D1–D3 -----------------------------------------------------------------------------------------

describe('D1–D3: where the dir is and how it is made', () => {
  it('D1: <tasks>/<task>/exchange/<attempt>-<session>, distinct per attempt and per session', () => {
    const p = paths({ stateDir: '/s', configDir: '/c', socket: '/r/s.sock' });
    assert.equal(exchangeDir(p, 12, 31, 1), path.join(p.tasks, '12', 'exchange', '31-1'));
    assert.equal(exchangeDir(p, 12, 31, 2), path.join(p.tasks, '12', 'exchange', '31-2'));
    assert.equal(exchangeDir(p, 12, 40, 1), path.join(p.tasks, '12', 'exchange', '40-1'));
  });

  it('D2: ids are positive safe integers', () => {
    const p = paths({ stateDir: '/s', configDir: '/c', socket: '/r/s.sock' });
    const bad = [0, -1, 1.5, Number.NaN, 2 ** 53, '3' as unknown as number];
    for (const b of bad) {
      assert.throws(() => exchangeDir(p, b, 1, 1), `task ${String(b)}`);
      assert.throws(() => exchangeDir(p, 1, b, 1), `attempt ${String(b)}`);
      assert.throws(() => exchangeDir(p, 1, 1, b), `session ${String(b)}`);
    }
  });

  it('D3: made 0750 whatever the umask, idempotent; a symlinked or non-directory level is refused', () => {
    const root = tmpDir('fleetd-exch-mk-');
    const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 's.sock') });
    const old = process.umask(0o077);
    let dir: string;
    try {
      dir = ensureExchangeDir(p, 12, 31, 1);
    } finally {
      process.umask(old);
    }
    assert.equal(dir, exchangeDir(p, 12, 31, 1));
    for (const d of [dir, path.dirname(dir), path.join(p.tasks, '12')]) {
      assert.ok(fs.lstatSync(d).isDirectory(), d);
      assert.equal(fs.statSync(d).mode & 0o777, 0o750, `${d} mode`);
    }
    fs.writeFileSync(path.join(dir, 'kept.txt'), 'k\n');
    assert.equal(ensureExchangeDir(p, 12, 31, 1), dir, 'idempotent');
    assert.equal(fs.readFileSync(path.join(dir, 'kept.txt'), 'utf8'), 'k\n', 'an existing dir is left as it is');

    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(p.tasks, '13'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(p.tasks, '13', 'exchange'));
    assert.throws(() => ensureExchangeDir(p, 13, 1, 1));
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing made through the link');
    fs.symlinkSync(elsewhere, path.join(p.tasks, '14'));
    assert.throws(() => ensureExchangeDir(p, 14, 1, 1));
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.mkdirSync(path.join(p.tasks, '15'));
    fs.writeFileSync(path.join(p.tasks, '15', 'exchange'), 'a file\n');
    assert.throws(() => ensureExchangeDir(p, 15, 1, 1));
  });
});

// ---- D4–D8 -----------------------------------------------------------------------------------------

describe('D4–D8: delivering a sender\'s citations', () => {
  it('D4: refuses a dir that is not an exchange dir of the receiver, copying nothing', async () => {
    const f = await fx();
    const groups = one({ path: path.join(f.send, 'report.txt') });
    const others = ensureExchangeDir(f.p, OTHER, 2, 1);
    const escaping = `${f.dir}/../../artifacts`;   // under the exchange dir only before normalizing: the receiver's artifact dir
    for (const dir of [f.wt, others, f.own, path.join(f.p.tasks, String(RECEIVER)), path.join(f.p.tasks, String(RECEIVER), 'exchange'), escaping]) {
      await assert.rejects(async () => deliver(f, groups, { dir }), dir);
      assert.deepEqual(filesUnder(dir).filter((x) => x.includes('report')), [], `${dir}: nothing copied`);
    }
  });

  it('D5: worktree-relative citations pass unchanged and nothing is copied', async () => {
    const f = await fx();
    const groups: CitationGroup[] = [{ header: 'the code', citations: [{ path: 'a.ts', lines: [[1, 1]], rev: 'r1', note: 'n' }, { path: 'src/b.ts' }] }];
    const d = await deliver(f, groups);
    assert.deepEqual(d, { groups, undelivered: [] });
    assert.deepEqual(filesUnder(f.dir), []);
  });

  it('D6: an artifact-dir citation of the sender is copied to <dir>/<sender>/<rel> and cited there, all else kept', async () => {
    const f = await fx();
    const groups: CitationGroup[] = [
      { header: 'what failed', citations: [
        { path: path.join(f.send, 'report.txt'), lines: [[2, 3]], rev: 'tree-1', note: 'the failure' },
        { path: 'a.ts', lines: [[1, 1]] },
      ] },
      { header: 'the logs', citations: [{ path: path.join(f.send, 'logs/qa.log'), rev: 'tree-1' }] },
    ];
    const before = structuredClone(groups);
    const d = await deliver(f, groups);
    assert.deepEqual(groups, before, 'the input is not mutated');
    const report = path.join(f.dir, String(SENDER), 'report.txt');
    const qa = path.join(f.dir, String(SENDER), 'logs/qa.log');
    assert.deepEqual(d, { undelivered: [], groups: [
      { header: 'what failed', citations: [
        { path: report, lines: [[2, 3]], rev: 'tree-1', note: 'the failure' },
        { path: 'a.ts', lines: [[1, 1]] },
      ] },
      { header: 'the logs', citations: [{ path: qa, rev: 'tree-1' }] },
    ] });
    assert.deepEqual(filesUnder(f.dir), [`${SENDER}/logs/qa.log`, `${SENDER}/report.txt`]);
    assert.equal(fs.readFileSync(report, 'utf8'), fs.readFileSync(path.join(f.send, 'report.txt'), 'utf8'));
  });

  it('D6: two senders\' files of one name land apart', async () => {
    const f = await fx();
    const a = await deliver(f, one({ path: path.join(f.send, 'report.txt') }));
    const b = await deliver(f, one({ path: path.join(f.other, 'report.txt') }), { sender: OTHER });
    const pa = a.groups[0]!.citations[0]!.path;
    const pb = b.groups[0]!.citations[0]!.path;
    assert.notEqual(pa, pb);
    assert.equal(fs.readFileSync(pb, 'utf8'), 'other\n');
    assert.match(fs.readFileSync(pa, 'utf8'), /^r1\n/);
  });

  it('D7: the copy is its own read-only regular file, a snapshot; redelivery replaces it in place', async () => {
    const f = await fx();
    const src = path.join(f.send, 'report.txt');
    const d = await deliver(f, one({ path: src }));
    const copy = d.groups[0]!.citations[0]!.path;
    const st = fs.lstatSync(copy);
    assert.ok(st.isFile(), 'a regular file, not a link');
    assert.notEqual(st.ino, fs.statSync(src).ino, 'a new inode, never a hard link');
    assert.equal(st.mode & 0o222, 0, 'no write bit');
    fs.writeFileSync(src, 'rewritten by the sender\n');
    assert.match(fs.readFileSync(copy, 'utf8'), /^r1\n/, 'a later change to the source does not reach the copy');
    const again = await deliver(f, one({ path: src }));
    assert.equal(again.groups[0]!.citations[0]!.path, copy, 'the same path');
    assert.equal(fs.readFileSync(copy, 'utf8'), 'rewritten by the sender\n', 'the latest bytes');
    assert.deepEqual(filesUnder(f.dir), [`${SENDER}/report.txt`], 'one file');
  });

  it('D8: the receiver\'s own artifact-dir citation is left as it is', async () => {
    const f = await fx();
    const groups = one({ path: path.join(f.own, 'mine.txt'), lines: [[1, 1]] });
    const d = await deliver(f, groups, { sender: RECEIVER });
    assert.deepEqual(d, { groups, undelivered: [] });
    assert.deepEqual(filesUnder(f.dir), []);
  });
});

// ---- D9 --------------------------------------------------------------------------------------------

describe('D9: what cannot be delivered is dropped and named, and nothing is written for it', () => {
  it('symlinks, a symlinked directory, a directory, a missing file, an over-cap file, and paths outside the sender\'s artifact dir', async () => {
    const f = await fx();
    fs.symlinkSync(path.join(f.root, 'outside.txt'), path.join(f.send, 'out-link.txt'));
    fs.symlinkSync('report.txt', path.join(f.send, 'in-link.txt'));
    fs.symlinkSync(f.root, path.join(f.send, 'up'));
    fs.mkdirSync(path.join(f.send, 'adir'));
    fs.writeFileSync(path.join(f.send, 'big.txt'), 'x'.repeat(101));
    const bad = [
      path.join(f.send, 'out-link.txt'),
      path.join(f.send, 'in-link.txt'),
      path.join(f.send, 'up', 'outside.txt'),
      path.join(f.send, 'adir'),
      path.join(f.send, 'missing.txt'),
      path.join(f.send, 'big.txt'),
      path.join(f.other, 'report.txt'),          // another task's artifacts
      path.join(f.wt, 'a.ts'),                    // the worktree, by absolute path
      path.join(f.root, 'outside.txt'),
      '/etc/hostname',
      `${f.send}/../${OTHER}/artifacts/report.txt`,
    ];
    const good = path.join(f.send, 'report.txt');
    const groups: CitationGroup[] = [
      { header: 'mixed', citations: [{ path: good }, ...bad.slice(0, 5).map((p) => ({ path: p }))] },
      { header: 'all bad', citations: bad.slice(5).map((p) => ({ path: p })) },
      { header: 'code', citations: [{ path: 'a.ts' }] },
    ];
    const d = await deliver(f, groups, { maxBytes: 100 });
    assert.deepEqual(d.groups, [
      { header: 'mixed', citations: [{ path: path.join(f.dir, String(SENDER), 'report.txt') }] },
      { header: 'code', citations: [{ path: 'a.ts' }] },
    ], 'bad citations dropped, an emptied group dropped, order kept');
    assert.deepEqual(d.undelivered.map((u) => u.path), bad);
    for (const u of d.undelivered) {
      assert.equal(typeof u.reason, 'string');
      assert.ok(u.reason.includes(u.path), `reason ${JSON.stringify(u.reason)} names ${u.path}`);
    }
    assert.deepEqual(filesUnder(f.dir), [`${SENDER}/report.txt`], 'nothing written for the bad ones');
    for (const rel of filesUnder(f.dir)) assert.ok(!fs.readFileSync(path.join(f.dir, rel), 'utf8').includes(`outside ${SENTINEL}`));
  });

  it('a FIFO in the sender\'s artifact dir is undelivered at once (never opened blocking)', { timeout: 60_000 }, async () => {
    const f = await fx();
    const fifo = path.join(f.send, 'pipe');
    const mk = await new Promise<number | null>((r) => spawn('mkfifo', [fifo]).on('close', r));
    assert.equal(mk, 0, 'mkfifo');
    // In a child, so an implementation that blocks on the FIFO fails this test instead of hanging the file.
    const mod = pathToFileURL(path.join(fleetdDir, 'src/exchange/dirs.ts')).href;
    const code = `const m = await import(${JSON.stringify(mod)});
      const o = JSON.parse(process.env.FLEETD_EXCH_ARGS);
      const d = await m.deliverCitations({ ...o, paths: o.paths });
      process.stdout.write(JSON.stringify(d));`;
    const args = { paths: f.p, dir: f.dir, receiver: RECEIVER, sender: SENDER,
      groups: one({ path: fifo }).concat(one({ path: path.join(f.send, 'report.txt') }, 'still delivered')) };
    const env: NodeJS.ProcessEnv = { ...process.env, FLEETD_EXCH_ARGS: JSON.stringify(args) };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: fleetdDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (x) => (out += x));
    child.stderr.on('data', (x) => (err += x));
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((r) => child.on('close', (c, s) => r([c, s])));
    clearTimeout(killer);
    assert.equal(signal, null, `delivery returned within 20 s (blocked on the FIFO otherwise): ${err}`);
    assert.equal(status, 0, err);
    const d = JSON.parse(out) as { groups: CitationGroup[]; undelivered: { path: string }[] };
    assert.deepEqual(d.undelivered.map((u) => u.path), [fifo]);
    assert.deepEqual(d.groups.map((g) => g.header), ['still delivered']);
    assert.deepEqual(filesUnder(f.dir), [`${SENDER}/report.txt`]);
  });

  it('D10: the default cap holds any report the runner keeps', () => {
    assert.equal(typeof EXCHANGE_MAX_BYTES, 'number');
    assert.ok(EXCHANGE_MAX_BYTES >= REPORT_CAP_BYTES, `EXCHANGE_MAX_BYTES ${EXCHANGE_MAX_BYTES} < REPORT_CAP_BYTES ${REPORT_CAP_BYTES}`);
  });
});

// ---- 7a implementation review --------------------------------------------------------------------------

describe('7a review: clashes at the destination and a delivery budget', () => {
  it('a file where a directory is needed, or a directory where a file goes, is undelivered, not a throw', async () => {
    const f = await fx();
    fs.writeFileSync(path.join(f.send, 'x'), 'one\n');
    assert.deepEqual((await deliver(f, one({ path: path.join(f.send, 'x') }))).undelivered, []);
    fs.rmSync(path.join(f.send, 'x'));
    fs.mkdirSync(path.join(f.send, 'x'));
    fs.writeFileSync(path.join(f.send, 'x', 'y'), 'two\n');
    const d = await deliver(f, one({ path: path.join(f.send, 'x', 'y') }));
    assert.deepEqual(d.undelivered.map((u) => u.path), [path.join(f.send, 'x', 'y')]);
    assert.ok(d.undelivered[0]!.reason.includes(path.join(f.send, 'x', 'y')));
    assert.deepEqual(d.groups, []);

    fs.mkdirSync(path.join(f.dir, String(SENDER), 'logs', 'qa.log'), { recursive: true });   // a dir where the copy goes
    const e = await deliver(f, one({ path: path.join(f.send, 'logs/qa.log') }));
    assert.deepEqual(e.undelivered.map((u) => u.path), [path.join(f.send, 'logs/qa.log')]);
  });

  it('a budget shared across deliveries: what does not fit is undelivered, and each copy takes its size', async () => {
    const f = await fx();
    fs.writeFileSync(path.join(f.send, 'a.txt'), 'x'.repeat(60));
    fs.writeFileSync(path.join(f.send, 'b.txt'), 'y'.repeat(60));
    const budget = { bytes: 100 };
    const first = await deliverCitations({ paths: f.p, dir: f.dir, receiver: RECEIVER, sender: SENDER, budget,
      groups: [{ header: 'h', citations: [{ path: path.join(f.send, 'a.txt') }, { path: path.join(f.send, 'b.txt') }] }] });
    assert.deepEqual(first.undelivered.map((u) => u.path), [path.join(f.send, 'b.txt')]);
    assert.ok(first.undelivered[0]!.reason.includes(path.join(f.send, 'b.txt')));
    assert.equal(budget.bytes, 40);
    assert.deepEqual(filesUnder(f.dir), [`${SENDER}/a.txt`]);
  });
});


// 3l (the owner's ruling, 2026-11-05): what a sender was handed (its own exchange dirs) is delivered too, and a
// delivered JSON copy (a card list) names the copies of the files delivered with it, not the sender's dirs.
describe('3l: exchange-dir citations and path rewriting in JSON copies', () => {
  it('a citation under the sender\'s exchange dir is copied to <dir>/<sender>-exchange/<rel>; another task\'s is not', async () => {
    const f = await fx();
    const sendEx = ensureExchangeDir(f.p, SENDER, 3, 1);
    fs.mkdirSync(path.join(sendEx, '2'));
    fs.writeFileSync(path.join(sendEx, '2', 'spec.md'), 's1\ns2\n');
    const otherEx = ensureExchangeDir(f.p, OTHER, 4, 1);
    fs.writeFileSync(path.join(otherEx, 'x.md'), 'x\n');
    const d = await deliver(f, [{ header: 'handed', citations: [
      { path: path.join(sendEx, '2', 'spec.md'), lines: [[1, 2]] }, { path: path.join(otherEx, 'x.md') },
    ] }]);
    const copy = path.join(f.dir, `${SENDER}-exchange`, '3-1', '2', 'spec.md');
    assert.deepEqual(d.groups, [{ header: 'handed', citations: [{ path: copy, lines: [[1, 2]] }] }]);
    assert.deepEqual(d.undelivered.map((u) => u.path), [path.join(otherEx, 'x.md')]);
    assert.equal(fs.readFileSync(copy, 'utf8'), 's1\ns2\n');
  });

  it('a delivered card list names the delivered card copies; paths not delivered and the sender\'s own file are untouched', async () => {
    const f = await fx();
    const card = path.join(f.send, 'card-0.md');
    fs.writeFileSync(card, '# card\n');
    const list = [{ input: [{ header: 'Card 0', citations: [{ path: card }] }, { header: 'code', citations: [{ path: 'a.ts' }] }],
      deps: [], other: path.join(f.send, 'not-delivered.md') }];
    fs.writeFileSync(path.join(f.send, 'cards.json'), JSON.stringify(list));
    const d = await deliver(f, [
      { header: 'the list', citations: [{ path: path.join(f.send, 'cards.json') }] },
      { header: 'Card 0', citations: [{ path: card }] },
    ]);
    assert.deepEqual(d.undelivered, []);
    const listCopy = path.join(f.dir, String(SENDER), 'cards.json');
    const got = JSON.parse(fs.readFileSync(listCopy, 'utf8')) as typeof list;
    assert.equal(got[0]!.input[0]!.citations[0]!.path, path.join(f.dir, String(SENDER), 'card-0.md'));
    assert.equal(got[0]!.input[1]!.citations[0]!.path, 'a.ts');
    assert.equal(got[0]!.other, path.join(f.send, 'not-delivered.md'));
    assert.equal(fs.lstatSync(listCopy).mode & 0o777, 0o440, 'still a read-only copy');
    assert.equal(fs.readFileSync(listCopy, 'utf8').split('\n').length, JSON.stringify(list).split('\n').length, 'the layout is kept');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.send, 'cards.json'), 'utf8')), list, 'the sender\'s file is unchanged');
  });

  it('review: a sender artifact at exchange/<rel> and a handed file of the same <rel> land apart', async () => {
    const f = await fx();
    const sendEx = ensureExchangeDir(f.p, SENDER, 1, 1);
    fs.writeFileSync(path.join(sendEx, 'x.json'), '"handed"');
    fs.mkdirSync(path.join(f.send, 'exchange', '1-1'), { recursive: true });
    fs.writeFileSync(path.join(f.send, 'exchange', '1-1', 'x.json'), '"own"');
    const d = await deliver(f, [{ header: 'both', citations: [{ path: path.join(sendEx, 'x.json') }, { path: path.join(f.send, 'exchange', '1-1', 'x.json') }] }]);
    const [a, b] = d.groups[0]!.citations.map((c) => c.path);
    assert.notEqual(a, b);
    assert.equal(fs.readFileSync(a!, 'utf8'), '"handed"');
    assert.equal(fs.readFileSync(b!, 'utf8'), '"own"');
  });
});
