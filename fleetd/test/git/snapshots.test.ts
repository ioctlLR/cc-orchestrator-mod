// 2c: snapshots, rollback and the tree hash (STEP-2-PLAN §2.3 `Snapshots`, §3 2c, 7b; DESIGN §4 Commits
// and snapshots, Revisions, Loop detection, Bootstrap "runs once per worktree", §10 rollback_to; G43 as
// amended by G98; BUILD-STATUS "For 2b/2c (2a review and Fable probe)").
//
// Seam (src/git/snapshots.ts, new):
//   export interface Snapshots {
//     snapshot(attemptId: number, why: 'end' | 'park' | 'reset'): Promise<{ ref: string; tree: string; violations: string[] }>;
//     snapshotAndReset(root: TaskId, to: 'last_gate' | string, key?: number): Promise<void>;
//     ownsRef(root: TaskId, ref: string): boolean;                 // sync: the store, never git
//     treeHash(root: TaskId): Promise<string>;
//   }
//   export class GitSnapshots implements Snapshots {
//     constructor(d: { paths: Paths; store: Store; worktrees: Pick<Worktrees, 'envFor'> })
//   }
// Rows go through src/store/snapshots.ts's SnapshotRepo (test/store/snapshots.test.ts); read raw here.
//
// Rules pinned here:
//   - snapshot (§4): a commit of the worktree as `add -A` sees it from the branch head (temp index), one
//     parent, the branch head; at `refs/fleet/<root>/<task>/<attempt id>/<seq>`, seq 1, 2, ... per
//     attempt; a `snapshots` row { attempt, seq, ref, tree }. Concurrent snapshots of one attempt get
//     distinct seqs, and a ref left at the next seq with no row (a crash) is neither overwritten nor
//     reused. Nothing else moves: branch, HEAD, the worker's index and every byte of the worktree.
//   - .gitignore (§4, §6; G162): as commitGate's (test/git/commits.test.ts), against the branch head
//     (ruled: only fleetd moves the branch, G156; also past last_gate_commit after a 6c-style commit);
//     `violations` lists the paths, and the attempt's policy_violations gains a
//     { kind: 'gitignore', path } per path at every snapshot (appended, never replaced).
//   - Embedded repos (G163): as commitGate's, in snapshot and treeHash alike; a commitless nested repo
//     breaks neither and no nested filter runs.
//   - snapshotAndReset (§4 Revisions, §10 rollback_to): `to` must be 'last_gate', 'gate' (a verdict's
//     `rollback_to: gate`, which ladder.ts withRollback passes verbatim) or a ref ownsRef accepts, else
//     it rejects before anything is snapshotted or reset. Then a snapshot ('reset') on the pipeline's
//     latest attempt whose task is not a judge's (ruled: the worker whose tree it is; an ended judge
//     attempt after it is passed over), and its violations go there too. Then the worktree holds the
//     target tree: 'last_gate' and 'gate' are `last_gate_commit`, else the branch head. The branch and
//     HEAD never move (G164: the target can be an off-branch snapshot commit, and a card branch can be
//     past its last gate after 6c's conflict commit). The target's .gitignore files are restored before
//     the clean, so the worker's edits to them change nothing about what is cleaned: untracked files not
//     ignored by the target are removed, untracked nested repos too (ruled: `clean -ffd`); ignored files
//     stay (the bootstrap's deps live there, §4 Bootstrap). After a reset to the head, `git status` is
//     clean. Re-issued, it snapshots again (a new seq) and resets again (§2.4).
//   - ownsRef (§4 "fleetd checks belongs to the pipeline"): true for exactly 'gate', or a ref recorded in
//     `snapshots` for an attempt of a task of that root; anything else is false: another root's ref (a
//     root whose id starts with this one's digits included), a well-shaped ref with no row, revision
//     syntax, spacing, case.
//   - treeHash (§4 Loop detection): the snapshot's tree for the same worktree state (the same
//     write-tree, .gitignore handling and exclusions); unchanged by touch, a same-bytes rewrite and an
//     ignored file; changed by an edit and back on its revert; it writes nothing in the worktree, the
//     worker's index or HEAD. Incremental (§4): every call for a root uses one GIT_INDEX_FILE, outside
//     the worktree and not the worker's index, kept between calls, and a later call keeps its stat
//     cache (any `read-tree` into it is `-m` or `--reset`).
//   - Every git through run.ts's git() with envFor's env (as commits.test.ts asserts it), for snapshot,
//     treeHash and snapshotAndReset; planted hooks stay silent; a planted fsmonitor refuses unrun.
//
// Left open: the snapshot commit's message; where the temp indexes live; whether treeHash records violations; the worker's .gitignore on disk after a violation (G162); the
// index after a reset to a snapshot ref; a snapshot of a pipeline with no attempt; messages.
//
// Until src/git/snapshots.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GitSnapshots } from '../../src/git/snapshots.ts';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import { git, DEPTH_CONFIG, type GitEnv } from '../../src/git/run.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { commit, fleetClone, gitTry, markerLines, markerScript, plantHook, scaf, sh } from '../helpers/git-repo.ts';

const KEY = 'local/afward/scratch';
const BASE = { 'README.md': 'hello\n', 'src/a.txt': 'a\n', '.gitignore': 'node_modules/\n*.log\n', 'sub/.gitignore': '*.tmp\n' };

interface Fx {
  root: string; p: Paths; store: Store; wt: GitWorktrees; snaps: GitSnapshots; clone: string; src: string; head: string;
  marker: string; spawn: TaskId; card: TaskId; rec: WorktreeRecord; impl: TaskId; attempt: number; judged: number;
}

const startAttempt = (store: Store, task: TaskId) =>
  store.attempts.start({ task, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });

async function fixture(o: { before?: (src: string, clone: string) => void; files?: Record<string, string> } = {}): Promise<Fx> {
  const root = tmpDir('fleetd-snap-');
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  const cfg = loadHarnessConfig(root);
  const c = fleetClone(path.join(p.projects, ...KEY.split('/')), path.join(root, 'src'), { files: o.files ?? BASE });
  o.before?.(c.src, c.clone);
  const store = memoryStore();
  const wt = new GitWorktrees({ paths: p, store, config: () => cfg });
  const spec = seedPipeline(store, { template: 'spec', project: KEY });
  const spawn = seedTask(store, spec, { node: 'cards', fn: 'spawn', state: 'running' });
  const card = seedPipeline(store, { template: 'software', project: KEY, parent_task: spawn });
  const rec = await wt.ensureCard(card);
  const tests = seedTask(store, card, { node: 'tests', fn: 'produce', state: 'done' });
  store.attempts.end(startAttempt(store, tests), { state: 'done' }); // an earlier attempt: not the latest
  const impl = seedTask(store, card, { node: 'implement', fn: 'produce', state: 'running' });
  const attempt = startAttempt(store, impl);
  const judge = seedTask(store, card, { node: 'judge-tests', fn: 'check', state: 'done' });
  store.tasks.update(judge, { performer: { kind: 'judge' } });
  const judged = startAttempt(store, judge); // a judge's attempt after the worker's: never the reset's
  store.attempts.end(judged, { state: 'done' });
  for (const t of [tests, impl]) store.tasks.update(t, { performer: { kind: 'agent', type: 'implementer' } });
  const snaps = new GitSnapshots({ paths: p, store, worktrees: wt });
  return { root, p, store, wt, snaps, ...c, head: sh(c.clone, ['rev-parse', 'refs/heads/main']), marker: path.join(root, 'MARKER'), spawn, card, rec, impl, attempt, judged };
}

function write(dir: string, files: Record<string, string | null>): void {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    if (body === null) { fs.rmSync(f, { recursive: true, force: true }); continue; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
}

const branchAt = (fx: Fx) => sh(fx.clone, ['rev-parse', `refs/heads/${fx.rec.branch}`]);
const treeOf = (fx: Fx, rev: string) => sh(fx.clone, ['rev-parse', `${rev}^{tree}`]);
const names = (fx: Fx, rev: string) => sh(fx.clone, ['ls-tree', '-r', '--name-only', rev]).split('\n').filter(Boolean);
const blob = (fx: Fx, rev: string, p: string) => { const r = gitTry(fx.clone, ['rev-parse', '-q', '--verify', `${rev}:${p}`]); return r.status === 0 ? r.stdout.trim() : undefined; };
const rows = (fx: Fx) => fx.store.db.prepare('SELECT attempt, seq, ref, tree FROM snapshots ORDER BY id').all().map((r) => ({ ...r }));
const violations = (fx: Fx, attempt: number) =>
  ((fx.store.attempts.get(attempt)?.policy_violations ?? []) as { kind: string; path: string }[]).map((v) => `${v.kind}:${v.path}`).sort();
const exists = (fx: Fx, rel: string) => fs.existsSync(path.join(fx.rec.worktree, rel));

/** The worktree as plain `add -A` sees it from `base` (an independent temp index). */
function contentTree(fx: Fx, base: string): string {
  const env = { GIT_DIR: fx.rec.gitDir, GIT_WORK_TREE: fx.rec.worktree, GIT_INDEX_FILE: path.join(fx.root, `idx-${crypto.randomUUID()}`) };
  sh(fx.rec.worktree, ['read-tree', base], env);
  sh(fx.rec.worktree, ['add', '-A'], env);
  return sh(fx.rec.worktree, ['write-tree'], env);
}

function untouched(fx: Fx): { index: string; head: string; files: string[] } {
  const hash = (f: string) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
  const files = fs.readdirSync(fx.rec.worktree, { recursive: true }).map(String).sort()
    .map((rel) => { const f = path.join(fx.rec.worktree, rel); return fs.lstatSync(f).isFile() ? `${rel} ${hash(f)}` : `${rel}/`; });
  return { index: hash(path.join(fx.rec.gitDir, 'index')), head: fs.readFileSync(path.join(fx.rec.gitDir, 'HEAD'), 'utf8'), files };
}

/** A `git` first on PATH that logs argv and git env while armed (commits.test.ts has the commented twin). */
function gitShim(root: string) {
  const dir = path.join(root, 'shim');
  fs.mkdirSync(dir);
  const keys = ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME'];
  const b64 = (v: string) => `$(printf '%s' "${v}" | base64 -w0)`;
  fs.writeFileSync(path.join(dir, 'git'), ['#!/bin/sh', `d='${dir}'`, 'if [ -e "$d/armed" ]; then',
    `  l=''; for a in "$@"; do l="$l${b64('$a')} "; done; l="$l$(printf '\\t')"`,
    `  for v in ${keys.join(' ')}; do eval "x=\\\${$v-__unset__}"; l="$l${b64('$v=$x')} "; done`,
    '  printf \'%s\\n\' "$l" >> "$d/log"', 'fi', 'exec /usr/bin/git "$@"', ''].join('\n'), { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath ?? '/usr/bin:/bin'}`;
  const dec = (s: string) => Buffer.from(s, 'base64').toString('utf8');
  return {
    arm: () => fs.writeFileSync(path.join(dir, 'armed'), ''),
    disarm: () => {
      fs.rmSync(path.join(dir, 'armed'));
      const log = fs.readFileSync(path.join(dir, 'log'), 'utf8');
      fs.rmSync(path.join(dir, 'log'));
      return log.split('\n').filter(Boolean).map((l) => {
        const [a = '', e = ''] = l.split('\t');
        const env = Object.fromEntries(e.split(' ').slice(0, -1).map(dec).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
        return { args: a.split(' ').slice(0, -1).map(dec), env: env as Record<string, string> };
      });
    },
    restore: () => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; },
  };
}

const DEPTH = DEPTH_CONFIG.flatMap((kv) => ['-c', kv]);

/** The subcommand and its args, past any leading options (`-c k=v`, `-C dir`, `--literal-pathspecs`). */
function sub(args: string[]): string[] {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i += args[i] === '-c' || args[i] === '-C' ? 2 : 1;
  return args.slice(i);
}

function assertThroughGit(calls: { args: string[]; env: Record<string, string> }[], e: GitEnv): void {
  assert.ok(calls.length > 0);
  const pending = new Map<string, number>();
  for (const c of calls) {
    assert.deepEqual(c.args.slice(0, DEPTH.length), DEPTH, `run.ts's -c set leads: ${c.args.join(' ')}`);
    assert.equal(c.env.GIT_DIR, e.gitDir);
    for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME']) assert.equal(c.env[k], e.env[k], k);
    const rest = c.args.slice(DEPTH.length).join(' ');
    const k = JSON.stringify(c.env);
    if (rest === 'config --show-origin --list -z') { pending.set(k, (pending.get(k) ?? 0) + 1); continue; }
    assert.ok((pending.get(k) ?? 0) > 0, `G98's listing ran under the same env before: ${rest}`);
    pending.set(k, pending.get(k)! - 1);
  }
}

describe('snapshot: refs/fleet/<root>/<task>/<attempt>/<seq>, off the branch (§4)', { timeout: 60_000 }, () => {
  it('commits the worktree onto the branch head, records the row, and moves nothing; seq counts per attempt', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'src/a.txt': 'a2\n', 'new.txt': 'n\n', 'app.log': 'x\n', 'README.md': null });
    const expected = contentTree(fx, fx.head);
    const before = untouched(fx);
    const s1 = await fx.snaps.snapshot(fx.attempt, 'park');
    const at = `refs/fleet/${fx.card}/${fx.impl}/${fx.attempt}`;
    assert.deepEqual(s1, { ref: `${at}/1`, tree: expected, violations: [] });
    const c1 = sh(fx.clone, ['rev-parse', s1.ref]);
    assert.equal(sh(fx.clone, ['rev-list', '--parents', '-n1', c1]), `${c1} ${fx.head}`);
    assert.equal(treeOf(fx, c1), expected);
    const s2 = await fx.snaps.snapshot(fx.attempt, 'park');
    assert.deepEqual([s2.ref, s2.tree], [`${at}/2`, expected], 'a repeated park takes the next seq');
    assert.equal(sh(fx.clone, ['rev-parse', s1.ref]), c1);
    assert.deepEqual(rows(fx), [{ attempt: fx.attempt, seq: 1, ref: s1.ref, tree: expected }, { attempt: fx.attempt, seq: 2, ref: s2.ref, tree: expected }]);
    assert.equal(branchAt(fx), fx.head);
    assert.deepEqual(untouched(fx), before);
    fx.store.attempts.end(fx.attempt, { state: 'failed' });
    const next = startAttempt(fx.store, fx.impl);
    assert.equal((await fx.snaps.snapshot(next, 'end')).ref, `refs/fleet/${fx.card}/${fx.impl}/${next}/1`);
  });

  it('a repo that tracks nothing (an empty first commit) snapshots without `add -u` failing (2026-11-06, fleet-s5)', async () => {
    const fx = await fixture({ files: {} });
    assert.equal(sh(fx.clone, ['ls-tree', '-r', '--name-only', fx.head]), '', 'precondition: nothing tracked');
    write(fx.rec.worktree, { 'new.txt': 'n\n' });
    const s1 = await fx.snaps.snapshot(fx.attempt, 'end');
    assert.deepEqual(s1.violations, []);
    assert.equal(sh(fx.clone, ['ls-tree', '-r', '--name-only', s1.ref]), 'new.txt');
  });

  it('concurrent snapshots of one attempt never collide, and a leftover ref with no row is neither overwritten nor reused', async () => {
    const fx = await fixture();
    const leftover = `refs/fleet/${fx.card}/${fx.impl}/${fx.attempt}/1`;
    sh(fx.clone, ['update-ref', leftover, fx.head]);
    write(fx.rec.worktree, { 'new.txt': 'n\n' });
    const [a, b] = await Promise.all([fx.snaps.snapshot(fx.attempt, 'park'), fx.snaps.snapshot(fx.attempt, 'park')]);
    assert.notEqual(a.ref, b.ref);
    assert.ok(a.ref !== leftover && b.ref !== leftover);
    assert.equal(sh(fx.clone, ['rev-parse', leftover]), fx.head);
    const r = rows(fx) as { seq: number; ref: string }[];
    assert.equal(r.length, 2);
    for (const x of r) assert.equal(x.ref, `refs/fleet/${fx.card}/${fx.impl}/${fx.attempt}/${x.seq}`);
    assert.deepEqual(r.map((x) => x.ref).sort(), [a.ref, b.ref].sort());
  });
});

describe('what a snapshot holds: .gitignore and embedded repos (§4, §6; G162, G163)', { timeout: 60_000 }, () => {
  it('a .gitignore changed since the branch start is the reference’s in the tree, its rules decide, and each snapshot records it', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, {
      '.gitignore': 'node_modules/\nhidden.txt\n', 'app.log': 'l\n', 'hidden.txt': 'h\n',
      'sub/.gitignore': null, 'sub/x.tmp': 't\n', 'new/.gitignore': 'secret\n', 'new/secret': 's\n',
    });
    const s = await fx.snaps.snapshot(fx.attempt, 'end');
    for (const p of ['.gitignore', 'sub/.gitignore']) assert.equal(blob(fx, s.ref, p), blob(fx, fx.head, p));
    const n = names(fx, s.ref);
    assert.ok(n.includes('hidden.txt') && n.includes('new/secret'));
    assert.ok(!n.includes('app.log') && !n.includes('sub/x.tmp') && !n.includes('new/.gitignore'));
    assert.deepEqual([...s.violations].sort(), ['.gitignore', 'new/.gitignore', 'sub/.gitignore']);
    const once = ['gitignore:.gitignore', 'gitignore:new/.gitignore', 'gitignore:sub/.gitignore'];
    assert.deepEqual(violations(fx, fx.attempt), once);
    await fx.snaps.snapshot(fx.attempt, 'park');
    assert.deepEqual(violations(fx, fx.attempt), [...once, ...once].sort(), 'appended, never replaced');
    assert.equal(await fx.snaps.treeHash(fx.card), s.tree, "treeHash is the snapshot's write-tree");
  });

  it('the branch head is the reference, also past last_gate_commit (a 6c-style commit)', async () => {
    const fx = await fixture();
    fx.store.pipelines.setLastGate(fx.card, commit(fx.rec.worktree, { 'gated.txt': 'g\n' }, 'stand-in gate commit'));
    const past = commit(fx.rec.worktree, { '.gitignore': 'node_modules/\n*.log\n*.bak\n' }, "stand-in for integrate's conflict commit");
    write(fx.rec.worktree, { 'old.bak': 'b\n' });
    const s = await fx.snaps.snapshot(fx.attempt, 'park');
    assert.deepEqual(s.violations, []);
    assert.ok(!names(fx, s.ref).includes('old.bak'));
    write(fx.rec.worktree, { '.gitignore': BASE['.gitignore'] });
    const t = await fx.snaps.snapshot(fx.attempt, 'park');
    assert.deepEqual(t.violations, ['.gitignore']);
    assert.equal(blob(fx, t.ref, '.gitignore'), blob(fx, past, '.gitignore'));
    assert.ok(!names(fx, t.ref).includes('old.bak'));
  });

  it('nested repos (commitless, gitfile, a dirty populated gitlink) break neither snapshot nor treeHash and run nothing', async () => {
    const fx = await fixture({
      before: (src, clone) => {
        scaf(path.join(src, 'vendor', 'lib'), { files: { '.gitattributes': '* filter=x\n', 'n.txt': 'n\n' } });
        sh(src, ['add', 'vendor/lib']);
        sh(src, ['commit', '-qm', 'gitlink']);
        sh(src, ['push', '-q', clone, 'main']);
      },
    });
    const lib = path.join(fx.rec.worktree, 'vendor', 'lib');
    fs.rmSync(lib, { recursive: true, force: true });
    fs.cpSync(path.join(fx.src, 'vendor', 'lib'), lib, { recursive: true });
    sh(lib, ['config', 'filter.x.clean', markerScript(path.join(fx.root, 'clean.sh'), fx.marker, 'clean')]);
    fs.writeFileSync(path.join(lib, 'n.txt'), 'changed\n');
    sh(fx.rec.worktree, ['init', '-q', 'empty']);
    write(fx.rec.worktree, { 'gf/.git': `gitdir: ${path.join(fx.src, 'vendor', 'lib', '.git')}\n`, 'src/b.txt': 'b\n' });
    const s = await fx.snaps.snapshot(fx.attempt, 'end');
    assert.deepEqual(violations(fx, fx.attempt), ['gitlink:vendor/lib', 'nested-repo:empty', 'nested-repo:gf']);
    assert.equal(await fx.snaps.treeHash(fx.card), s.tree);
    assert.deepEqual(markerLines(fx.marker), [], 'no nested filter ran');
    assert.equal(sh(fx.clone, ['ls-tree', s.ref, '--', 'vendor/lib']), sh(fx.clone, ['ls-tree', fx.head, '--', 'vendor/lib']));
    const n = names(fx, s.ref);
    assert.ok(n.includes('src/b.txt') && !n.some((x) => /^(empty|gf)(\/|$)/.test(x)));
  });

  // 2c impl review 1, findings 1 and 2 (regression rows).
  it('a deeper .gitignore wins over its parent even when its path sorts first (.github/, a/-b/), in snapshot and reset alike', async () => {
    const fx = await fixture({
      before: (src, clone) => {
        commit(src, { '.github/.gitignore': '!w.log\n', 'a/.gitignore': '!*.dep\n', 'a/-b/.gitignore': '*.dep\n', 'a/k.txt': 'k\n' }, 'nested rules');
        sh(src, ['push', '-q', clone, 'main']);
      },
    });
    write(fx.rec.worktree, { '.github/w.log': 'w\n', 'a/-b/x.dep': 'dep\n', 'a/-b/y.log': 'y\n' });
    const s = await fx.snaps.snapshot(fx.attempt, 'park');
    assert.equal(s.tree, contentTree(fx, fx.head), 'the same tree as plain add -A');
    const n = names(fx, s.ref);
    assert.ok(n.includes('.github/w.log') && !n.includes('a/-b/x.dep') && !n.includes('a/-b/y.log'));
    await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
    assert.ok(exists(fx, 'a/-b/x.dep') && exists(fx, 'a/-b/y.log'), 'what the deeper file ignores stays');
    assert.ok(!exists(fx, '.github/w.log'), 'what the deeper file un-ignores is cleaned');
  });

  // 2c impl re-review, G194 (proposed default) and its nit (regression rows).
  it("fleetd's tool dirs (.venv/ with its own `*` .gitignore, .pytest_cache/) stay out of a snapshot and survive a reset", async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { '.venv/.gitignore': '*\n', '.venv/bin/python': 'py\n', '.pytest_cache/v/x': 'c\n', 'junk.txt': 'j\n' });
    const s = await fx.snaps.snapshot(fx.attempt, 'park');
    const n = names(fx, s.ref);
    assert.ok(n.includes('junk.txt') && !n.some((x) => /^(\.venv|\.pytest_cache)\//.test(x)));
    assert.deepEqual(s.violations, [], "a tool dir's own .gitignore is no violation");
    await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
    assert.ok(exists(fx, '.venv/.gitignore') && exists(fx, '.venv/bin/python') && exists(fx, '.pytest_cache/v/x'));
    assert.ok(!exists(fx, 'junk.txt'));
  });

  it("the reset unlinks a worker's .gitignore even when the target's rules ignore it (a `.*` pattern), so it shields nothing", async () => {
    const fx = await fixture({
      before: (src, clone) => {
        commit(src, { '.gitignore': `${BASE['.gitignore']}.*\n` }, 'ignore dotfiles');
        sh(src, ['push', '-q', clone, 'main']);
      },
    });
    write(fx.rec.worktree, { 'src/.gitignore': 'junk.txt\n', 'src/junk.txt': 'j\n', '.env': 'ignored by the target\n' });
    await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
    assert.ok(!exists(fx, 'src/.gitignore') && !exists(fx, 'src/junk.txt'));
    assert.ok(exists(fx, '.env'), 'what the target ignores stays');
  });

  it('an untracked name that is not UTF-8 is left out and recorded (path-encoding), never a refusal; the reset removes it', async () => {
    const fx = await fixture();
    const bad = Buffer.concat([Buffer.from(`${fx.rec.worktree}/`), Buffer.from([0x62, 0x61, 0x64, 0xff])]);
    fs.writeFileSync(bad, 'b\n');
    try {
      write(fx.rec.worktree, { 'ok.txt': 'o\n' });
      const s = await fx.snaps.snapshot(fx.attempt, 'park');
      assert.deepEqual(names(fx, s.ref).sort(), [...names(fx, fx.head), 'ok.txt'].sort());
      assert.deepEqual(violations(fx, fx.attempt), ['path-encoding:"bad\\377"']);
      assert.equal(await fx.snaps.treeHash(fx.card), s.tree);
      await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
      assert.ok(!fs.existsSync(bad) && !exists(fx, 'ok.txt'));
    } finally {
      fs.rmSync(bad, { force: true }); // tmpDir's cleanup walks names as UTF-8 strings
    }
  });
});

describe('snapshotAndReset and ownsRef (§4 Revisions, §10 rollback_to; G164)', { timeout: 60_000 }, () => {
  it("to last_gate: a 'reset' snapshot first, then the gate's tree; branch and HEAD stay; ignored files stay; re-issued, again", async () => {
    const fx = await fixture();
    const gated = commit(fx.rec.worktree, { 'gated.txt': 'g\n' }, 'stand-in gate commit');
    fx.store.pipelines.setLastGate(fx.card, gated);
    // the worker un-ignores node_modules/ and ignores junk.txt; it also makes a nested repo
    write(fx.rec.worktree, { 'src/a.txt': 'dirty\n', 'junk.txt': 'j\n', 'node_modules/p/i.js': 'dep\n', 'README.md': null, '.gitignore': '*.log\njunk.txt\n' });
    sh(fx.rec.worktree, ['init', '-q', 'nested']);
    write(fx.rec.worktree, { 'nested/x.txt': 'x\n' });
    const headFile = fs.readFileSync(path.join(fx.rec.gitDir, 'HEAD'), 'utf8');
    for (const [seq, to] of [[1, 'last_gate'], [2, 'gate']] as const) {
      await fx.snaps.snapshotAndReset(fx.card, to);
      const r = rows(fx) as { attempt: number; seq: number; ref: string; tree: string }[];
      const last = r.at(-1)!;
      assert.deepEqual({ ...last, tree: undefined }, { attempt: fx.attempt, seq, ref: `refs/fleet/${fx.card}/${fx.impl}/${fx.attempt}/${seq}`, tree: undefined });
      if (seq === 2) assert.equal(last.tree, treeOf(fx, gated));
      else {
        const n = names(fx, last.ref);
        assert.ok(n.includes('junk.txt') && !n.some((x) => /^(node_modules|nested)\//.test(x)), 'the snapshot under the reference rules');
        assert.equal(blob(fx, last.ref, '.gitignore'), blob(fx, gated, '.gitignore'));
        assert.deepEqual(violations(fx, fx.attempt), ['gitignore:.gitignore', 'nested-repo:nested']);
        assert.equal(fx.store.attempts.get(fx.judged)?.policy_violations, null);
      }
      assert.equal(branchAt(fx), gated);
      assert.equal(fs.readFileSync(path.join(fx.rec.gitDir, 'HEAD'), 'utf8'), headFile);
      assert.equal(contentTree(fx, gated), treeOf(fx, gated));
      assert.ok(!exists(fx, 'junk.txt') && exists(fx, 'README.md') && exists(fx, 'node_modules/p/i.js'));
      assert.ok(!exists(fx, 'nested'), 'an untracked nested repo is removed');
      assert.equal(fs.readFileSync(path.join(fx.rec.worktree, '.gitignore'), 'utf8'), BASE['.gitignore']);
      assert.equal((await git(fx.wt.envFor(fx.card), ['status', '--porcelain'])).stdout, '');
    }
  });

  it("a branch past its last gate (6c's two-parent commit) keeps its head; the worktree goes back to the gate's tree", async () => {
    const fx = await fixture();
    const gated = commit(fx.rec.worktree, { 'gated.txt': 'g\n' }, 'stand-in gate commit');
    fx.store.pipelines.setLastGate(fx.card, gated);
    const past = commit(fx.rec.worktree, { 'resolved.txt': 'r\n' }, "stand-in for integrate's conflict commit");
    write(fx.rec.worktree, { 'junk.txt': 'j\n' });
    await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
    assert.equal(branchAt(fx), past, 'history is never rewritten');
    assert.equal(contentTree(fx, gated), treeOf(fx, gated));
    assert.ok(!exists(fx, 'resolved.txt') && !exists(fx, 'junk.txt'));
  });

  it('with no gate yet, last_gate is the branch head', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'src/a.txt': 'dirty\n', 'junk.txt': 'j\n' });
    await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
    assert.equal(branchAt(fx), fx.head);
    assert.equal(contentTree(fx, fx.head), treeOf(fx, fx.head));
    assert.ok(!exists(fx, 'junk.txt'));
  });

  it("to a snapshot ref (rollback_to): the worktree holds that snapshot's tree; the branch does not move", async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'src/a.txt': 'x\n', 'feature.txt': 'f\n' });
    const s = await fx.snaps.snapshot(fx.attempt, 'end');
    write(fx.rec.worktree, { 'feature.txt': 'later\n', 'more.txt': 'm\n', 'node_modules/p/i.js': 'dep\n' });
    await fx.snaps.snapshotAndReset(fx.card, s.ref);
    assert.equal(branchAt(fx), fx.head);
    assert.equal(contentTree(fx, fx.head), s.tree);
    assert.ok(exists(fx, 'node_modules/p/i.js'));
  });

  it('a ref the pipeline does not own is refused before anything is snapshotted or reset', async () => {
    const fx = await fixture();
    const other = seedPipeline(fx.store, { template: 'software', project: KEY, parent_task: fx.spawn });
    await fx.wt.ensureCard(other);
    const oa = startAttempt(fx.store, seedTask(fx.store, other, { node: 'implement', fn: 'produce', state: 'running' }));
    write(fx.wt.envFor(other).workTree!, { 'theirs.txt': 't\n' });
    const theirs = (await fx.snaps.snapshot(oa, 'end')).ref;
    const mine = (await fx.snaps.snapshot(fx.attempt, 'end')).ref;
    const unrecorded = `refs/fleet/${fx.card}/${fx.impl}/${fx.attempt}/9`;
    sh(fx.clone, ['update-ref', unrecorded, sh(fx.clone, ['rev-parse', theirs])]);
    write(fx.rec.worktree, { 'mine.txt': 'm\n' });
    const before = { files: untouched(fx), rows: rows(fx), branch: branchAt(fx) };
    for (const to of [theirs, unrecorded, `${mine}~1`, 'refs/heads/main', fx.head, 'gate ']) {
      await assert.rejects(fx.snaps.snapshotAndReset(fx.card, to), Error, to);
      assert.deepEqual({ files: untouched(fx), rows: rows(fx), branch: branchAt(fx) }, before, to);
    }
  });

  it("ownsRef: 'gate', or a ref recorded for an attempt of this root, and nothing else", async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'n.txt': 'n\n' });
    const mine = (await fx.snaps.snapshot(fx.attempt, 'end')).ref;
    let other: TaskId;
    do other = seedPipeline(fx.store, { project: KEY }); while (!String(other).startsWith(String(fx.card)));
    const ot = seedTask(fx.store, other, { node: 'implement' });
    const oa = startAttempt(fx.store, ot);
    const theirs = `refs/fleet/${other}/${ot}/${oa}/1`;
    fx.store.db.prepare('INSERT INTO snapshots (attempt, seq, ref, tree, created_at) VALUES (?, 1, ?, ?, 0)').run(oa, theirs, treeOf(fx, fx.head));
    assert.equal(fx.snaps.ownsRef(fx.card, 'gate'), true);
    assert.equal(fx.snaps.ownsRef(fx.card, mine), true);
    assert.equal(fx.snaps.ownsRef(other, theirs), true);
    assert.equal(fx.snaps.ownsRef(other, mine), false);
    for (const ref of [theirs, `refs/fleet/${fx.card}/${fx.impl}/${fx.attempt}/99`, `${mine}~1`, `${mine}^{tree}`, `${mine}/`, ` ${mine}`,
      mine.slice('refs/'.length), 'Gate', 'gate ', 'last_gate', '', `refs/fleet/${fx.card}`, `refs/heads/${fx.rec.branch}`]) {
      assert.equal(fx.snaps.ownsRef(fx.card, ref), false, JSON.stringify(ref));
    }
  });
});

describe('treeHash: write-tree over a temp index (§4 Loop detection)', { timeout: 60_000 }, () => {
  it('unchanged by touch, same bytes and ignored files; changed by an edit, back on its revert; writes nothing', async () => {
    const fx = await fixture();
    const h0 = await fx.snaps.treeHash(fx.card);
    assert.equal(h0, treeOf(fx, fx.head));
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(fx.rec.worktree, 'src', 'a.txt'), later, later);
    write(fx.rec.worktree, { 'README.md': BASE['README.md'], 'app.log': 'x\n', 'node_modules/p/i.js': 'dep\n', 'sub/y.tmp': 't\n' });
    const st = untouched(fx);
    assert.equal(await fx.snaps.treeHash(fx.card), h0);
    assert.deepEqual(untouched(fx), st);
    write(fx.rec.worktree, { 'src/a.txt': 'edited\n' });
    const h1 = await fx.snaps.treeHash(fx.card);
    assert.notEqual(h1, h0);
    assert.equal(h1, contentTree(fx, fx.head));
    assert.equal((await fx.snaps.snapshot(fx.attempt, 'park')).tree, h1);
    write(fx.rec.worktree, { 'src/a.txt': BASE['src/a.txt'] });
    assert.equal(await fx.snaps.treeHash(fx.card), h0);
  });

  it('incremental: one GIT_INDEX_FILE per root, outside the worktree, kept between calls with its stat cache', async () => {
    const fx = await fixture();
    const shim = gitShim(fx.root);
    const indexes = (calls: { env: Record<string, string> }[]) =>
      [...new Set(calls.map((c) => c.env.GIT_INDEX_FILE).filter((v): v is string => v !== undefined && v !== '__unset__'))];
    try {
      shim.arm();
      await fx.snaps.treeHash(fx.card);
      const first = indexes(shim.disarm());
      assert.equal(first.length, 1, `one temp index: ${first.join(', ')}`);
      const idx = path.resolve(first[0]!);
      assert.ok(fs.existsSync(idx), 'kept after the call');
      assert.ok(!idx.startsWith(fx.rec.worktree + path.sep) && idx !== path.join(fx.rec.gitDir, 'index'));
      write(fx.rec.worktree, { 'src/a.txt': 'edited\n' });
      shim.arm();
      await fx.snaps.treeHash(fx.card);
      const calls = shim.disarm();
      assert.deepEqual(indexes(calls).map((i) => path.resolve(i)), [idx], 'the same index on the next call');
      for (const c of calls) {
        const a = sub(c.args.slice(DEPTH.length));
        if (a[0] === 'read-tree') assert.ok(a.includes('-m') || a.includes('--reset'), `keeps the stat cache: ${a.join(' ')}`);
      }
    } finally {
      shim.restore();
    }
  });
});

describe('every git through run.ts git(); nothing planted runs (G43, G98)', { timeout: 60_000 }, () => {
  it("snapshot, treeHash and snapshotAndReset run under envFor's env after G98's listing; hooks silent; an fsmonitor refuses", async () => {
    const fx = await fixture();
    for (const h of ['post-index-change', 'reference-transaction', 'post-checkout']) plantHook(path.join(fx.clone, 'hooks'), h, fx.marker);
    const shim = gitShim(fx.root);
    try {
      write(fx.rec.worktree, { 'new.txt': 'n\n' });
      shim.arm();
      await fx.snaps.treeHash(fx.card);
      await fx.snaps.snapshot(fx.attempt, 'park');
      await fx.snaps.snapshotAndReset(fx.card, 'last_gate');
      assertThroughGit(shim.disarm(), fx.wt.envFor(fx.card));
    } finally {
      shim.restore();
    }
    assert.deepEqual(markerLines(fx.marker), []);
    gitTry(fx.clone, ['update-ref', 'refs/ctl', fx.head]);
    assert.ok(markerLines(fx.marker).includes('reference-transaction'), "control: the clone's hooks fire under plain git");
    fs.rmSync(fx.marker);
    sh(fx.clone, ['config', 'core.fsmonitor', markerScript(path.join(fx.root, 'fsm.sh'), fx.marker, 'fsmonitor')]);
    const n = rows(fx).length;
    await assert.rejects(fx.snaps.snapshot(fx.attempt, 'park'), /core\.fsmonitor/);
    await assert.rejects(fx.snaps.treeHash(fx.card), /core\.fsmonitor/);
    assert.equal(rows(fx).length, n);
    assert.deepEqual(markerLines(fx.marker), []);
  });
});
