// Shared fixture for sub-item 6c's tests (test/runners/{test-run,integrate,integrate-conflict}.test.ts;
// STEP-2-PLAN §3 6c). Not a test file (the runner's glob is `*.test.ts`), like fixture-6d.ts, whose
// workCommit the tests use; its node git shim is replaced here by gitShim() (below), for speed.
//
// What it gives a test:
// - fixture(): a state dir, the harness config with project KEY's merge.json set to unit_test UNIT
//   (`sh ./unit.sh`, a tracked script: red when conf.txt or src/a.txt holds RED, so what a branch commits
//   decides the run), inputs ['package.json']; a fleetd-shaped bare clone of FILES (optionally with a
//   gitlink vendor/lib whose committed .gitattributes names filter x, as test/git/commits.test.ts has it); a FakeClock store, 2b's GitWorktrees; a fake
//   bwrap (run.test.ts's: records nothing, runs the command after the line's `--` with exactly the
//   `--setenv` env and `--chdir`, mounts ignored) for a real 6a ScriptRunner where the sandbox is not the
//   point; DiskArtifacts; a marker file for "nothing from the repo ran".
// - seedSpec(): a spec pipeline with a running `cards` spawn node and its worktree ensured.
// - seedCard(): a software pipeline whose parent_task is that spawn node, its worktree ensured, its `card`
//   input artifact written (a citation list naming `text`), and a running node task (default integrate).
// - fakeBootstrap(): Pick<Bootstrapper, 'status' | 'inputs' | 'resync'> recording resync calls.
// - gitShim(): a /bin/sh `git` first on PATH for the file (fixture-6d.ts's node shim costs a node start per
//   git): it appends GIT_DIR (or `-` when unset), GIT_CONFIG_GLOBAL, argc and argv, NUL-separated, to
//   <dir>/git.log, then execs /usr/bin/git. fleetGit(sh, fx, gitDir?) reads back fleetd's runs (its
//   gitconfig), each with its index in the log and its args after the -c pairs.

import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import { DiskArtifacts, artifactFile } from '../../src/ports/artifacts.ts';
import type { BootstrapResult } from '../../src/runners/bootstrap/index.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { Fn, Performer, TaskId } from '../../src/domain.ts';
import type { IssueSpec } from '../../src/templates/ports.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { basicJson } from '../helpers/config-tree.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { fleetClone, scaf, sh } from '../helpers/git-repo.ts';

export const NODE = '/usr/bin/node';
export const SKIP: string | false = fs.existsSync(NODE) && fs.existsSync('/usr/bin/git') ? false : 'needs /usr/bin/node and /usr/bin/git';
export const KEY = 'local/afward/scratch';
export const UNIT = 'sh ./unit.sh';
export const UNIT_SH = '#!/bin/sh\nsleep 0.1\nif grep -q RED conf.txt src/a.txt; then echo "FAIL: a file says RED"; exit 1; fi\necho "unit: ok"\n';
/** Nine lines, so two hunks can conflict apart (lines 2 and 8). */
export const CONF = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n';
/** A binary file (NULs): a conflict on it has no markers. */
export const BIN = '\u0000\u0001base\u0000\n';
export const FILES: Record<string, string> = {
  'README.md': 'hello\n', 'src/a.txt': 'a\n', 'conf.txt': CONF, 'unit.sh': UNIT_SH,
  'package.json': '{"name":"scratch"}\n', '.gitignore': 'dist/\n', 'bin.dat': BIN,
};

export interface Fx {
  root: string; p: Paths; cfg: FleetConfig; store: Store; clock: FakeClock; wt: GitWorktrees;
  clone: string; src: string; home: string; bwrap: string; marker: string;
  artifacts: DiskArtifacts; raised: IssueSpec[]; issues: { raiseIssue(i: IssueSpec): void };
}

/** run.test.ts's fake bwrap: the command after `--`, with the `--setenv` env and `--chdir` cwd; mounts ignored. */
function fakeBwrap(file: string): string {
  fs.writeFileSync(file, `#!${NODE}
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
const cwd = argv[argv.indexOf('--chdir') + 1];
let i = argv.indexOf('--clearenv') + 1;
const env = {};
while (argv[i] === '--setenv') { env[argv[i + 1]] = argv[i + 2]; i += 3; }
if (argv[i] !== '--') { console.error('fake bwrap: no -- after the env'); process.exit(97); }
const cmd = argv.slice(i + 1);
const r = spawnSync(cmd[0], cmd.slice(1), { cwd, env, stdio: 'inherit' });
if (r.error) { console.error(String(r.error)); process.exit(98); }
process.exit(r.status === null ? 128 + require('node:os').constants.signals[r.signal] : r.status);
`, { mode: 0o755 });
  return file;
}

export function fixture(o: { gitlink?: boolean; merge?: Record<string, unknown> } = {}): Fx {
  const root = fs.realpathSync(tmpDir('fleetd-6c-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  const base = basicJson(`projects/${KEY}.merge.json`) as Record<string, unknown>;
  const cfg = loadHarnessConfig(root, { overlay: { merge: { [KEY]: { ...base, unit_test: UNIT, inputs: ['package.json'], ...o.merge } } } });
  assert.deepEqual(cfg.errors, [], 'fixture: the config loads cleanly');
  const c = fleetClone(path.join(p.projects, ...KEY.split('/')), path.join(root, 'src'), { files: FILES });
  if (o.gitlink === true) {
    scaf(path.join(c.src, 'vendor', 'lib'), { files: { '.gitattributes': '* filter=x\n', 'n.txt': 'n\n' } });
    sh(c.src, ['add', 'vendor/lib']);
    sh(c.src, ['commit', '-qm', 'gitlink']);
    sh(c.src, ['push', '-q', c.clone, 'main']);
  }
  const home = path.join(root, 'home');
  for (const d of [home, path.join(home, 'logins'), p.socketDir]) fs.mkdirSync(d, { recursive: true });
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const raised: IssueSpec[] = [];
  return {
    root, p, cfg, store, clock, wt: new GitWorktrees({ paths: p, store, config: () => cfg }),
    clone: c.clone, src: c.src, home, bwrap: fakeBwrap(path.join(root, 'bwrap')), marker: path.join(root, 'MARKER'),
    artifacts: new DiskArtifacts({ store, paths: p }), raised, issues: { raiseIssue: (i: IssueSpec) => { raised.push(i); } },
  };
}

/** A running (by default) node task in `root`'s pipeline. */
export function node(fx: Fx, root: TaskId, id: string, fn: Fn, performer: Performer, state: TaskRow['state'] = 'running'): TaskRow {
  const t = fx.store.tasks.insert({
    template: fx.store.pipelines.get(root)?.template ?? 'software', node: id, fn, root, state, performer,
    project: KEY, max_attempts: 2, budget_active_ms: 45 * 60_000, created_by: 'test',
  });
  return fx.store.tasks.get(t)!;
}

export interface Spec { root: TaskId; spawn: TaskId; rec: WorktreeRecord }
export async function seedSpec(fx: Fx): Promise<Spec> {
  const root = seedPipeline(fx.store, { template: 'spec', project: KEY });
  const spawn = seedTask(fx.store, root, { node: 'cards', fn: 'spawn', state: 'running' });
  return { root, spawn, rec: await fx.wt.ensureSpec(root) };
}

export interface Card { root: TaskId; rec: WorktreeRecord; task: TaskRow; text: string }
/** A card of `spec`, its worktree, its card artifact naming `text`, and a running `nodeId` task (default integrate). */
export async function seedCard(fx: Fx, spec: Spec, text: string, nodeId = 'integrate'): Promise<Card> {
  const root = seedPipeline(fx.store, { template: 'software', project: KEY, parent_task: spec.spawn });
  const rec = await fx.wt.ensureCard(root);
  const file = artifactFile(fx.p, root, 'card');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([{ header: text, citations: [{ path: 'conf.txt' }] }]));
  const performer: Performer = nodeId === 'integrate' ? { kind: 'script', name: 'integrate' } : { kind: 'script', name: 'test' };
  return { root, rec, task: node(fx, root, nodeId, nodeId === 'integrate' ? 'act' : 'check', performer), text };
}

/** A second running integrate task of the card (the one a later fix → review → integrate appends). */
export const nextIntegrate = (fx: Fx, card: Card): TaskRow => node(fx, card.root, 'integrate', 'act', { kind: 'script', name: 'integrate' });

/** Files written into a worktree (null deletes), uncommitted: what a worker leaves. */
export function edit(dir: string, files: Record<string, string | null>): void {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    if (body === null) fs.rmSync(f, { force: true });
    else {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, body);
    }
  }
}

/** The test's own git on a worktree record (GIT_DIR from the record, never the `.git` file; hooks off, so a planted hook's marker is fleetd's alone). */
export const wtGit = (rec: WorktreeRecord, args: string[]): string => sh(rec.worktree, args, {
  GIT_DIR: rec.gitDir, GIT_WORK_TREE: rec.worktree, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
});
export const headOf = (fx: Fx, branch: string): string => sh(fx.clone, ['rev-parse', `refs/heads/${branch}`]);
export const parents = (fx: Fx, commit: string): string[] => sh(fx.clone, ['rev-list', '--parents', '-n1', commit]).split(' ').slice(1);
export const show = (fx: Fx, rev: string, file: string): string => sh(fx.clone, ['show', `${rev}:${file}`]);
export const trailer = (fx: Fx, commit: string, key: string): string =>
  sh(fx.clone, ['log', '-1', `--format=%(trailers:key=${key},valueonly,unfold)`, commit]).trim();
export const statusOf = (rec: WorktreeRecord): string => wtGit(rec, ['status', '--porcelain', '--untracked-files=all']);

export interface FakeBootstrap {
  status(root: TaskId): BootstrapResult | undefined;
  inputs(root: TaskId): string[];
  resync(o: { root: TaskId; task: TaskId }): Promise<BootstrapResult>;
  bootstrap(o: { root: TaskId; kind: 'card' | 'spec' }): Promise<BootstrapResult>;
  resyncs: { root: TaskId; task: TaskId }[];
  bootstraps: { root: TaskId; kind: 'card' | 'spec' }[];
  /** 'resync' entries, pushed in call order; a rig adds its runs here too. */
  order: string[];
}
export function fakeBootstrap(o: { status?: BootstrapResult; resync?: BootstrapResult; bootstrap?: BootstrapResult } = {}): FakeBootstrap {
  const b: FakeBootstrap = {
    status: () => o.status ?? { ok: true, reports: [] },
    inputs: () => ['package.json'],
    resync: async (x) => { b.resyncs.push(x); b.order.push('resync'); return o.resync ?? { ok: true, reports: [] }; },
    bootstrap: async (x) => { b.bootstraps.push(x); b.order.push('bootstrap'); o.status = o.bootstrap ?? { ok: true, reports: [] }; return o.status; },
    resyncs: [], bootstraps: [], order: [],
  };
  return b;
}

/** The 1-based [start, end] line ranges of the conflict blocks (`<<<<<<<` .. `>>>>>>>`) in a file. */
export function markerRanges(file: string): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  fs.readFileSync(file, 'utf8').split('\n').forEach((l, i) => {
    if (l.startsWith('<<<<<<<')) start = i + 1;
    if (l.startsWith('>>>>>>>') && start > 0) { out.push([start, i + 1]); start = 0; }
  });
  return out;
}

// ---- the /bin/sh git shim ----

export interface GitShim { dir: string; log: string }
/** Call at file top level: the shim first on PATH for this file's process, restored after. */
export function gitShim(): GitShim {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'fleetd-6c-shim-')));
  const log = path.join(dir, 'git.log');
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nprintf '%s\\0' "\${GIT_DIR--}" "\${GIT_CONFIG_GLOBAL-}" "$#" "$@" >> '${log}'\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  let saved: string | undefined;
  before(() => { saved = process.env.PATH; process.env.PATH = `${dir}:${saved ?? '/usr/bin:/bin'}`; });
  after(() => { process.env.PATH = saved; fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, log };
}

export interface GitRec { i: number; gitDir?: string; global: string; argv: string[]; args: string[] }
/** Every git run so far, in order. */
export function gitRuns(g: GitShim): GitRec[] {
  let f: string[];
  try { f = fs.readFileSync(g.log, 'utf8').split('\0'); } catch { return []; }
  const out: GitRec[] = [];
  for (let k = 0; k + 2 < f.length;) {
    const n = Number(f[k + 2]);
    const argv = f.slice(k + 3, k + 3 + n);
    let j = 0;
    while (argv[j] === '-c') j += 2;
    out.push({ i: out.length, ...(f[k] !== '-' ? { gitDir: f[k] } : {}), global: f[k + 1]!, argv, args: argv.slice(j) });
    k += 3 + n;
  }
  return out;
}
const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
/** fleetd's git runs (its gitconfig), on a git dir when given. */
export function fleetGit(g: GitShim, fx: Fx, gitDir?: string): GitRec[] {
  const want = gitDir === undefined ? undefined : realOr(gitDir);
  return gitRuns(g).filter((x) => x.global === fx.p.gitconfig && (want === undefined || (x.gitDir !== undefined && realOr(x.gitDir) === want)));
}
export const mergeHead = (gitDir: string): string | undefined => { try { return fs.readFileSync(path.join(gitDir, 'MERGE_HEAD'), 'utf8').trim(); } catch { return undefined; } };
export const assertFleetdAuthored = (fx: Fx, c: string): void =>
  assert.equal(sh(fx.clone, ['log', '-1', '--format=%an <%ae>|%cn <%ce>', c]), 'fleetd <fleetd@localhost>|fleetd <fleetd@localhost>');
/** A regular file under the task's artifact dir whose text matches. */
export function assertReport(fx: Fx, task: TaskId, report: string, pattern: RegExp): void {
  assert.ok(fs.realpathSync(report).startsWith(fs.realpathSync(path.join(fx.p.tasks, String(task), 'artifacts')) + path.sep), `${report} is in the artifact dir`);
  assert.ok(fs.lstatSync(report).isFile());
  assert.match(fs.readFileSync(report, 'utf8'), pattern);
}
