// 6a: the script-run framework (STEP-2-PLAN §2.6, §3 6a; DESIGN §4 Bootstrap "Script runs change no
// tracked file", Integrate "one integrate at a time per spec", §6 Sandboxes "Script runs", §11a "integrate,
// land, merge, bootstrap and test runs"; G43 as amended by G98; G131). Unit level: a fake bwrap binary
// (a node script written per test) records its argv and its own env, then runs the command after the
// line's `--` with exactly the `--setenv` pairs as env and `--chdir` as cwd, ignoring every mount. The
// worktrees are real (2b's GitWorktrees over a fleetClone), so the tracked-change check is real git. The
// real sandbox is test/integration/runners.int.test.ts.
//
// Seam (src/runners/run.ts). §2.6's `run(s)` cannot reach paths, envFor or the proxy, so it is a method
// (G170), and RunSpec/RunResult gain fields (added, none changed):
//   export const RUN_TIMEOUT_MS: number;               // default timeoutMs
//   export const DEFAULT_PATH: string;                 // PATH inside when deps.path is absent; holds /usr/bin
//   export interface RunSpec {
//     task: TaskRow;                 // the report's task: <paths.tasks>/<task.id>/reports/
//     root: TaskId;                  // added (G171): the pipeline root whose record names the worktree;
//                                    //   integrate's task is the card's, its worktree the spec's
//     name: string; line: 'script' | 'net'; cwd: string; command: string[];
//     env?: Record<string, string>; allow?: string[]; lockfileOk?: string[];   // repo-relative paths
//     timeoutMs?: number;                                                      // added
//     ro?: string[]; rw?: string[]; homeBinds?: { path: string; rw: boolean }[]; // added: passed through (6b's caches)
//   }
//   export interface RunResult {
//     ok: boolean; code: number; report: string; trackedChanges: string[];  // sorted, repo-relative
//     reason?: string;               // added (G172): set exactly when !ok
//     refused?: string[];            // added: a net run's EgressBox.close() list
//   }
//   export interface RunDeps {
//     paths: Paths; worktrees: Pick<Worktrees, 'envFor'>;
//     home: string;                  // LineSpec.home and HOME inside
//     bwrap?: string;                // the binary; default /usr/bin/bwrap
//     path?: string;                 // PATH inside; default DEFAULT_PATH
//     egress?: Pick<EgressProxy, 'open'>;   // required for line 'net'
//     node?: string;                 // passed to netLine
//     lines?: { script?: typeof scriptLine; net?: typeof netLine };  // default bwrap.ts's; a test wraps them
//   }
//   export class ScriptRunner {
//     constructor(d: RunDeps);
//     run(s: RunSpec): Promise<RunResult>;
//     exclusive<T>(root: TaskId, fn: () => Promise<T>): Promise<T>;   // the per-worktree mutex, for 6c
//   }
//
// Rules pinned here:
//   - Line: `script` builds lines.script (3b's scriptLine), `net` lines.net (netLine) with the box that
//     egress.open(id, allow) gave, and bwrap receives exactly that argv. The LineSpec: cwd as given; rw is
//     exactly the worktree plus s.rw (nothing else writable); ro holds the repo's common git dir (the
//     clone), read-only as ESA binds a worker's (X5; G131, G156), plus s.ro; homeBinds s.homeBinds; masked
//     holds paths.configDir, paths.socketDir and <home>/logins (step 1's ESA masks, router/esa-config.ts);
//     home deps.home. [§6 Sandboxes "Script runs"; §11a]
//   - Env: built, never inherited [§11a "builds the environment from scratch"]: PATH (deps.path), HOME
//     (deps.home), at most LANG, LC_ALL, TERM, TMPDIR besides, then s.env verbatim. Nothing of fleetd's
//     process env reaches the command or bwrap itself (canaries below).
//   - Report: the command's stdout and stderr go to <paths.tasks>/<task.id>/reports/<name>-<n>.log, n from
//     1, one more than the highest n already on disk for that name (so a restart never overwrites); a dir
//     entry of any kind at a name is never written through. `report` is that absolute path. A name that
//     is empty, `.`, `..`, or holds `/` or a control character is refused. Output before a kill is kept.
//   - Outcome: ok exactly when the command exited 0 and the run changed no tracked file. A non-zero exit
//     gives that code; a timeout (timeoutMs, default RUN_TIMEOUT_MS) SIGKILLs the whole process group, gives
//     code -1 with a reason naming the timeout.
//   - Tracked-change check [§4 Bootstrap]. It is before/after, not `git status` after alone: pre-judge runs
//     over the worker's uncommitted edits (workers never commit; judge-card is the gate that commits, §4
//     Outcomes and gates), integrate after `merge --no-commit`, resync mid-attempt, so three of the five run
//     kinds start dirty (G173). Under the mutex, just before the spawn, fleetd takes the content and mode
//     of every tracked path (in HEAD or the worktree's index); after the command (any exit, a timeout too)
//     again. A tracked path that differs is named in trackedChanges and fails the run, unless it is in
//     lockfileOk (repo-relative paths, matched whole, never by basename). Its type counts: a symlink or a
//     FIFO in place of a file is a change, named (a special file is a change, not a rejection). Dirty before
//     and untouched is not a change; touched with the same bytes is not; mtime alone is not. Both pictures go through run.ts's git() with deps.worktrees.envFor(root): G98's check
//     runs, and the worktree's `.git` file is never read. The check never changes the worktree's index.
//   - Untracked files: ignored ones (`.gitignore`) never count. Untracked, not ignored ones, new or changed
//     by the run, do not fail it: DESIGN §4 says "a tracked change", and leaves "that residual ... to the
//     policy, the judges and the merge report". The next gate's `git add -A` commits them, so G174 asks for
//     them in the result, and that dep dirs be ignored before a bootstrap.
//   - Mutex: one run at a time per root (per worktree; for a spec this is §4's "one integrate at a time per
//     spec"), held from the baseline through the post-check, shared by every ScriptRunner on the same
//     paths.stateDir; runs on different roots overlap. exclusive(root, fn) holds it for fn; run() inside it
//     for the same root goes at once (6c's integrate holds it across merge, test and commit). A run or fn
//     that rejects, or times out, releases it.
//   - Rejections (infrastructure faults, never ok:false; as git() and ensure* do): a bad name; `allow` on a
//     script line; a net line with no or empty allow, or no egress; a cwd whose real path is outside the
//     root's worktree; a root with no worktree record; a G98 refusal at either picture (nothing from the
//     repo runs; refused at the baseline, nothing is spawned); bwrap failing to spawn.
//   - Net: egress.open once with an id and exactly s.allow; the box's close() after the command (a timeout
//     too); its list is `refused`.
//
// Left open: the report's own lines (a header, the reason); report dir modes; the egress id; the port; the
// order of masks and binds; whether s.env may override PATH or HOME; RUN_TIMEOUT_MS's value; what a
// rejected run leaves in the reports dir; whether trackedChanges reports lockfile rewrites elsewhere; G143's
// cache layout (a writable tmpfs at the cache root), which 3b's LineSpec cannot express yet (G175, 6b's).
//
// Until src/runners/run.ts exists this file fails to import.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DEFAULT_PATH, RUN_TIMEOUT_MS, ScriptRunner, type RunDeps, type RunSpec } from '../../src/runners/run.ts';
import { FORWARDER, SANDBOX_PROXY_SOCKET, netLine, scriptLine, type LineSpec, type NetSpec } from '../../src/sandbox/bwrap.ts';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { TaskId } from '../../src/domain.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { fleetClone, markerLines, markerScript, sh, until } from '../helpers/git-repo.ts';

const NODE = '/usr/bin/node';
const SKIP: string | false = fs.existsSync(NODE) ? false : `${NODE} is absent (the fake bwrap's interpreter)`;
const KEY = 'local/afward/scratch';
const FILES = {
  'README.md': 'hello\n', 'src/a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n',
  'package-lock.json': '{"lockfileVersion":3}\n', 'src/package-lock.json': '{"lockfileVersion":3}\n', '.gitignore': 'node_modules/\ndist/\n',
};
const ENV_EXTRA = new Set(['LANG', 'LC_ALL', 'TERM', 'TMPDIR']);
const CANARIES = { FLEET_RUN_CANARY: 'leaked', ANTHROPIC_API_KEY: 'sk-canary' } as const;

const saved: Record<string, string | undefined> = {};
before(() => { for (const [k, v] of Object.entries(CANARIES)) { saved[k] = process.env[k]; process.env[k] = v; } });
after(() => { for (const k of Object.keys(CANARIES)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

/** A fake bwrap: records { argv, env } to <rec>/<pid>.json, then runs the line's command (mounts ignored). */
function fakeBwrap(file: string, rec: string): string {
  fs.writeFileSync(file, `#!${NODE}
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
fs.writeFileSync(path.join(${JSON.stringify(rec)}, process.pid + '.json'), JSON.stringify({ argv, env: process.env }));
const cwd = argv[argv.indexOf('--chdir') + 1];
let i = argv.indexOf('--clearenv') + 1;
const env = {};
while (argv[i] === '--setenv') { env[argv[i + 1]] = argv[i + 2]; i += 3; }
if (argv[i] !== '--') { console.error('fake bwrap: no -- after the env'); process.exit(97); }
let cmd = argv.slice(i + 1);
if (String(cmd[1]).endsWith('forwarder.mjs')) cmd = cmd.slice(5); // netLine: node FORWARDER port socket -- cmd
const r = spawnSync(cmd[0], cmd.slice(1), { cwd, env, stdio: 'inherit' });
if (r.error) { console.error(String(r.error)); process.exit(98); }
process.exit(r.status === null ? 128 + require('node:os').constants.signals[r.signal] : r.status);
`, { mode: 0o755 });
  return file;
}

interface Spec { root: TaskId; task: TaskRow; rec: WorktreeRecord }
interface Fx {
  root: string; p: Paths; store: Store; wt: GitWorktrees; clone: string; home: string; rec: string; bwrap: string;
  marker: string; lines: (LineSpec | NetSpec)[]; built: string[][]; envFor: TaskId[];
  deps(o?: Partial<RunDeps>): RunDeps; runner(o?: Partial<RunDeps>): ScriptRunner;
}

function fixture(): Fx {
  const root = fs.realpathSync(tmpDir('fleetd-run-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  const cfg = loadHarnessConfig(root);
  assert.equal(cfg.projects.get(KEY)?.merge?.target, 'main', 'harness: the project targets main');
  const clone = path.join(p.projects, ...KEY.split('/'));
  fleetClone(clone, path.join(root, 'src'), { files: FILES });
  const store = memoryStore();
  const wt = new GitWorktrees({ paths: p, store, config: () => cfg });
  const home = path.join(root, 'home');
  const rec = path.join(root, 'rec');
  for (const d of [home, path.join(home, 'logins'), rec, p.socketDir]) fs.mkdirSync(d, { recursive: true });
  const bwrap = fakeBwrap(path.join(root, 'bwrap'), rec);
  const lines: (LineSpec | NetSpec)[] = [];
  const built: string[][] = [];
  const envFor: TaskId[] = [];
  const keep = (a: string[]) => { built.push(a); return a; };
  const deps = (o: Partial<RunDeps> = {}): RunDeps => ({
    paths: p, home, bwrap, path: '/usr/bin:/bin',
    worktrees: { envFor: (r: TaskId) => { envFor.push(r); return wt.envFor(r); } },
    lines: { script: (s: LineSpec) => { lines.push(s); return keep(scriptLine(s)); }, net: (s: NetSpec) => { lines.push(s); return keep(netLine(s)); } },
    ...o,
  });
  return { root, p, store, wt, clone, home, rec, bwrap, marker: path.join(root, 'MARKER'), lines, built, envFor, deps, runner: (o) => new ScriptRunner(deps(o)) };
}

async function newSpec(fx: Fx): Promise<Spec> {
  const root = seedPipeline(fx.store, { template: 'spec', project: KEY });
  const node = seedTask(fx.store, root, { node: 'land', fn: 'act', state: 'running' });
  return { root, task: fx.store.tasks.get(node)!, rec: await fx.wt.ensureSpec(root) };
}

function rs(fx: Fx, s: Spec, cmd: string, o: Partial<RunSpec> = {}): RunSpec {
  return { task: s.task, root: s.root, name: 'test', line: 'script', cwd: s.rec.worktree, command: ['/bin/sh', '-c', cmd], env: { T: fx.root }, ...o };
}

function records(fx: Fx): { argv: string[]; env: Record<string, string> }[] {
  return fs.readdirSync(fx.rec).map((f) => JSON.parse(fs.readFileSync(path.join(fx.rec, f), 'utf8')));
}
/** git under the test's env on the worktree's recorded admin dir (as a worker's checkout would be). */
const wgit = (s: Spec, args: string[]) => sh(s.rec.worktree, args, { GIT_DIR: s.rec.gitDir, GIT_WORK_TREE: s.rec.worktree });
const real = (p: string) => fs.realpathSync(p);
const reportsOf = (fx: Fx, task: TaskRow) => path.join(fx.p.tasks, String(task.id), 'reports');

describe('ScriptRunner.run: the line, the env, the report, the outcome', { skip: SKIP, timeout: 60_000 }, () => {
  it('runs scriptLine over the worktree: rw only the worktree, the clone ro, the masks, fleetd\'s env', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const extra = path.join(fx.root, 'cache');
    const extraRw = path.join(fx.root, 'cache-rw');
    fs.mkdirSync(extra);
    fs.mkdirSync(extraRw);
    const hb = [{ path: path.join(fx.home, '.cargo', 'bin'), rw: false }];   // 7g: ~/.cargo itself is refused (G544)
    fs.mkdirSync(hb[0]!.path, { recursive: true });
    const r = await fx.runner().run(rs(fx, s, 'echo out; echo err >&2; env > "$T/env.txt"', { env: { T: fx.root, FOO: 'bar' }, ro: [extra], rw: [extraRw], homeBinds: hb }));
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.code, 0);
    assert.deepEqual(r.trackedChanges, []);
    assert.equal(r.reason, undefined);
    assert.equal(fx.lines.length, 1);
    const l = fx.lines[0]!;
    assert.equal(l.cwd, s.rec.worktree);
    assert.deepEqual(new Set(l.rw.map(real)), new Set([real(s.rec.worktree), real(extraRw)]), 'nothing but the worktree and RunSpec.rw is writable');
    assert.ok(l.ro.map(real).includes(real(fx.clone)), 'the common git dir is bound read-only (G131)');
    assert.ok(l.ro.map(real).includes(real(extra)), 'RunSpec.ro passes through');
    assert.deepEqual(l.homeBinds, hb);
    for (const m of [fx.p.configDir, fx.p.socketDir, path.join(fx.home, 'logins')]) assert.ok(l.masked.includes(m), `masks ${m}`);
    assert.equal(l.home, fx.home);
    assert.deepEqual(l.command, ['/bin/sh', '-c', 'echo out; echo err >&2; env > "$T/env.txt"']);
    assert.equal(l.env.PATH, '/usr/bin:/bin');
    assert.equal(l.env.HOME, fx.home);
    assert.equal(l.env.FOO, 'bar');
    for (const k of Object.keys(l.env)) assert.ok(['PATH', 'HOME', 'T', 'FOO'].includes(k) || ENV_EXTRA.has(k), `unexpected env key ${k}`);
    const [b] = records(fx);
    assert.deepEqual(b!.argv, fx.built[0], "bwrap gets the argv scriptLine built");
    assert.deepEqual(fx.built[0], scriptLine(l), 'for that spec');
    for (const k of Object.keys(CANARIES)) {
      assert.equal(b!.env[k], undefined, `bwrap itself is not given ${k} from fleetd's env`);
      assert.equal(l.env[k], undefined);
    }
    const inside = fs.readFileSync(path.join(fx.root, 'env.txt'), 'utf8');
    assert.doesNotMatch(inside, /FLEET_RUN_CANARY|ANTHROPIC_API_KEY/);
    assert.equal(r.report, path.join(reportsOf(fx, s.task), 'test-1.log'));
    const out = fs.readFileSync(r.report, 'utf8');
    assert.match(out, /out/);
    assert.match(out, /err/, 'stderr goes to the report too');
    assert.ok(DEFAULT_PATH.split(':').includes('/usr/bin'));
    assert.ok(Number.isInteger(RUN_TIMEOUT_MS) && RUN_TIMEOUT_MS > 0);
  });

  it('a non-zero exit is ok: false with that code and a reason', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const r = await fx.runner().run(rs(fx, s, 'echo red; exit 3'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 3);
    assert.match(r.reason ?? '', /3/);
    assert.match(fs.readFileSync(r.report, 'utf8'), /red/);
  });

  it('a timeout kills the whole group: code -1, the reason, the output so far, the mutex free', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner();
    const t0 = Date.now();
    // SIGTERM is ignored by the shell and (inherited) by the sleep: only a SIGKILL of the group ends them.
    const r = await runner.run(rs(fx, s, `trap '' TERM; echo before; sleep 30 & echo $! > "$T/pid"; wait`, { timeoutMs: 3000 }));
    assert.ok(Date.now() - t0 < 10_000, 'it did not wait for the command');
    assert.equal(r.ok, false);
    assert.equal(r.code, -1);
    assert.match(r.reason ?? '', /timed out/i);
    assert.match(fs.readFileSync(r.report, 'utf8'), /before/, 'output before the kill is kept');
    assert.ok(fs.existsSync(path.join(fx.root, 'pid')), 'harness: the command got as far as the pid file');
    const pid = Number(fs.readFileSync(path.join(fx.root, 'pid'), 'utf8'));
    const gone = () => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.startsWith('Z'); } catch { return true; } };
    assert.ok(await until(gone, 3000), `the backgrounded sleep ${pid} (a grandchild of bwrap) was killed with the group`);
    assert.equal((await runner.run(rs(fx, s, 'true'))).ok, true, 'the next run on the root goes');
  });

  it('reportCapBytes: output past the cap kills the group, the report keeps the cap (6a impl review 1)', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const t0 = Date.now();
    const r = await fx.runner({ reportCapBytes: 65_536 }).run(rs(fx, s, 'yes', { timeoutMs: 20_000 }));
    assert.ok(Date.now() - t0 < 10_000, 'killed for its output, not by the timeout');
    assert.equal(r.ok, false);
    assert.equal(r.code, -1);
    assert.match(r.reason ?? '', /output/);
    assert.equal(fs.statSync(r.report).size, 65_536);
  });

  it('names reports <name>-<n>.log per task, n from disk, never writing through an entry', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner();
    const dir = reportsOf(fx, s.task);
    assert.equal(path.basename((await runner.run(rs(fx, s, 'echo one'))).report), 'test-1.log');
    assert.equal(path.basename((await runner.run(rs(fx, s, 'echo two'))).report), 'test-2.log');
    assert.equal(path.basename((await runner.run(rs(fx, s, 'true', { name: 'build' }))).report), 'build-1.log');
    assert.match(fs.readFileSync(path.join(dir, 'test-1.log'), 'utf8'), /one/, 'the first report is untouched');
    fs.writeFileSync(path.join(dir, 'test-7.log'), 'old\n');
    assert.equal(path.basename((await runner.run(rs(fx, s, 'true'))).report), 'test-8.log', 'a restart counts from disk');
    assert.equal(fs.readFileSync(path.join(dir, 'test-7.log'), 'utf8'), 'old\n');
    const victim = path.join(fx.root, 'victim');
    fs.writeFileSync(victim, 'keep\n');
    fs.symlinkSync(victim, path.join(dir, 'lint-1.log'));
    assert.equal(path.basename((await runner.run(rs(fx, s, 'echo through', { name: 'lint' }))).report), 'lint-2.log');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n', 'never written through a symlink');
  });

  it('reports under the task, checks the root\'s worktree: an integrate-shaped run (card task, spec worktree)', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const spawn = seedTask(fx.store, s.root, { node: 'cards', fn: 'spawn', state: 'running' });
    const card = seedPipeline(fx.store, { template: 'software', project: KEY, parent_task: spawn });
    const integrate = fx.store.tasks.get(seedTask(fx.store, card, { node: 'integrate', fn: 'act', state: 'running' }))!;
    const r = await fx.runner().run({ ...rs(fx, s, 'echo x >> b.txt'), task: integrate });
    assert.equal(r.report, path.join(reportsOf(fx, integrate), 'test-1.log'));
    assert.deepEqual(r.trackedChanges, ['b.txt'], 'the spec worktree was checked');
    assert.ok(fx.envFor.length > 0 && fx.envFor.every((id) => id === s.root), 'envFor(root), never the task\'s root');
  });
});

type Row = { name: string; pre?: (fx: Fx, s: Spec) => void; cmd: string; lockfileOk?: string[]; ok: boolean; changes: string[]; code?: number };
const write = (s: Spec, rel: string, body: string) => fs.writeFileSync(path.join(s.rec.worktree, rel), body);

const STATUS: Row[] = [
  { name: 'nothing changed', cmd: 'true', ok: true, changes: [] },
  { name: 'a tracked edit', cmd: 'echo x >> b.txt', ok: false, changes: ['b.txt'] },
  { name: 'a deletion', cmd: 'rm c.txt', ok: false, changes: ['c.txt'] },
  { name: 'a rename names the old path (the new one is untracked)', cmd: 'mv c.txt d.txt', ok: false, changes: ['c.txt'] },
  { name: 'a mode change', cmd: 'chmod +x b.txt', ok: false, changes: ['b.txt'] },
  { name: 'touched only (mtime)', cmd: 'touch b.txt', ok: true, changes: [] },
  { name: 'removed and put back byte-identical', cmd: 'mv c.txt c.bak && mv c.bak c.txt', ok: true, changes: [] },
  { name: 'several, sorted', cmd: 'echo x >> src/a.txt; echo x >> b.txt', ok: false, changes: ['b.txt', 'src/a.txt'] },
  { name: 'the listed lockfile', cmd: 'echo "{}" > package-lock.json', lockfileOk: ['package-lock.json'], ok: true, changes: [] },
  { name: 'the listed lockfile and another file', cmd: 'echo "{}" > package-lock.json; echo x >> b.txt', lockfileOk: ['package-lock.json'], ok: false, changes: ['b.txt'] },
  { name: 'a lockfile not listed', cmd: 'echo "{}" > package-lock.json', ok: false, changes: ['package-lock.json'] },
  { name: 'ignored output', cmd: 'mkdir -p node_modules/x dist && echo 1 > node_modules/x/i.js && echo 2 > dist/o.js', ok: true, changes: [] },
  { name: 'a new untracked, not ignored file (G174)', cmd: 'echo n > notes.txt', ok: true, changes: [] },
  { name: 'a non-zero exit with a change: both', cmd: 'echo x >> b.txt; exit 3', ok: false, changes: ['b.txt'], code: 3 },
  // Dirty before the run: the worker's uncommitted work (pre-judge), a merge --no-commit (integrate).
  { name: 'dirty before, untouched', pre: (_fx, s) => write(s, 'src/a.txt', 'worker\n'), cmd: 'true', ok: true, changes: [] },
  { name: 'dirty before, another file changed', pre: (_fx, s) => write(s, 'src/a.txt', 'worker\n'), cmd: 'echo x >> b.txt', ok: false, changes: ['b.txt'] },
  { name: 'dirty before, changed further', pre: (_fx, s) => write(s, 'src/a.txt', 'worker\n'), cmd: 'echo more >> src/a.txt', ok: false, changes: ['src/a.txt'] },
  { name: 'deleted by the worker, recreated by the run', pre: (_fx, s) => fs.rmSync(path.join(s.rec.worktree, 'c.txt')), cmd: 'echo c > c.txt', ok: false, changes: ['c.txt'] },
  { name: "a worker's untracked file changed by the run", pre: (_fx, s) => write(s, 'new.txt', 'w\n'), cmd: 'echo more >> new.txt', ok: true, changes: [] },
  { name: 'staged in the index, untouched', pre: (_fx, s) => { write(s, 'b.txt', 'merged\n'); wgit(s, ['add', 'b.txt']); }, cmd: 'true', ok: true, changes: [] },
  { name: 'removed from the index (a merge deleting it), recreated by the run', pre: (_fx, s) => { wgit(s, ['rm', '-q', 'c.txt']); }, cmd: 'echo c > c.txt', ok: false, changes: ['c.txt'] },
  { name: 'a FIFO in place of a tracked file: named, not a rejection', cmd: 'rm b.txt; mkfifo b.txt', ok: false, changes: ['b.txt'] },
  { name: 'a symlink in place of a tracked file, same bytes behind it', cmd: 'cp b.txt "$T/r"; rm b.txt; ln -s "$T/r" b.txt', ok: false, changes: ['b.txt'] },
  { name: 'lockfileOk matches the path, not the basename', cmd: 'echo "{}" > src/package-lock.json', lockfileOk: ['package-lock.json'], ok: false, changes: ['src/package-lock.json'] },
  { name: 'staged as new (in the index, not HEAD), changed by the run', pre: (_fx, s) => { write(s, 'e.txt', 'theirs\n'); wgit(s, ['add', 'e.txt']); }, cmd: 'echo x >> e.txt', ok: false, changes: ['e.txt'] },
  // 6a impl review 1: a listed lockfile is excused only as a regular file; sizes bound the hash cost.
  { name: 'a FIFO in place of a listed lockfile is named', cmd: 'rm package-lock.json; mkfifo package-lock.json', lockfileOk: ['package-lock.json'], ok: false, changes: ['package-lock.json'] },
  { name: 'a symlink in place of a listed lockfile is named', cmd: 'echo "{}" > "$T/r"; rm package-lock.json; ln -s "$T/r" package-lock.json', lockfileOk: ['package-lock.json'], ok: false, changes: ['package-lock.json'] },
  { name: 'a tracked file made a 1 TiB sparse file: named, never hashed', cmd: 'truncate -s 1T b.txt', ok: false, changes: ['b.txt'] },
  { name: 'a 1 TiB sparse tracked file before the run, untouched: not hashed, not a change', pre: (_fx, s) => { fs.truncateSync(path.join(s.rec.worktree, 'b.txt'), 2 ** 40); }, cmd: 'true', ok: true, changes: [] },
  { name: 'a 1 TiB sparse tracked file before the run, its mode changed: named', pre: (_fx, s) => { fs.truncateSync(path.join(s.rec.worktree, 'b.txt'), 2 ** 40); }, cmd: 'chmod +x b.txt', ok: false, changes: ['b.txt'] },
];

describe('the tracked-change check: before/after the command, through git() and envFor (G173)', { skip: SKIP, timeout: 120_000 }, () => {
  for (const row of STATUS) {
    it(row.name, async () => {
      const fx = fixture();
      const s = await newSpec(fx);
      row.pre?.(fx, s);
      const index = wgit(s, ['ls-files', '-s']);
      const r = await fx.runner().run(rs(fx, s, row.cmd, row.lockfileOk ? { lockfileOk: row.lockfileOk } : {}));
      assert.deepEqual(r.trackedChanges, row.changes);
      assert.equal(r.ok, row.ok, r.reason);
      if (row.code !== undefined) assert.equal(r.code, row.code);
      if (!row.ok && row.changes.length > 0) for (const c of row.changes) assert.ok((r.reason ?? '').includes(c), `the reason names ${c}`);
      assert.equal(wgit(s, ['ls-files', '-s']), index, "the check never changes the worktree's index");
      assert.ok(fx.envFor.includes(s.root));
    });
  }

  it('hashCapBytes: a file over the cap stands by its lstat identity (6a impl review 1, re-review)', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner({ hashCapBytes: 1 });
    assert.deepEqual((await runner.run(rs(fx, s, "printf 'c\\n' > b.txt"))).trackedChanges, ['b.txt'], 'a same-size rewrite over the cap is named (ctime)');
    assert.deepEqual((await runner.run(rs(fx, s, 'true'))).trackedChanges, [], 'untouched over the cap is not');
    assert.deepEqual((await runner.run(rs(fx, s, 'echo x >> b.txt'))).trackedChanges, ['b.txt'], 'a size change is');
    assert.deepEqual((await runner.run(rs(fx, s, 'chmod +x c.txt'))).trackedChanges, ['c.txt'], 'a mode change is');
  });

  it('hashBudgetBytes: files past the budget stand by identity, a same-size rewrite is still named (6a re-review)', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner({ hashBudgetBytes: 4 }); // under the default per-file cap, past the budget together
    const r = await runner.run(rs(fx, s, "printf 'x\\n' > b.txt; printf 'y\\n' > c.txt; printf 'z\\n' > src/a.txt"));
    assert.deepEqual(r.trackedChanges, ['b.txt', 'c.txt', 'src/a.txt']);
    assert.deepEqual((await runner.run(rs(fx, s, 'true'))).trackedChanges, [], 'nothing untouched is named');
    assert.deepEqual((await runner.run(rs(fx, s, 'echo "{}" > package-lock.json', { lockfileOk: ['package-lock.json'] }))).trackedChanges, [], 'a listed lockfile is hashed whatever the budget');
  });

  it("never reads the worktree's .git file: a run that points it at a decoy is checked on the record", async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const decoy = path.join(fx.root, 'decoy');
    fleetClone(path.join(decoy, 'clone'), path.join(decoy, 'src'));
    sh(path.join(decoy, 'src'), ['config', 'core.fsmonitor', markerScript(path.join(fx.root, 'fsm.sh'), fx.marker, 'decoy')]);
    const gitfile = `gitdir: ${path.join(decoy, 'src', '.git')}`;
    const r = await fx.runner().run(rs(fx, s, `printf '%s\\n' '${gitfile}' > .git; echo x >> b.txt`));
    assert.deepEqual(r.trackedChanges, ['b.txt']);
    assert.deepEqual(markerLines(fx.marker), [], "nothing of the decoy's config ran");
  });
});

describe('G98: nothing from the repo runs during the check', { skip: SKIP, timeout: 60_000 }, () => {
  it('a key planted before the run: rejects at the baseline, nothing spawned, nothing ran', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    sh(fx.clone, ['config', 'core.fsmonitor', markerScript(path.join(fx.root, 'fsm.sh'), fx.marker, 'fsm')]);
    wgit(s, ['status', '--porcelain']);
    assert.ok(markerLines(fx.marker).length > 0, 'control: plain git status runs the planted fsmonitor');
    fs.rmSync(fx.marker);
    await assert.rejects(fx.runner().run(rs(fx, s, 'true')), /core\.fsmonitor/);
    assert.deepEqual(records(fx), [], 'never spawned');
    assert.deepEqual(markerLines(fx.marker), []);
  });

  it('a key the run plants: rejects at the post-check, nothing ran, and the mutex is released', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner();
    const fsm = markerScript(path.join(fx.root, 'fsm.sh'), fx.marker, 'fsm');
    const plant = `git config --file '${path.join(fx.clone, 'config')}' core.fsmonitor '${fsm}'`;
    await assert.rejects(runner.run(rs(fx, s, plant)), /core\.fsmonitor/);
    assert.equal(records(fx).length, 1, 'the command ran');
    assert.deepEqual(markerLines(fx.marker), []);
    sh(fx.clone, ['config', '--unset', 'core.fsmonitor']);
    assert.equal((await runner.run(rs(fx, s, 'true'))).ok, true);
  });
});

describe('the per-worktree mutex', { skip: SKIP, timeout: 60_000 }, () => {
  const go = (fx: Fx) => path.join(fx.root, 'go');
  const gated = (fx: Fx, tag: string) => `mkdir "$T/held" || exit 9; touch "$T/${tag}-started"; while [ ! -f "$T/go" ]; do sleep 0.02; done; echo y >> c.txt; rmdir "$T/held"`;

  it('two runs on one root never overlap, baseline to post-check: neither sees the other\'s change', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const a = fx.runner().run(rs(fx, s, gated(fx, 'a')));
    assert.ok(await until(() => fs.existsSync(path.join(fx.root, 'a-started')), 10_000));
    const b = fx.runner().run(rs(fx, s, 'mkdir "$T/held" || exit 9; echo x >> b.txt; rmdir "$T/held"')); // another runner, same stateDir
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(records(fx).length, 1, 'the second has not spawned while the first holds the root');
    fs.writeFileSync(go(fx), '');
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual(ra.trackedChanges, ['c.txt'], 'the first sees only its own change');
    assert.deepEqual(rb.trackedChanges, ['b.txt'], "the second's baseline was taken after the first finished");
    assert.equal(rb.code, 0, 'never saw the first one\'s lock dir');
  });

  it('runs on different roots overlap', async () => {
    const fx = fixture();
    const [s1, s2] = [await newSpec(fx), await newSpec(fx)];
    const runner = fx.runner();
    const a = runner.run(rs(fx, s1, 'touch "$T/a-started"; i=0; while [ ! -f "$T/b-started" ]; do i=$((i+1)); [ $i -gt 400 ] && exit 7; sleep 0.02; done'));
    assert.ok(await until(() => fs.existsSync(path.join(fx.root, 'a-started')), 10_000));
    const b = runner.run(rs(fx, s2, 'touch "$T/b-started"'));
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(rb.ok, true, rb.reason);
    assert.equal(ra.code, 0, 'the first saw the second start while it ran');
  });

  it('exclusive(root, fn) holds the root for fn; run() inside it for that root goes at once', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner();
    let release!: () => void;
    const held = runner.exclusive(s.root, async () => {
      const inner = await runner.run(rs(fx, s, 'echo inner'));
      await new Promise<void>((r) => { release = r; });
      return inner;
    });
    assert.ok(await until(() => release !== undefined, 10_000), 'the inner run finished inside exclusive (no deadlock)');
    const outside = runner.run(rs(fx, s, 'true'));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(records(fx).length, 1, 'a run outside waits for exclusive');
    release();
    assert.equal((await held).ok, true);
    assert.equal((await outside).ok, true);
  });

  it('a run started by a timer set inside exclusive, after fn settled, waits its turn (6a impl review 1)', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner();
    let late: Promise<unknown> | undefined;
    await runner.exclusive(s.root, async () => { setTimeout(() => { late = runner.run(rs(fx, s, 'true')); }, 100); });
    let release!: () => void;
    const holder = runner.exclusive(s.root, () => new Promise<void>((r) => { release = r; }));
    assert.ok(await until(() => late !== undefined, 5000));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(records(fx).length, 0, 'the late run did not skip the mutex on the dead frame');
    release();
    await holder;
    assert.equal(((await late) as { ok: boolean }).ok, true);
  });

  it('a rejected run, a failed spawn and a throwing exclusive fn each release the root', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const runner = fx.runner();
    const broken = fx.runner({ bwrap: path.join(fx.root, 'no-such-bwrap') });
    const queued = [broken.run(rs(fx, s, 'true')), runner.run(rs(fx, s, 'true'))];
    await assert.rejects(queued[0]!);
    assert.equal((await queued[1]!).ok, true);
    await assert.rejects(runner.exclusive(s.root, async () => { throw new Error('boom'); }), /boom/);
    await assert.rejects(runner.run(rs(fx, s, 'true', { name: '../x' })));
    assert.equal((await runner.run(rs(fx, s, 'true'))).ok, true);
  });
});

describe('rejections: nothing spawned', { skip: SKIP, timeout: 60_000 }, () => {
  const rows: { name: string; spec: (fx: Fx, s: Spec, other: Spec) => RunSpec; deps?: (fx: Fx) => Partial<RunDeps>; err: RegExp }[] = [
    ...['', '.', '..', 'a/b', '../r', 'x\ny', 'x\0y'].map((n) => ({ name: `name ${JSON.stringify(n)}`, spec: (fx: Fx, s: Spec) => rs(fx, s, 'true', { name: n }), err: /name/i })),
    { name: 'allow on a script line', spec: (fx, s) => rs(fx, s, 'true', { allow: ['registry.npmjs.org:443'] }), err: /allow/ },
    { name: 'a net line with no allow', spec: (fx, s) => rs(fx, s, 'true', { line: 'net' }), err: /allow/ },
    { name: 'a net line with an empty allow', spec: (fx, s) => rs(fx, s, 'true', { line: 'net', allow: [] }), err: /allow/ },
    { name: 'a net line with no egress', spec: (fx, s) => rs(fx, s, 'true', { line: 'net', allow: ['registry.npmjs.org:443'] }), err: /egress|proxy/i },
    { name: 'a cwd outside the worktree', spec: (fx, s) => rs(fx, s, 'true', { cwd: fx.root }), err: /cwd|worktree/i },
    { name: "another root's worktree as cwd", spec: (fx, s, o) => rs(fx, s, 'true', { cwd: o.rec.worktree }), err: /cwd|worktree/i },
    { name: 'a cwd symlinked out of the worktree', spec: (fx, s) => { fs.symlinkSync(fx.root, path.join(s.rec.worktree, 'out')); return rs(fx, s, 'true', { cwd: path.join(s.rec.worktree, 'out') }); }, err: /cwd|worktree/i },
    { name: 'a root with no worktree record', spec: (fx, s) => rs(fx, s, 'true', { root: seedPipeline(fx.store, { template: 'spec', project: KEY }) }), err: /record|worktree/i },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const fx = fixture();
      const [s, other] = [await newSpec(fx), await newSpec(fx)];
      await assert.rejects(fx.runner(row.deps?.(fx)).run(row.spec(fx, s, other)), row.err);
      assert.deepEqual(records(fx), []);
    });
  }

  it('a cwd reaching the worktree through a symlink is fine (compared by real path)', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const alias = path.join(fx.root, 'alias');
    fs.symlinkSync(s.rec.worktree, alias);
    const r = await fx.runner().run(rs(fx, s, 'echo x >> b.txt', { cwd: alias }));
    assert.deepEqual(r.trackedChanges, ['b.txt']);
  });

  it('a subdir of the worktree is a fine cwd', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const r = await fx.runner().run(rs(fx, s, 'pwd > "$T/pwd"', { cwd: path.join(s.rec.worktree, 'src') }));
    assert.equal(r.ok, true, r.reason);
    assert.equal(fs.readFileSync(path.join(fx.root, 'pwd'), 'utf8').trim(), real(path.join(s.rec.worktree, 'src')));
  });
});

describe('net runs: through the egress box', { skip: SKIP, timeout: 60_000 }, () => {
  function fakeEgress(refused: string[]) {
    const dir = fs.mkdtempSync('/tmp/fleet-ru-'); // short: sun_path
    after(() => removeTree(dir));
    const calls = { open: [] as { id: string; allow: string[] }[], closed: 0, socket: '' };
    const egress = {
      open: async (id: string, allow: string[]) => {
        calls.open.push({ id, allow: [...allow] });
        const socket = path.join(dir, `${calls.open.length}.sock`);
        const srv = net.createServer();
        await new Promise<void>((r) => srv.listen(socket, r));
        calls.socket = socket;
        return { socket, close: async () => { calls.closed += 1; await new Promise<void>((r) => srv.close(() => r())); return [...refused]; } };
      },
    };
    return { calls, egress };
  }

  it('opens one box with exactly the allowlist, runs netLine through it, closes it, returns its refusals', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const { calls, egress } = fakeEgress(['evil.example.test:443']);
    const allow = ['registry.npmjs.org:443'];
    const r = await fx.runner({ egress }).run(rs(fx, s, 'env > "$T/env.txt"', { line: 'net', allow, name: 'fetch' }));
    assert.equal(r.ok, true, r.reason);
    assert.equal(calls.open.length, 1);
    assert.deepEqual(calls.open[0]!.allow, allow);
    assert.equal(calls.closed, 1);
    assert.deepEqual(r.refused, ['evil.example.test:443']);
    const l = fx.lines[0] as NetSpec;
    assert.equal(l.proxySocket, calls.socket);
    const [b] = records(fx);
    assert.deepEqual(b!.argv, fx.built[0], "bwrap gets the argv netLine built (the socket is gone once the box closes)");
    assert.ok(b!.argv.includes(FORWARDER) && b!.argv.includes(SANDBOX_PROXY_SOCKET));
    assert.match(fs.readFileSync(path.join(fx.root, 'env.txt'), 'utf8'), new RegExp(`^HTTPS_PROXY=http://127\\.0\\.0\\.1:${l.port}$`, 'm'));
  });

  it('closes the box after a timeout too', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const { calls, egress } = fakeEgress([]);
    const r = await fx.runner({ egress }).run(rs(fx, s, 'sleep 30', { line: 'net', allow: ['pypi.org:443'], timeoutMs: 400 }));
    assert.equal(r.ok, false);
    assert.equal(calls.closed, 1);
  });
});
