// Sub-item F3 (import): parcel_import on fleetd (STEP-4-PLAN §3 F3, §2.2, G69; DESIGN §3 Parcels:
// "fleetd fetches a bundle into a parcel/<id> branch of a repo the recipient names and copies
// files into the project … work built from a parcel runs on the recipient's account"). Claude
// implements it. Send, list and read are test/socket/parcels.test.ts, whose header states the
// shared seams (ParcelDeps, ParcelGit) and the parcel_items storage contract.
//
// Real git on temp repos; fleetd's git runner (STEP-2-PLAN 2a) is not built, so the handler runs
// git ONLY through deps.git (ParcelGit.run(gitDir, args, { input?, okCodes?, timeoutMs? })). The
// test's port runs real git with GIT_DIR = gitDir under the helper's isolated env and rejects,
// with stderr in the message, on an exit outside okCodes (default [0]), as 2a's git() does.
// Production wires run = (gitDir, args, o) => git(gitEnv(paths, { gitDir }), args, o). `input` is
// a string: write file blobs with `hash-object -w -- <absolute path>`, not stdin.
//
// Seam: src/socket/handlers/parcel-import.ts
//   export function parcelImportCall(deps: ParcelDeps): CallSpec<{ parcel: number; project?: string }, { branch: string }>
//   name 'parcel_import', acting: false (acts for the attachment's account). The git mechanics may
//   live in src/parcels/import.ts (STEP-4-PLAN §1). Wired by main.ts beside parcelCalls.
//
// Pinned (DESIGN and G69 are silent on these; the plain reading, plus the orchestrator's rulings):
// - Body strict { parcel: positive integer, project?: ProjectKey }. project defaults to the
//   attachment's project; neither → 400 naming `project`.
// - Check order, each refusal running NO git and leaving imported_at null: 400 schema; 404 unknown
//   parcel; 403 forbidden_peer when the attachment's account is not the recipient (the sender may
//   read but not import); project: none → 400, not in config → 404, its config account is not the
//   importer → 403 (this is what makes the work run on the recipient's account); 409 conflict when
//   already imported, or when the parcel has no file and no git item (text/links stay in read).
// - One import per parcel: two concurrent imports of one parcel → one 200 and one 409, never 500.
// - The clone is <projectsDir>/<key>; missing → 409 whose message names `fleet project add`. The
//   check is on the filesystem, before any git (no git call for it).
// - Every git call's gitDir is the clone and passes timeoutMs: 60000.
// - Branch refs/heads/parcel/<id> (reply { branch: 'parcel/<id>' }). Its base: with a git item,
//   the bundle's one head (`git bundle list-heads`), fetched with `-c transfer.fsckObjects=true`
//   on the command line (G98), so a tree holding a `.git` entry is refused. A bundle may carry
//   prerequisites the clone has (DESIGN §3's round trip: a branch off the project's target, sent
//   back as `target..branch`). Refused with 409, no parcel/<id> ref left behind, not marked
//   imported: several heads, a head that is a tag (annotated or lightweight: import fetches only
//   refs/heads/*, with --no-tags), prerequisites the clone lacks, a file that is no bundle, an fsck
//   failure, a head that is no commit, a head name holding any of `:*?[\^~`, whitespace or `..`
//   (refused before any fetch: it goes into a refspec), and (with plain files) a bundle tree that
//   already holds `parcel-<id>/`. Without a git
//   item the base is the project's merge.json target branch head in the clone (no merge.json or
//   no such branch: an orphan commit; not tested).
// - Plain files: one commit on top of the base whose tree is the base's plus each file at
//   `parcel-<id>/<name>` (mode 100644, bytes exact; names may hold tabs, spaces, a leading '-');
//   its message names `parcel <id>` and holds none of the note. No files: the branch is the base.
// - The fetch adds nothing else to the clone: no tags, no remote, no config change; the clone's
//   other refs are untouched.
// - Items are read from join(parcelsDir, item.path) (parcel_items.path is relative to parcelsDir;
//   the seeded paths here are not '<id>/…', so nothing may assume that layout).
// - A ref parcel/<id> left by an earlier failed run is overwritten. Success sets imported_at = now
//   (store.parcels.markImported) only after git has succeeded, and resolves the open arrival issue
//   (the recipient's issue with standalone_key 'parcel:<id>'); no such issue, or one the person
//   already resolved (it stays resolved), is not an error.
// - Concurrency: the test port holds the first git call ~50 ms so both requests pass their checks
//   before either runs git; the refused one then runs no git at all (the pair runs exactly as many
//   git calls as one import of a parcel of the same shape).

import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CallSpec } from '../../src/socket/protocol.ts';
import { PEERS, type Reply } from '../helpers/socket-client.ts';
import { T0 } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { bareRepo, commit, scaf, sh, testGitEnv } from '../helpers/git-repo.ts';
import { closeAllHandlerServers, startHandlerServer, type HandlerHarness } from './handler-fakes.ts';

type Factory = (deps: Record<string, unknown>) => CallSpec<any, any>;
let parcelImportCall: Factory;
before(async () => {
  const mod = (await import('../../src/socket/handlers/parcel-import.ts')) as Record<string, unknown>;
  assert.equal(typeof mod.parcelImportCall, 'function', 'parcel-import.ts exports parcelImportCall');
  parcelImportCall = mod.parcelImportCall as Factory;
});

const NESTED = 'github/o/nested';   // the second account's project (harness), target 'trunk' here
const EMPTY = 'github/o/empty';     // the second account's, never cloned

interface GitCall { gitDir: string; args: string[]; timeoutMs: unknown }

const envs: Env[] = [];
afterEach(async () => {
  // Every test: each git call ran on the clone with the pinned timeout (checked after the
  // servers close, so a failed check cannot leave a server holding the process open).
  const done = envs.splice(0);
  await closeAllHandlerServers();
  for (const e of done) {
    for (const c of e.calls) {
      assert.equal(c.gitDir, e.clone, `git ${c.args.join(' ')} ran on the clone`);
      assert.equal(c.timeoutMs, 60_000, `git ${c.args.join(' ')} timeoutMs`);
    }
  }
});

/** The ParcelGit port: real git, GIT_DIR = gitDir, the test's isolated env. */
/** `hold.ms` > 0: the next run waits that long first (one-shot). */
function testGit(calls: GitCall[], cwd: string, hold: { ms: number }) {
  return {
    async run(gitDir: string, args: string[], o: { input?: string; okCodes?: number[]; timeoutMs?: number } = {}): Promise<{ stdout: string; code: number }> {
      calls.push({ gitDir, args: [...args], timeoutMs: o.timeoutMs });
      if (hold.ms > 0) {
        const ms = hold.ms;
        hold.ms = 0;
        await new Promise((res) => setTimeout(res, ms));
      }
      return new Promise((resolve, reject) => {
        const c = spawn('git', args, { cwd, env: { ...testGitEnv(), GIT_DIR: gitDir }, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        c.stdout.on('data', (d) => (stdout += d));
        c.stderr.on('data', (d) => (stderr += d));
        c.on('error', reject);
        c.on('close', (code) => {
          if ((o.okCodes ?? [0]).includes(code ?? -1)) resolve({ stdout, code: code ?? -1 });
          else reject(new Error(`git ${args.join(' ')} exited ${code}: ${stderr}`));
        });
        c.stdin.on('error', () => {});   // EPIPE when git exits before reading stdin
        c.stdin.end(o.input ?? '');
      });
    },
  };
}

interface Env {
  h: HandlerHarness; dir: string; parcelsDir: string; clone: string; trunk: string; main: string; srcDir: string;
  poc: { dir: string; first: string; head: string }; calls: GitCall[]; hold: { ms: number };
  imp(body: Record<string, unknown>, who?: 'second' | 'secondHome' | 'owner'): Promise<Reply>;
}

async function setup(): Promise<Env> {
  const dir = tmpDir('fleetd-parcel-import-');
  const parcelsDir = join(dir, 'parcels');
  const projectsDir = join(dir, 'projects');
  const calls: GitCall[] = [];
  const hold = { ms: 0 };
  // The project's bare clone: main and trunk differ, so the base is visibly merge.json's target.
  const src = scaf(join(dir, 'nested-src'), { files: { 'README.md': 'nested\n', 'src/a.txt': 'a\n' } });
  const main = src.head;
  sh(src.dir, ['checkout', '-q', '-b', 'trunk']);
  const trunk = commit(src.dir, { 'src/b.txt': 'b\n' }, 'trunk work');
  const clone = bareRepo(join(projectsDir, NESTED));
  sh(src.dir, ['push', '-q', clone, 'main', 'trunk']);
  // The sender's proof of concept, unrelated to the project.
  const pocRepo = scaf(join(dir, 'poc'), { files: { 'poc.py': 'print(1)\n' } });
  const head = commit(pocRepo.dir, { 'poc.py': 'print(2)\n' }, 'poc two');
  const h = await startHandlerServer({
    calls: (d) => [parcelImportCall({ store: d.store, config: d.config, parcelsDir, projectsDir, git: testGit(calls, dir, hold) })],
    overlay: {
      projects: { [EMPTY]: { account: 'second' } },
      merge: { [NESTED]: { ...JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/config/basic/projects/local/afward/scratch.merge.json'), 'utf8')), target: 'trunk' } },
    },
  });
  const second = await h.attach({ account: 'second' }, PEERS.second);
  const secondHome = await h.attach({ account: 'second', cwd: join(h.work, 'scratch', 'vendor', 'nested') }, PEERS.second);
  const owner = await h.attach();
  const imp = (body: Record<string, unknown>, who: 'second' | 'secondHome' | 'owner' = 'second') =>
    h.callAs({ second, secondHome, owner }[who], 'parcel_import', body, who === 'owner' ? PEERS.owner : PEERS.second);
  const e: Env = { h, dir, parcelsDir, clone, trunk, main, srcDir: src.dir, poc: { dir: pocRepo.dir, first: pocRepo.head, head }, calls, hold, imp };
  envs.push(e);
  return e;
}

let seedSeq = 0;
/** A parcel row with its item files written under parcelsDir (paths deliberately not '<id>/…'), and its arrival issue. */
function seed(e: Env, o: { sender?: string; recipient?: string; note?: string; files?: Record<string, Buffer>; bundle?: Buffer; text?: string; noIssue?: boolean } = {}): number {
  const sub = `seed-${++seedSeq}`;
  mkdirSync(join(e.parcelsDir, sub), { recursive: true });
  const items: { kind: 'text' | 'file' | 'git'; value?: string; path?: string; bytes?: number }[] = [];
  if (o.text !== undefined) items.push({ kind: 'text', value: o.text });
  Object.entries(o.files ?? {}).forEach(([name, bytes], k) => {
    writeFileSync(join(e.parcelsDir, sub, `f${k}`), bytes);
    items.push({ kind: 'file', value: name, path: `${sub}/f${k}`, bytes: bytes.length });
  });
  if (o.bundle) {
    writeFileSync(join(e.parcelsDir, sub, 'poc.bundle'), o.bundle);
    items.push({ kind: 'git', value: 'poc', path: `${sub}/poc.bundle`, bytes: o.bundle.length });
  }
  const recipient = o.recipient ?? 'second';
  const id = e.h.store.parcels.create({ sender: o.sender ?? 'owner', recipient, note: o.note ?? 'NOTE-SECRET', items });
  if (!o.noIssue) e.h.store.issues.raise({ account: recipient, kind: 'parcel', standalone_key: `parcel:${id}`, title: 'A parcel from owner', text: `parcel ${id}` });
  return id;
}

/** `git bundle create` in `repo` (default the poc) with `revs`; its bytes. */
function bundle(e: Env, revs: string[], repo = e.poc.dir): Buffer {
  const file = join(e.dir, `b-${++seedSeq}.bundle`);
  sh(repo, ['bundle', 'create', '-q', file, ...revs]);
  return readFileSync(file);
}

/** git in `dir` with `input` on stdin; trimmed stdout. */
function gitIn(dir: string, args: string[], input: string): string {
  const r = spawnSync('git', args, { cwd: dir, env: testGitEnv(), input, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A one-commit branch `name` in the poc whose root tree is built by mktree from `entries` (mode type name → sha). */
function pocTree(e: Env, name: string, build: (blob: string, mktree: (lines: string) => string) => string): void {
  const blob = gitIn(e.poc.dir, ['hash-object', '-w', '--stdin'], 'x\n');
  const tree = build(blob, (lines) => gitIn(e.poc.dir, ['mktree'], lines));
  const c = gitIn(e.poc.dir, ['commit-tree', tree, '-m', name], '');
  sh(e.poc.dir, ['update-ref', `refs/heads/${name}`, c]);
}

const git = (e: Env, args: string[]): string => sh(e.dir, ['--git-dir', e.clone, ...args]);
const refOf = (e: Env, ref: string): string | null => {
  const r = spawnSync('git', ['--git-dir', e.clone, 'rev-parse', '-q', '--verify', ref], { env: testGitEnv(), encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
const blob = (e: Env, rev: string): Buffer =>
  spawnSync('git', ['--git-dir', e.clone, 'cat-file', 'blob', rev], { env: testGitEnv() }).stdout;
const refs = (e: Env): string[] => git(e, ['for-each-ref', '--format=%(refname) %(objectname)']).split('\n').filter(Boolean).sort();
const config = (e: Env): string => git(e, ['config', '--local', '--list']);
/** The clone's refs and config are as `before`, plus refs/heads/parcel/<id> at `sha`. */
function assertOnlyParcelRef(e: Env, id: number, sha: string, before: { refs: string[]; config: string }): void {
  assert.deepEqual(refs(e), [...before.refs, `refs/heads/parcel/${id} ${sha}`].sort(), 'only the parcel ref is new');
  assert.equal(config(e), before.config, 'no remote, no config change');
}
const snapshot = (e: Env): { refs: string[]; config: string } => ({ refs: refs(e), config: config(e) });
const issueState = (e: Env, id: number): string | undefined =>
  (e.h.store.db.prepare("SELECT state FROM issues WHERE standalone_key = ?").get(`parcel:${id}`) as { state: string } | undefined)?.state;

function ok(r: Reply): any {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json?.ok, true, r.text);
  return r.json.data;
}

function refused(r: Reply, status: number, code: string, what = ''): void {
  assert.equal(r.status, status, `${what}: ${r.text}`);
  assert.equal(r.json?.error?.code, code, `${what}: ${r.text}`);
}

const BIN = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

describe('parcel_import', () => {
  it('is registered as parcel_import, not acting', async () => {
    const e = await setup();
    const spec = parcelImportCall({ store: e.h.store, config: () => e.h.cfg, parcelsDir: e.parcelsDir, projectsDir: '/x', git: {} });
    assert.deepEqual([spec.name, spec.acting], ['parcel_import', false]);
  });

  it("fetches a git item's bundle into refs/heads/parcel/<id>, adds nothing else, marks it imported and resolves its issue", async () => {
    const e = await setup();
    sh(e.poc.dir, ['tag', 'v1']);
    const id = seed(e, { bundle: bundle(e, ['main']) });
    const before = snapshot(e);
    e.h.clock.advance(7000);
    assert.equal(ok(await e.imp({ parcel: id, project: NESTED })).branch, `parcel/${id}`);
    assertOnlyParcelRef(e, id, e.poc.head, before);
    assert.equal(e.h.store.parcels.get(id)!.imported_at, T0 + 7000);
    assert.equal(issueState(e, id), 'resolved');
    assert.ok(e.calls.length > 0);
  });

  it('imports a parcel whose arrival issue the person already resolved; it stays resolved', async () => {
    const e = await setup();
    const id = seed(e, { bundle: bundle(e, ['main']) });
    const issue = (e.h.store.db.prepare('SELECT id FROM issues WHERE standalone_key = ?').get(`parcel:${id}`) as { id: number }).id;
    e.h.clock.advance(1000);
    e.h.store.issues.resolve(issue);
    e.h.clock.advance(1000);
    ok(await e.imp({ parcel: id, project: NESTED }));
    const row = e.h.store.issues.get(issue)!;
    assert.deepEqual([row.state, row.resolved_at], ['resolved', T0 + 1000]);
    assert.equal(e.h.store.parcels.get(id)!.imported_at, T0 + 2000);
  });

  it("takes a bundle with prerequisites the clone has (a branch off the target sent back)", async () => {
    const e = await setup();
    sh(e.srcDir, ['checkout', '-q', '-b', 'review', 'trunk']);
    const review = commit(e.srcDir, { 'src/c.txt': 'reviewed\n' }, 'review');
    const id = seed(e, { bundle: bundle(e, ['trunk..review'], e.srcDir) });
    const before = snapshot(e);
    ok(await e.imp({ parcel: id, project: NESTED }));
    assertOnlyParcelRef(e, id, review, before);
    assert.equal(git(e, ['rev-parse', `refs/heads/parcel/${id}^`]), e.trunk);
  });

  it("commits plain files under parcel-<id>/ on top of the project's target head", async () => {
    const e = await setup();
    const names = ['notes.md', 'blob.bin', 'tab\there.txt', 'with space.md', '-rf'];
    const bodies = [Buffer.from('# notes\n'), BIN, Buffer.from('tab\n'), Buffer.from('space\n'), Buffer.from('dash\n')];
    const id = seed(e, { files: Object.fromEntries(names.map((n, i) => [n, bodies[i]!])), text: 'not imported', noIssue: true });
    const before = snapshot(e);
    ok(await e.imp({ parcel: id }, 'secondHome'));   // project: the chat's; no arrival issue is fine
    const b = `refs/heads/parcel/${id}`;
    assertOnlyParcelRef(e, id, git(e, ['rev-parse', b]), before);
    assert.equal(git(e, ['rev-parse', `${b}^`]), e.trunk, "parent is merge.json's target (trunk), not main");
    assert.equal(refOf(e, `${b}^2`), null, 'one parent');
    assert.deepEqual(git(e, ['ls-tree', '-r', '-z', '--name-only', b]).split('\0').filter(Boolean).sort(),
      ['README.md', ...names.map((n) => `parcel-${id}/${n}`), 'src/a.txt', 'src/b.txt'].sort());
    assert.match(git(e, ['ls-tree', b, `parcel-${id}/blob.bin`]), /^100644 blob /);
    names.forEach((n, i) => assert.deepEqual(blob(e, `${b}:parcel-${id}/${n}`), bodies[i], n));
    const msg = git(e, ['log', '-1', '--format=%B', b]);
    assert.match(msg, new RegExp(`parcel ${id}\\b`));
    assert.ok(!msg.includes('NOTE-SECRET'), 'the note stays out of the commit');
  });

  it("with a bundle and files, the files commit sits on the bundle's head", async () => {
    const e = await setup();
    const id = seed(e, { bundle: bundle(e, ['main']), files: { 'spec.txt': Buffer.from('do it\n') } });
    const before = snapshot(e);
    ok(await e.imp({ parcel: id, project: NESTED }));
    const b = `refs/heads/parcel/${id}`;
    assertOnlyParcelRef(e, id, git(e, ['rev-parse', b]), before);
    assert.equal(git(e, ['rev-parse', `${b}^`]), e.poc.head);
    assert.deepEqual(git(e, ['ls-tree', '-r', '--name-only', b]).split('\n').sort(), [`parcel-${id}/spec.txt`, 'poc.py']);
  });

  it('refuses, running no git and importing nothing: schema, unknown, sender, project, state', async () => {
    const e = await setup();
    const id = seed(e, { files: { 'a.txt': Buffer.from('a') } });
    const textOnly = seed(e, { text: 'just words' });
    const done = seed(e, { files: { 'a.txt': Buffer.from('a') } });
    e.h.store.parcels.markImported(done);
    const cases: [string, Reply, number, string][] = [
      ['parcel 0', await e.imp({ parcel: 0, project: NESTED }), 400, 'bad_request'],
      ['unknown key', await e.imp({ parcel: id, project: NESTED, branch: 'x' }), 400, 'bad_request'],
      ['unknown parcel', await e.imp({ parcel: id + 99, project: NESTED }), 404, 'not_found'],
      ['the sender', await e.imp({ parcel: id, project: NESTED }, 'owner'), 403, 'forbidden_peer'],
      ['no project', await e.imp({ parcel: id }), 400, 'bad_request'],
      ['unknown project', await e.imp({ parcel: id, project: 'local/x/unknown' }), 404, 'not_found'],
      ["the owner's project", await e.imp({ parcel: id, project: 'local/afward/scratch' }), 403, 'forbidden_peer'],
      ['already imported', await e.imp({ parcel: done, project: NESTED }), 409, 'conflict'],
      ['nothing to import', await e.imp({ parcel: textOnly, project: NESTED }), 409, 'conflict'],
    ];
    for (const [what, r, status, code] of cases) refused(r, status, code, what);
    assert.match(cases[4]![1].json.error.message, /project/);
    assert.deepEqual(e.calls, [], 'no git');
    for (const p of [id, textOnly]) {
      assert.equal(e.h.store.parcels.get(p)!.imported_at, null);
      assert.equal(issueState(e, p), 'open', 'a refusal leaves the arrival issue open');
    }
    assert.equal(e.h.store.parcels.get(done)!.imported_at, T0);
    assert.equal(refOf(e, `refs/heads/parcel/${id}`), null);
  });

  it('a project with no clone is a 409 naming fleet project add', async () => {
    const e = await setup();
    const id = seed(e, { files: { 'a.txt': Buffer.from('a') } });
    const r = await e.imp({ parcel: id, project: EMPTY });
    refused(r, 409, 'conflict');
    assert.match(r.json.error.message, /fleet project add/);
    assert.deepEqual(e.calls, [], 'the clone check runs no git');
    assert.equal(e.h.store.parcels.get(id)!.imported_at, null);
  });

  it('a bundle it must not take is a 409 that leaves no ref and imports nothing', async () => {
    const e = await setup();
    sh(e.poc.dir, ['branch', 'other', e.poc.first]);
    sh(e.poc.dir, ['tag', '-a', '-m', 'annotated', 'v1']);
    sh(e.poc.dir, ['tag', 'v1-light']);
    pocTree(e, 'hostile', (b, mk) => mk(`040000 tree ${mk(`100644 blob ${b}\tconfig\n`)}\t.git\n100644 blob ${b}\tok.txt\n`));
    // The next parcel's id is predictable in a fresh store: its bundle's tree already holds parcel-<id>/.
    const nextId = Number((e.h.store.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM parcels').get() as { n: number }).n);
    pocTree(e, 'squatter', (b, mk) => mk(`040000 tree ${mk(`100644 blob ${b}\tspec.txt\n`)}\tparcel-${nextId}\n`));
    const spec = { 'spec.txt': Buffer.from('a') };
    // Prerequisite X and its child Y exist only here (no other row's bundle carries X), so no
    // object a refused row may have left in the clone can satisfy the prerequisite.
    const xTree = gitIn(e.poc.dir, ['mktree'], `100644 blob ${gitIn(e.poc.dir, ['hash-object', '-w', '--stdin'], 'prereq only\n')}\tx.txt\n`);
    const x = gitIn(e.poc.dir, ['commit-tree', xTree, '-m', 'X'], '');
    sh(e.poc.dir, ['update-ref', 'refs/heads/prereq', gitIn(e.poc.dir, ['commit-tree', xTree, '-p', x, '-m', 'Y'], '')]);
    const bad: [string, Buffer, Record<string, Buffer>?][] = [
      ['parcel-<id>/ already in the tree', bundle(e, ['squatter']), spec],
      ['several heads', bundle(e, ['main', 'other']), spec],
      ['an annotated tag head', bundle(e, ['v1'])],
      ['a lightweight tag head', bundle(e, ['v1-light'])],
      ['a branch plus a tag', bundle(e, ['main', 'v1'])],
      ['missing prerequisites', bundle(e, [`${x}..prereq`]), spec],
      ['not a bundle', Buffer.from('hello, not a bundle\n'), spec],
      // Bundle only, no files: nothing but the fetch's fsck may catch it. This row must stay the
      // clone's only source of the hostile objects: a fetch skips fsck for objects the clone has.
      ['a .git entry (fsck)', bundle(e, ['hostile'])],
    ];
    const before = snapshot(e);
    for (const [what, b, files] of bad) {
      const id = seed(e, { bundle: b, files });
      if (what.startsWith('parcel-')) assert.equal(id, nextId);
      refused(await e.imp({ parcel: id, project: NESTED }), 409, 'conflict', what);
      assert.deepEqual(snapshot(e), before, `${what}: refs and config unchanged`);
      assert.equal(e.h.store.parcels.get(id)!.imported_at, null, `${what}: not imported`);
      assert.equal(issueState(e, id), 'open', `${what}: issue still open`);
    }
  });

  it("a bundle whose head is no usable branch name, or no commit, is a 409 (crafted headers)", async () => {
    const e = await setup();
    /** `b` with its one head line renamed to `ref` (the header is text up to the first blank line). */
    const rehead = (b: Buffer, ref: string): Buffer => {
      const end = b.indexOf('\n\n');
      const lines = b.subarray(0, end).toString('utf8').split('\n');
      lines[1] = `${lines[1]!.split(' ')[0]} ${ref}`;
      return Buffer.concat([Buffer.from(lines.join('\n')), b.subarray(end)]);
    };
    const main = bundle(e, ['main']);
    sh(e.poc.dir, ['tag', 'tree-tag', `${e.poc.head}^{tree}`]);
    const before = snapshot(e);
    // A head that would widen or redirect the fetch's refspec is refused before any fetch.
    for (const ref of ['refs/heads/x:refs/heads/evil', 'refs/heads/a..b', 'refs/heads/*', 'refs/heads/a b', 'refs/heads/a~1']) {
      const id = seed(e, { bundle: rehead(main, ref) });
      const from = e.calls.length;
      refused(await e.imp({ parcel: id, project: NESTED }), 409, 'conflict', ref);
      assert.ok(!e.calls.slice(from).some((c) => c.args.includes('fetch')), `${ref}: no fetch`);
      assert.deepEqual(snapshot(e), before, `${ref}: refs and config unchanged`);
      assert.equal(e.h.store.parcels.get(id)!.imported_at, null, `${ref}: not imported`);
    }
    // A branch head that is a tree, not a commit.
    const id = seed(e, { bundle: rehead(bundle(e, ['tree-tag']), 'refs/heads/tree') });
    refused(await e.imp({ parcel: id, project: NESTED }), 409, 'conflict', 'a tree head');
    assert.deepEqual(snapshot(e), before, 'a tree head: refs and config unchanged');
    assert.equal(e.h.store.parcels.get(id)!.imported_at, null, 'a tree head: not imported');
  });

  it('overwrites a parcel/<id> ref left by an earlier failed run; a second import is a 409', async () => {
    const e = await setup();
    const id = seed(e, { bundle: bundle(e, ['main']) });
    const before = snapshot(e);
    git(e, ['update-ref', `refs/heads/parcel/${id}`, e.main]);
    ok(await e.imp({ parcel: id, project: NESTED }));
    assertOnlyParcelRef(e, id, e.poc.head, before);
    const n = e.calls.length;
    refused(await e.imp({ parcel: id, project: NESTED }), 409, 'conflict', 'again');
    assert.equal(e.calls.length, n, 'no git for the refusal');
    assert.equal(refOf(e, `refs/heads/parcel/${id}`), e.poc.head);
  });

  it('two concurrent imports of one parcel: one 200, one 409, never a 500', async () => {
    const e = await setup();
    const shape = () => seed(e, { bundle: bundle(e, ['main']), files: { 'spec.txt': Buffer.from('do it\n') } });
    ok(await e.imp({ parcel: shape(), project: NESTED }));   // one import alone: its git call count
    const solo = e.calls.length;
    const id = shape();
    const before = snapshot(e);
    e.hold.ms = 50;   // the first git call waits, so both requests pass their checks first
    const rs = await Promise.all([e.imp({ parcel: id, project: NESTED }), e.imp({ parcel: id, project: NESTED })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409], rs.map((r) => r.text).join(' | '));
    assert.equal(e.calls.length - solo, solo, 'the refused request ran no git');
    const b = `refs/heads/parcel/${id}`;
    assertOnlyParcelRef(e, id, git(e, ['rev-parse', b]), before);
    assert.equal(git(e, ['rev-parse', `${b}^`]), e.poc.head);
    assert.notEqual(e.h.store.parcels.get(id)!.imported_at, null);
  });
});
