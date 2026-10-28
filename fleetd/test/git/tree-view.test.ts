// 7a: the git-backed TreeView (STEP-2-PLAN §2.3 `gitTreeView`, §3 7a; DESIGN §4a Citations "Out", "No
// translation"; §4 Commits and snapshots; G43 as amended by G98; BUILD-STATUS G162–G166, G194).
//
// Seams (src/git/tree-view.ts, new):
//   export interface TreeViewOptions {
//     revs?: string[];      // trees blobAt answers for besides `rev` (the citations' pinned revs)
//     paths?: string[];     // count lines for these paths only (as cited; normalized like lookups)
//     capBytes?: number;    // default TREE_VIEW_CAP_BYTES
//   }
//   export const TREE_VIEW_CAP_BYTES: number;
//   export function gitTreeView(e: GitEnv, rev: string, o?: TreeViewOptions): Promise<TreeView>;
//   export function treeAtCall(d: TreeDeps, task: TaskId, o?: TreeViewOptions): Promise<TreeView>;
//   export function gateTree(d: TreeDeps): (ref: AttemptRef, call: ToolCall) => Promise<TreeView>;
//     // = treeAtCall(d, ref.task, { paths: the call's cited worktree-relative paths })
//   type TreeDeps = { store: Store; snapshots: Pick<Snapshots, 'treeHash'>; worktrees: Pick<Worktrees, 'envFor'> }
// src/policy/citations.ts: TreeView gains `hasRev?(rev: string): boolean` (G272, below); gitTreeView sets it.
// src/main.ts: NO_TREE goes and the gate is built with `tree: gateTree(...)` (T12, a source check: main.ts
// has no test of its own). gate.ts: GateDeps.tree becomes `(ref, call) => TreeView | Promise<TreeView>`, awaited
// before validating (test/policy/gate.test.ts, G270), so the sync trees of the older gate tests still pass.
// src/git/run.ts: DEPTH_CONFIG gains `gc.auto=0` (G272, ruled; fleetd runs gc itself in 6d's cleanup).
//
// §2.3 sketches gitTreeView as synchronous. It cannot be: TreeView's methods are synchronous (the step 1
// validator calls them inline), and every git fleetd runs goes through run.ts's async git(), which lists
// the config first (G98). So the factory is async and eager (G270): it loads each tree's listing and the
// line counts it needs through git(), and the view it returns answers from memory, spawning nothing.
//
// Rules pinned here (the source, or "chosen" where the plan is silent):
//   T1  Step 1's test/policy/citations.test.ts runs unchanged against this view as well as against the fs
//       helper (plan §3 7a). Its case table is not exportable (a module-private fixture, describe blocks
//       that run on import), so it is reused by redirecting that file's one import of
//       `../helpers/tree-view.ts` to tree-view-bridge/fs-shaped.ts (hook.mjs) in a child node. The bridge
//       writes each fixture dir as a tree (temporary index, write-tree, no ref) and answers every call from
//       gitTreeView over it. The fs run is that file's own run in `npm test`.
//   T2  blob(path) is git's blob id at `rev` (the fs helper's blobId for the same bytes); lineCount counts
//       git-style ("a\nb\n" 2, "a\nb" 2, "" 0), as citations.ts's countLines (chosen: parity).
//   T3  `rev` may be a tree or a commit id and view.rev is exactly the string given. A rev that names no
//       tree (unknown, a blob, a leading '-') rejects; nothing runs with it as an option (chosen).
//   T4  Only regular blobs (100644, 100755) are in the view. A symlink (120000), a gitlink (160000) and a
//       directory are absent: blob and lineCount null (chosen: parity with the fs helper, which skips
//       symlinks; a symlink's target may lie outside the worktree, and the receiver reads the worktree).
//       A FIFO never reaches a tree (git's add skips it), so it is absent too.
//   T5  Binary = a NUL in the first 8000 bytes (git's check, citations.ts's countLines): blob is the id,
//       lineCount null, so it can be cited whole but not by lines. "null for absent or binary" in §3 7a is
//       read as lineCount's rule; blob is null only for absent (the validator's presence test is blob).
//   T6  Huge files (chosen, G271): sizes come from the tree listing, so blob never reads content; lines are
//       counted only for a blob of at most capBytes; over it lineCount is null (citable whole only).
//       TREE_VIEW_CAP_BYTES is at least 2 MiB (16 MiB proposed, ARTIFACT_MAX_BYTES's value).
//   T7  Paths are looked up as the fs helper's key(): '', '.', '..', a path escaping by '..', an absolute
//       path → null; './a', 'a//b', 'x/../a' normalize. Names are exact bytes as UTF-8 (listing with -z):
//       a newline, tab, quote or non-ASCII name is found by its exact name, and a path holding a newline
//       never answers for another file.
//   T8  blobAt(r, p) answers for r ∈ {rev, ...o.revs} only, null for any other rev (even a real tree), an
//       absent path or an absolute path. A rev in o.revs that names no tree (pruned) is skipped, never a
//       rejection (chosen; the pinned revs are unreferenced trees, G272).
//   T9  o.paths: lines are counted for those paths only; lineCount of any other is null; blob answers for
//       every path regardless.
//   T10 Every git through run.ts's git() under the GitEnv given (DEPTH_CONFIG leads, G98's listing before
//       each command, GIT_DIR the env's); the number of git commands does not grow with the number of
//       files; once the factory resolves, the view's methods run no git at all.
//   T11 The tree at a result-tool call (§4a Out, plan §3 7a): treeAtCall is gitTreeView over
//       snapshots.treeHash(<the task's root>), the tree buildTree writes (write-tree, no ref). So an
//       untracked file the worker just wrote is in it and in no view at the branch head; what buildTree
//       leaves out (ignored by the head's .gitignore, G162; TOOL_DIRS, G194; symlinks per T4) is absent;
//       no ref, branch, HEAD or worker index moves; the validator pins rev to that tree; a later call is a
//       new tree, and the earlier view keeps answering for its own. A tracked file the worker deleted is
//       absent from it.
//   T12 gateTree(d)(ref, call) is treeAtCall for ref.task with o.paths = the call's cited relative paths
//       (input.citations' groups; absolute artifact-dir paths are not tree paths), so the gate's validator
//       gets line counts for exactly what is cited. main.ts builds the gate with it; NO_TREE is gone.
//   T13 A pinned rev that is gone (G272, ruled): the trees pinned at calls have no ref, so a prune can take
//       them. git never auto-gcs under fleetd (`gc.auto=0` in DEPTH_CONFIG); a view's hasRev(r) is true for
//       rev and each o.revs entry it loaded, false for any other; manifest() marks a citation whose rev the
//       view does not have "rev gone" (never "changed since cited", never dropped). A view without hasRev
//       (the fs helper) marks nothing, so step 1's manifest cases are unchanged.
//
// Open: non-UTF-8 names (left out of gate trees by 2c, so not citable; not pinned here); audio/image
// probing (G26, later).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CAT_FILE_BATCH_BYTES, gateTree, gitTreeView, treeAtCall, TREE_VIEW_CAP_BYTES } from '../../src/git/tree-view.ts';
import { GitSnapshots } from '../../src/git/snapshots.ts';
import { GitWorktrees } from '../../src/git/worktrees.ts';
import { DEPTH_CONFIG, git, type GitEnv } from '../../src/git/run.ts';
import { ensureGitconfig, gitEnv } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { AttemptRef } from '../../src/policy/gate.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { fleetClone, gitTry, scaf, sh } from '../helpers/git-repo.ts';
import { blobId, countLines, fsTreeView } from '../helpers/tree-view.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fleetdDir = path.resolve(here, '../..');

// ---- fixtures --------------------------------------------------------------------------------------

type Body = string | Buffer | { symlink: string };

interface Repo { root: string; dir: string; gitDir: string; p: Paths; e: () => GitEnv; head: string; tree: string }

function testPaths(root: string): Paths {
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 's.sock') });
  ensureGitconfig(p);
  return p;
}

function writeAll(dir: string, files: Record<string, Body | null>): void {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    if (body === null) { fs.rmSync(f, { recursive: true, force: true }); continue; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (typeof body === 'object' && !Buffer.isBuffer(body)) fs.symlinkSync(body.symlink, f);
    else fs.writeFileSync(f, body);
  }
}

/** A repo at `<tmp>/src` holding README.md plus `files`, committed; `staged` runs after `add -A`, before the commit. */
function repo(files: Record<string, Body>, staged?: (r: { dir: string; head: string }) => void): Repo {
  const root = tmpDir('fleetd-tv-');
  const p = testPaths(root);
  const s = scaf(path.join(root, 'src'), { files: { 'README.md': 'hello\n' } });
  return { root, p, ...s, ...recommit(s.dir, files, staged), e: () => gitEnv(p, { gitDir: s.gitDir }) };
}

function recommit(dir: string, files: Record<string, Body | null>, staged?: (r: { dir: string; head: string }) => void): { head: string; tree: string } {
  const before = sh(dir, ['rev-parse', 'HEAD']);
  writeAll(dir, files);
  sh(dir, ['add', '-A']);
  staged?.({ dir, head: before });
  sh(dir, ['commit', '-q', '--allow-empty', '-m', 'files']);
  return { head: sh(dir, ['rev-parse', 'HEAD']), tree: sh(dir, ['rev-parse', 'HEAD^{tree}']) };
}

const gitBlob = (r: { dir: string }, rev: string, p: string): string => sh(r.dir, ['rev-parse', `${rev}:${p}`]);

/** A `git` first on PATH that logs argv (base64 per arg) and GIT_DIR while armed. Build the GitEnv after it. */
function gitShim(root: string) {
  const dir = path.join(root, 'shim');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'git'), ['#!/bin/sh', `d='${dir}'`, 'if [ -e "$d/armed" ]; then',
    '  l=""; for a in "$@"; do l="$l$(printf \'%s\' "$a" | base64 -w0) "; done',
    '  printf \'%s\\t%s\\n\' "$l" "$(printf \'%s\' "${GIT_DIR-__unset__}" | base64 -w0)" >> "$d/log"', 'fi',
    'exec /usr/bin/git "$@"', ''].join('\n'), { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = `${dir}:${old ?? '/usr/bin:/bin'}`;
  const dec = (s: string) => Buffer.from(s, 'base64').toString('utf8');
  return {
    arm: () => fs.writeFileSync(path.join(dir, 'armed'), ''),
    disarm: (): { args: string[]; gitDir: string }[] => {
      fs.rmSync(path.join(dir, 'armed'));
      const log = path.join(dir, 'log');
      const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      fs.rmSync(log, { force: true });
      return text.split('\n').filter(Boolean).map((l) => {
        const [a = '', g = ''] = l.split('\t');
        return { args: a.split(' ').filter(Boolean).map(dec), gitDir: dec(g) };
      });
    },
    restore: () => { if (old === undefined) delete process.env.PATH; else process.env.PATH = old; },
  };
}

const DEPTH = DEPTH_CONFIG.flatMap((kv) => ['-c', kv]);
const LISTING = 'config --show-origin --list -z';

/** The non-listing commands, after asserting each ran through run.ts under `e`. */
function throughGit(calls: { args: string[]; gitDir: string }[], e: GitEnv): string[] {
  const cmds: string[] = [];
  let listed = 0;
  for (const c of calls) {
    assert.deepEqual(c.args.slice(0, DEPTH.length), DEPTH, `run.ts's -c set leads: ${c.args.join(' ')}`);
    assert.equal(c.gitDir, e.gitDir, 'GIT_DIR is the env\'s');
    const rest = c.args.slice(DEPTH.length).join(' ');
    if (rest === LISTING) { listed++; continue; }
    assert.ok(listed > 0, `G98's listing ran before: ${rest}`);
    listed--;
    cmds.push(rest);
  }
  return cmds;
}

// ---- T1 --------------------------------------------------------------------------------------------

describe('T1: step 1\'s citation cases, unchanged, against the git view', { timeout: 300_000 }, () => {
  it('test/policy/citations.test.ts passes with its tree helper answered by gitTreeView', async () => {
    const root = tmpDir('fleetd-tv-t1-');
    const log = path.join(root, 'views.log');
    const hook = pathToFileURL(path.join(here, 'tree-view-bridge/hook.mjs')).href;
    const adapter = pathToFileURL(path.join(here, 'tree-view-bridge/fs-shaped.ts')).href;
    const register = `import{register}from'node:module';register(${JSON.stringify(hook)},{data:{adapter:${JSON.stringify(adapter)}}});`;
    const args = ['--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(register)}`,
      '--test-reporter=tap', path.join(fleetdDir, 'test/policy/citations.test.ts')];
    const env: NodeJS.ProcessEnv = { ...process.env, FLEETD_TV_BRIDGE_LOG: log };
    delete env.NODE_TEST_CONTEXT;   // the runner's own: with it the child reports in the runner's binary form
    const child = spawn(process.execPath, args, { cwd: fleetdDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    assert.equal(code, 0, `citations.test.ts under the git view:\n${out.slice(-6000)}`);
    const pass = Number(/^# pass (\d+)$/m.exec(out)?.[1] ?? 0);
    const tests = Number(/^# tests (\d+)$/m.exec(out)?.[1] ?? -1);
    assert.match(out, /^# fail 0$/m, out.slice(-3000));
    assert.ok(pass > 0 && pass === tests, `every one of step 1's cases ran and passed (pass ${pass} of ${tests}):\n${out.slice(-3000)}`);
    const views = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    assert.ok(views.length >= pass, `every case's tree came from the git view (${views.length} views for ${pass} cases)`);
  });
});

// ---- T2–T9 -----------------------------------------------------------------------------------------

describe('gitTreeView: what it answers', { timeout: 60_000 }, () => {
  it('T2: blob is git\'s blob id at rev (the fs helper\'s id); lineCount counts git-style', async () => {
    const files = { 'src/a.ts': 'one\ntwo\nthree\n', 'lc/two-nl.txt': 'a\nb\n', 'lc/two.txt': 'a\nb', 'lc/empty.txt': '', 'lc/nl.txt': '\n' };
    const r = repo(files);
    const v = await gitTreeView(r.e(), r.head);
    for (const [p, body] of Object.entries(files)) {
      assert.equal(v.blob(p), gitBlob(r, r.head, p), p);
      assert.equal(v.blob(p), blobId(Buffer.from(body)), `${p}: the fs helper's id`);
      assert.equal(v.lineCount(p), countLines(Buffer.from(body)), p);
    }
    assert.deepEqual(['src/a.ts', 'lc/two-nl.txt', 'lc/two.txt', 'lc/empty.txt', 'lc/nl.txt'].map((p) => v.lineCount(p)), [3, 2, 2, 0, 1]);
    assert.equal(v.blob('src/nope.ts'), null);
    assert.equal(v.lineCount('src/nope.ts'), null);
  });

  it('T3: a commit or a tree id; view.rev is the string given; a rev naming no tree rejects', async () => {
    const r = repo({ 'src/a.ts': 'x\n' });
    for (const rev of [r.head, r.tree]) {
      const v = await gitTreeView(r.e(), rev);
      assert.equal(v.rev, rev);
      assert.equal(v.blob('src/a.ts'), gitBlob(r, r.head, 'src/a.ts'));
    }
    const blob = gitBlob(r, r.head, 'src/a.ts');
    const out = path.join(r.root, 'planted-output');
    for (const bad of ['0'.repeat(40), 'not-a-rev', blob, `--output=${out}`, '']) {
      await assert.rejects(gitTreeView(r.e(), bad), `rev ${JSON.stringify(bad)} rejects`);
    }
    assert.equal(fs.existsSync(out), false, 'a leading-dash rev is never an option');
  });

  it('T4: only regular blobs: a symlink, a gitlink and a directory are absent; an executable file is present', async () => {
    const r = repo({
      'src/a.ts': 'a\n', 'bin/run.sh': '#!/bin/sh\necho hi\n',
      'link.txt': { symlink: 'src/a.ts' }, 'out-link': { symlink: '/etc/passwd' }, 'dir-link': { symlink: 'src' },
    }, ({ dir, head }) => {
      sh(dir, ['update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`]);
      sh(dir, ['update-index', '--chmod=+x', 'bin/run.sh']);
    });
    const t = { head: r.head };
    assert.match(sh(r.dir, ['ls-tree', t.head, 'bin/run.sh']), /^100755 /, 'control: the exec bit is in the tree');
    assert.match(sh(r.dir, ['ls-tree', t.head, 'link.txt']), /^120000 /, 'control: git holds the symlink as a blob');
    assert.match(sh(r.dir, ['ls-tree', t.head, 'vendor/lib']), /^160000 /, 'control: the gitlink is in the tree');
    const v = await gitTreeView(r.e(), t.head);
    assert.equal(v.lineCount('bin/run.sh'), 2);
    for (const p of ['link.txt', 'out-link', 'dir-link', 'dir-link/a.ts', 'vendor/lib', 'vendor', 'src', 'bin']) {
      assert.equal(v.blob(p), null, `${p}: absent`);
      assert.equal(v.lineCount(p), null, `${p}: absent`);
    }
  });

  it('T5: binary is a NUL in the first 8000 bytes: present, not countable; a later NUL is still text', async () => {
    const early = Buffer.concat([Buffer.from('PNG\n'), Buffer.from([0]), Buffer.from('\nrest\n')]);
    const late = Buffer.concat([Buffer.from('x'.repeat(8000)), Buffer.from([0]), Buffer.from('\n')]);
    const edge = Buffer.concat([Buffer.from('x'.repeat(7999)), Buffer.from([0]), Buffer.from('\n')]);
    const r = repo({ 'media/pic.png': early, 'data/late.bin': late, 'data/edge.bin': edge });
    const v = await gitTreeView(r.e(), r.head);
    assert.equal(v.blob('media/pic.png'), blobId(early));
    assert.equal(v.lineCount('media/pic.png'), null);
    assert.equal(v.lineCount('data/edge.bin'), null, 'a NUL at byte 8000 (index 7999) is inside the window');
    assert.equal(v.lineCount('data/late.bin'), 1, 'a NUL at index 8000 is past git\'s window');
    for (const [p, b] of [['media/pic.png', early], ['data/late.bin', late], ['data/edge.bin', edge]] as const) {
      assert.equal(v.lineCount(p), countLines(b), `${p}: citations.ts's rule`);
    }
  });

  it('T6: over capBytes a blob is present and not counted; at the cap it is counted; the default counts 2 MiB', async () => {
    const big = 'x\n'.repeat(1024 * 1024);
    const r = repo({ 'cap/ten.txt': '123456789\n', 'cap/eleven.txt': '123456789a\n', 'big.txt': big });
    const capped = await gitTreeView(r.e(), r.head, { capBytes: 10 });
    assert.equal(capped.lineCount('cap/ten.txt'), 1, 'exactly capBytes is counted');
    assert.equal(capped.lineCount('cap/eleven.txt'), null, 'over capBytes is not');
    assert.equal(capped.blob('cap/eleven.txt'), gitBlob(r, r.head, 'cap/eleven.txt'), 'but it is present');
    assert.equal(capped.blob('big.txt'), blobId(Buffer.from(big)));
    assert.equal(typeof TREE_VIEW_CAP_BYTES, 'number');
    assert.ok(TREE_VIEW_CAP_BYTES >= 2 * 1024 * 1024, `TREE_VIEW_CAP_BYTES ${TREE_VIEW_CAP_BYTES}`);
    const dflt = await gitTreeView(r.e(), r.head);
    assert.equal(dflt.lineCount('big.txt'), 1024 * 1024);
  });

  it('T7: lookups normalize as the fs helper does; escaping, absolute and empty paths are absent', async () => {
    const r = repo({ 'src/a.ts': 'a\nb\n', 'top.txt': 't\n' });
    const v = await gitTreeView(r.e(), r.head);
    const id = gitBlob(r, r.head, 'src/a.ts');
    for (const p of ['./src/a.ts', 'src//a.ts', 'src/./a.ts', 'lib/../src/a.ts']) {
      assert.equal(v.blob(p), id, p);
      assert.equal(v.lineCount(p), 2, p);
    }
    for (const p of ['', '.', '..', '../top.txt', 'src/../../top.txt', '/top.txt', path.join(r.dir, 'top.txt'), 'src/']) {
      assert.equal(v.blob(p), null, JSON.stringify(p));
      assert.equal(v.lineCount(p), null, JSON.stringify(p));
    }
  });

  it('T7: names are exact (newline, tab, quote, non-ASCII), and a path holding a newline never answers for another file', async () => {
    const odd = { 'odd\nname.txt': 'n1\nn2\n', 'we"ird\tname.txt': 'w\n', 'ünï/çödé.txt': 'u\n', 'src/a.ts': 'a\n' };
    const r = repo(odd);
    const v = await gitTreeView(r.e(), r.head);
    for (const [p, body] of Object.entries(odd)) {
      assert.equal(v.blob(p), blobId(Buffer.from(body)), JSON.stringify(p));
      assert.equal(v.lineCount(p), countLines(Buffer.from(body)), JSON.stringify(p));
    }
    for (const p of [`nope\n${r.head}:src/a.ts`, `nope\nsrc/a.ts`, 'src/a.ts\n', 'odd', 'name.txt', 'src/a.ts\0']) {
      assert.equal(v.blob(p), null, JSON.stringify(p));
      assert.equal(v.lineCount(p), null, JSON.stringify(p));
    }
  });

  it('T8: blobAt answers for rev and o.revs only; absent or absolute paths and other revs are null; a pruned rev is skipped', async () => {
    const r = repo({ 'src/a.ts': 'v1\n', 'gone.ts': 'bye\n', 'same.ts': 's\n' });
    const one = { head: r.head, tree: r.tree };
    const two = recommit(r.dir, { 'src/a.ts': 'v2\nmore\n', 'gone.ts': null, 'new.ts': 'n\n' });
    const three = recommit(r.dir, { 'third.ts': '3\n' });
    const v = await gitTreeView(r.e(), two.tree, { revs: [one.tree, '0'.repeat(40)] });
    assert.equal(v.blobAt(one.tree, 'src/a.ts'), gitBlob(r, one.head, 'src/a.ts'));
    assert.notEqual(v.blobAt(one.tree, 'src/a.ts'), v.blob('src/a.ts'));
    assert.equal(v.blobAt(one.tree, 'same.ts'), v.blob('same.ts'));
    assert.equal(v.blobAt(one.tree, 'gone.ts'), gitBlob(r, one.head, 'gone.ts'));
    assert.equal(v.blob('gone.ts'), null);
    assert.equal(v.blobAt(one.tree, 'new.ts'), null, 'absent at that rev');
    assert.equal(v.blobAt(two.tree, 'new.ts'), v.blob('new.ts'), 'rev itself');
    assert.equal(v.blobAt(one.tree, './src/a.ts'), v.blobAt(one.tree, 'src/a.ts'), 'normalized as lookups are');
    assert.equal(v.blobAt(one.tree, path.join(r.dir, 'same.ts')), null, 'absolute');
    assert.equal(v.blobAt(three.tree, 'same.ts'), null, 'a real tree not loaded');
    assert.equal(v.blobAt('0'.repeat(40), 'same.ts'), null, 'a rev in revs that names no tree is skipped');
    assert.equal(v.blobAt('rev-1', 'same.ts'), null, 'an unknown label');
  });

  it('T9: o.paths limits counting to those paths; blob answers for every path', async () => {
    const r = repo({ 'src/a.ts': 'a\nb\n', 'src/b.md': 'one\n' });
    const v = await gitTreeView(r.e(), r.head, { paths: ['./src/a.ts'] });
    assert.equal(v.lineCount('src/a.ts'), 2);
    assert.equal(v.lineCount('src/b.md'), null, 'not among o.paths');
    assert.equal(v.blob('src/b.md'), gitBlob(r, r.head, 'src/b.md'));
  });
});

// ---- T10 -------------------------------------------------------------------------------------------

describe('T10: every git through run.ts, bounded, and none after the factory resolves (G43, G98)', { timeout: 60_000 }, () => {
  it('runs under the env given after G98\'s listing; the command count does not grow with the files; the view spawns nothing', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 40; i++) many[`f/${i}.txt`] = `${i}\n`.repeat(i + 1);
    const small = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const smallOne = small.tree;
    const smallTwo = recommit(small.dir, { 'c.txt': 'c\n' }).tree;
    const large = repo(many);
    const largeOne = large.tree;
    const largeTwo = recommit(large.dir, { 'g.txt': 'g\n' }).tree;
    const shim = gitShim(small.root);
    try {
      const counts: number[] = [];
      for (const [r, one, two] of [[small, smallOne, smallTwo], [large, largeOne, largeTwo]] as const) {
        const e = r.e();
        shim.arm();
        const v = await gitTreeView(e, two, { revs: [one] });
        const cmds = throughGit(shim.disarm(), e);
        counts.push(cmds.length);
        assert.ok(cmds.length > 0 && cmds.length <= 10, `a bounded number of commands: ${cmds.join(' | ')}`);
        shim.arm();
        for (let i = 0; i < 50; i++) { v.blob(`f/${i % 40}.txt`); v.lineCount(`f/${i % 40}.txt`); v.blobAt(one, 'a.txt'); v.blob('nope'); }
        assert.deepEqual(shim.disarm(), [], 'the view answers from memory');
      }
      assert.equal(counts[0], counts[1], 'the same commands for 3 files and for 41');
    } finally {
      shim.restore();
    }
  });
});

// ---- T11 -------------------------------------------------------------------------------------------

const KEY = 'local/afward/scratch';
const BASE = { 'README.md': 'hello\n', 'src/a.txt': 'a\n', '.gitignore': 'node_modules/\n*.log\n' };

async function callFixture() {
  const root = tmpDir('fleetd-tv-call-');
  const p = testPaths(root);
  const cfg = loadHarnessConfig(root);
  const c = fleetClone(path.join(p.projects, ...KEY.split('/')), path.join(root, 'src'), { files: BASE });
  const store = memoryStore();
  const wt = new GitWorktrees({ paths: p, store, config: () => cfg });
  const spec = seedPipeline(store, { template: 'spec', project: KEY });
  const spawnTask = seedTask(store, spec, { node: 'cards', fn: 'spawn', state: 'running' });
  const card = seedPipeline(store, { template: 'software', project: KEY, parent_task: spawnTask });
  const rec = await wt.ensureCard(card);
  const impl = seedTask(store, card, { node: 'implement', fn: 'produce', state: 'running' });
  const snaps = new GitSnapshots({ paths: p, store, worktrees: wt });
  return { root, p, store, wt, snaps, clone: c.clone, card, impl, rec, spec };
}

const hashFile = (f: string): string => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');

describe('T11: the tree at a result-tool call is the tree fleetd writes then (write-tree, no ref)', { timeout: 60_000 }, () => {
  it('holds what the worker just wrote, leaves out what buildTree leaves out, moves nothing, and pins the validator\'s rev', async () => {
    const fx = await callFixture();
    const w = fx.rec.worktree;
    writeAll(w, {
      'src/new.ts': 'n1\nn2\nn3\n', 'src/a.txt': 'a\nb\n', 'debug.log': 'ignored\n',
      'node_modules/x/index.js': 'tool dir\n', '.venv/lib.py': 'tool dir\n', 'link.txt': { symlink: 'src/a.txt' },
      'README.md': null,   // a tracked file the worker deleted
    });
    const mk = spawnSync('mkfifo', [path.join(w, 'pipe')]);
    assert.equal(mk.status, 0, 'mkfifo');
    const refs = sh(fx.clone, ['for-each-ref']);
    const branch = sh(fx.clone, ['rev-parse', `refs/heads/${fx.rec.branch}`]);
    const index = hashFile(path.join(fx.rec.gitDir, 'index'));
    const headFile = fs.readFileSync(path.join(fx.rec.gitDir, 'HEAD'), 'utf8');

    const d = { store: fx.store, snapshots: fx.snaps, worktrees: fx.wt };
    const v = await treeAtCall(d, fx.impl);
    assert.equal(v.rev, await fx.snaps.treeHash(fx.card), 'the tree buildTree writes for the task\'s root');
    assert.equal(sh(fx.clone, ['cat-file', '-t', v.rev]), 'tree');
    assert.equal(v.blob('src/new.ts'), blobId(Buffer.from('n1\nn2\nn3\n')));
    assert.equal(v.lineCount('src/new.ts'), 3);
    assert.equal(v.lineCount('src/a.txt'), 2, 'the edit, not the head\'s one line');
    for (const p of ['debug.log', 'node_modules/x/index.js', '.venv/lib.py', 'link.txt', 'pipe', 'README.md']) assert.equal(v.blob(p), null, `${p} is not in the call's tree`);
    const atHead = await gitTreeView(fx.wt.envFor(fx.card), branch);
    assert.equal(atHead.blob('src/new.ts'), null, 'control: not at the branch head');
    assert.notEqual(atHead.blob('README.md'), null, 'control: the deleted file is at the branch head');

    assert.equal(sh(fx.clone, ['for-each-ref']), refs, 'no ref was made');
    assert.equal(sh(fx.clone, ['rev-parse', `refs/heads/${fx.rec.branch}`]), branch);
    assert.equal(hashFile(path.join(fx.rec.gitDir, 'index')), index, 'the worker\'s index is untouched');
    assert.equal(fs.readFileSync(path.join(fx.rec.gitDir, 'HEAD'), 'utf8'), headFile);

    const r = createCitationValidator().validate([{ header: 'the new file', citations: [{ path: 'src/new.ts', lines: [[1, 3]] }] }],
      { tree: v, artifactDir: path.join(fx.root, 'no-artifacts'), headerWords: 40, required: true });
    assert.ok(r.ok, r.ok ? '' : r.reason);
    assert.equal(r.ok && r.pinned[0]!.citations[0]!.rev, v.rev, 'rev is pinned to the call\'s tree');

    writeAll(w, { 'src/a.txt': 'a\nb\nc\n' });
    const later = await treeAtCall(d, fx.impl);
    assert.notEqual(later.rev, v.rev, 'a later call is a new tree');
    assert.equal(later.lineCount('src/a.txt'), 3);
    assert.equal(v.lineCount('src/a.txt'), 2, 'the earlier view keeps answering for its own tree');
  });

  it('takes o through (paths, revs), resolves the root of any task in the pipeline, and rejects a task with no worktree', async () => {
    const fx = await callFixture();
    writeAll(fx.rec.worktree, { 'src/b.txt': 'b\nb\n' });
    const d = { store: fx.store, snapshots: fx.snaps, worktrees: fx.wt };
    const first = await treeAtCall(d, fx.card);
    writeAll(fx.rec.worktree, { 'src/b.txt': 'changed\n' });
    const v = await treeAtCall(d, fx.impl, { paths: ['src/b.txt'], revs: [first.rev] });
    assert.equal(v.lineCount('src/b.txt'), 1);
    assert.equal(v.lineCount('src/a.txt'), null, 'not among o.paths');
    assert.equal(v.blobAt(first.rev, 'src/b.txt'), first.blob('src/b.txt'));
    const bare = seedPipeline(fx.store, { template: 'software', project: KEY });
    await assert.rejects(treeAtCall(d, seedTask(fx.store, bare, { node: 'tests' })), 'a pipeline with no worktree record');
  });
});

// ---- T12 -------------------------------------------------------------------------------------------

describe('T12: the gate\'s tree dep (main.ts wiring)', { timeout: 60_000 }, () => {
  it('gateTree(d)(ref, call) is the call\'s tree for ref.task, counting exactly the cited relative paths', async () => {
    const fx = await callFixture();
    writeAll(fx.rec.worktree, { 'src/b.txt': 'b1\nb2\n', 'src/c.txt': 'c1\n', 'src/d.txt': 'd1\nd2\nd3\n' });
    const d = { store: fx.store, snapshots: fx.snaps, worktrees: fx.wt };
    const ref = { task: fx.impl, attempt: 1, ctx: {} } as unknown as AttemptRef;
    const call = { tool: 'fleet_handoff', input: { outcome: 'done', summary: 's', citations: [
      { header: 'the change', citations: [{ path: 'src/b.txt', lines: [[1, 2]] }, { path: path.join(fx.root, 'artifacts', 'r.txt') }] },
      { header: 'and its helper', citations: [{ path: './src/c.txt' }] },
    ] } };
    const v = await gateTree(d)(ref, call);
    assert.equal(v.rev, await fx.snaps.treeHash(fx.card), 'the tree written at the call');
    assert.equal(v.lineCount('src/b.txt'), 2);
    assert.equal(v.lineCount('src/c.txt'), 1, 'normalized as cited');
    assert.equal(v.lineCount('src/d.txt'), null, 'not cited: not counted');
    assert.notEqual(v.blob('src/d.txt'), null, 'but present');
    const none = await gateTree(d)(ref, { tool: 'fleet_handoff', input: { outcome: 'done', summary: 's' } });
    assert.equal(none.rev, v.rev, 'no citations: the same tree, nothing to count');
  });

  it('wire.ts builds the gate with gateTree, and NO_TREE is gone (9b moved it from main.ts)', () => {
    const src = fs.readFileSync(path.join(fleetdDir, 'src/daemon/wire.ts'), 'utf8');
    assert.ok(!src.includes('NO_TREE'), 'NO_TREE is gone');
    assert.match(src, /import\s*\{[^}]*\bgateTree\b[^}]*\}\s*from\s*'\.\.\/git\/tree-view\.ts'/, 'gateTree is imported from git/tree-view.ts');
    const at = src.indexOf('new PolicyGate(');
    assert.ok(at >= 0, 'wire.ts builds a PolicyGate');
    assert.match(src.slice(at, at + 600), /\btree:\s*gateTree\(/, 'the gate\'s tree dep is gateTree(...)');
  });
});

// ---- T13 -------------------------------------------------------------------------------------------

describe('T13: a pinned rev that is gone (G272)', { timeout: 60_000 }, () => {
  it('git never auto-gcs under fleetd', () => {
    assert.ok(DEPTH_CONFIG.includes('gc.auto=0'), `DEPTH_CONFIG: ${DEPTH_CONFIG.join(', ')}`);
  });

  it('hasRev is true for the trees the view loaded; manifest() marks a pruned rev "rev gone", never "changed since cited"', async () => {
    const r = repo({ 'src/a.ts': 'v1\n', 'same.ts': 's\n' });
    const one = r.tree;
    // An unreferenced tree, as fleetd pins at a call, then pruned.
    const index = path.join(r.root, 'pin.index');
    const env = { GIT_INDEX_FILE: index };
    sh(r.dir, ['read-tree', r.head], env);
    fs.writeFileSync(path.join(r.dir, 'src/a.ts'), 'pinned then pruned\n');
    sh(r.dir, ['add', 'src/a.ts'], env);
    const pinned = sh(r.dir, ['write-tree'], env);
    assert.equal(sh(r.dir, ['cat-file', '-t', pinned]), 'tree', 'control: the pinned tree exists');
    sh(r.dir, ['prune', '--expire=now']);
    assert.notEqual(gitTry(r.dir, ['cat-file', '-e', pinned]).status, 0, 'control: pruned');
    const two = recommit(r.dir, { 'src/a.ts': 'v2\n' });

    const v = await gitTreeView(r.e(), two.tree, { revs: [one, pinned] });
    assert.equal(typeof v.hasRev, 'function');
    assert.equal(v.hasRev!(two.tree), true);
    assert.equal(v.hasRev!(one), true);
    assert.equal(v.hasRev!(pinned), false, 'pruned');
    assert.equal(v.hasRev!('0'.repeat(40)), false, 'never loaded');

    const art = path.join(r.root, 'artifacts');
    fs.mkdirSync(art);
    fs.writeFileSync(path.join(art, 'report.txt'), 'r\n');
    const m = createCitationValidator().manifest([{ header: 'h', citations: [
      { path: 'src/a.ts', lines: [[1, 1]], rev: pinned, note: 'GONE-ONE' },
      { path: 'src/a.ts', lines: [[1, 1]], rev: one, note: 'CHANGED-ONE' },
      { path: 'same.ts', rev: one, note: 'SAME-ONE' },
      { path: path.join(art, 'report.txt'), rev: pinned, note: 'ARTIFACT-ONE' },
    ] }], v);
    const line = (needle: string): string => {
      const hits = m.split('\n').filter((l) => l.includes(needle));
      assert.equal(hits.length, 1, `one line for ${needle}:\n${m}`);
      return hits[0]!;
    };
    assert.match(line('GONE-ONE'), /rev gone/, 'marked, not dropped');
    assert.doesNotMatch(line('GONE-ONE'), /changed since cited/);
    assert.match(line('CHANGED-ONE'), /changed since cited/);
    assert.doesNotMatch(line('CHANGED-ONE'), /rev gone/);
    assert.doesNotMatch(line('SAME-ONE'), /rev gone|changed since cited/);
    assert.doesNotMatch(line('ARTIFACT-ONE'), /rev gone|changed since cited/, 'artifact-dir citations are never marked');
  });

  it('a view without hasRev (the fs helper) marks nothing gone', () => {
    const root = tmpDir('fleetd-tv-fs-');
    fs.writeFileSync(path.join(root, 'a.ts'), 'a\n');
    const fsView = fsTreeView(root, 'rev-x');
    const m = createCitationValidator().manifest([{ header: 'h', citations: [{ path: 'a.ts', rev: 'never-seen' }] }], fsView);
    assert.doesNotMatch(m, /rev gone/);
  });
});

// ---- 7a implementation review --------------------------------------------------------------------------

describe('7a review: large output, exact names', { timeout: 300_000 }, () => {
  it('blob contents are read in batches of at most CAT_FILE_BATCH_BYTES by listed size, never one string', async () => {
    assert.ok(CAT_FILE_BATCH_BYTES <= 64 * 1024 * 1024, `CAT_FILE_BATCH_BYTES ${CAT_FILE_BATCH_BYTES}`);
    const size = 16 * 1024 * 1024;
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 5; i++) {
      const b = Buffer.alloc(size, 'a\n');
      b.write(String(i).padStart(8, '0'), 0);   // distinct blobs
      files[`big/${i}.txt`] = b;
    }
    const r = repo(files);
    const shim = gitShim(r.root);
    try {
      const e = r.e();
      shim.arm();
      const v = await gitTreeView(e, r.head);
      const cmds = throughGit(shim.disarm(), e);
      const batches = cmds.filter((c) => c.startsWith('cat-file --batch')).length;
      assert.ok(batches >= Math.ceil((5 * size) / CAT_FILE_BATCH_BYTES), `${batches} batches for ${5 * size} bytes: ${cmds.join(' | ')}`);
      for (let i = 0; i < 5; i++) assert.equal(v.lineCount(`big/${i}.txt`), countLines(files[`big/${i}.txt`]!), `big/${i}.txt`);
    } finally {
      shim.restore();
    }
  });

  it('git() with bytesOnly leaves stdout undecoded and the bytes exact', async () => {
    const body = Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x41]);
    const r = repo({ 'bin.dat': body });
    const out = await git(r.e(), ['cat-file', 'blob', gitBlob(r, r.head, 'bin.dat')], { bytesOnly: true });
    assert.equal(out.stdout, '');
    assert.deepEqual(out.bytes, body);
  });

  it('a name that starts with a byte order mark is found by its exact name', async () => {
    const r = repo({ '\uFEFFbom.txt': 'b\n', 'bom.txt': 'plain\n' });
    const v = await gitTreeView(r.e(), r.head);
    assert.equal(v.blob('\uFEFFbom.txt'), blobId(Buffer.from('b\n')));
    assert.equal(v.blob('bom.txt'), blobId(Buffer.from('plain\n')));
  });
});

