// run: fleetd's script runs (STEP-2-PLAN §2.6, §3 6a; DESIGN §4 Bootstrap "Script runs change no tracked
// file", Integrate "one integrate at a time per spec", §6 Sandboxes "Script runs", §11a; G43 as amended by
// G98; G131, G170–G175). The rules are pinned in the header of test/runners/run.test.ts; in short:
//
// - A run is one command in fleetd's bubblewrap line (3b's scriptLine, or netLine through an egress box
//   opened with exactly the run's allowlist) over the root's worktree: rw only the worktree plus what the
//   caller adds, the repo's common git dir read-only, step 1's masks, HOME an empty tmpfs. The env is built
//   (PATH, HOME, then the run's own), never inherited; bwrap itself gets PATH only.
// - Its stdout and stderr go to <tasks>/<task>/reports/<name>-<n>.log, n one past the highest on disk, the
//   file created O_EXCL|O_NOFOLLOW so nothing is overwritten or written through. fleetd writes nothing of
//   its own into it. The output is piped through a counter: past REPORT_CAP_BYTES the group is killed.
// - A timeout SIGKILLs bwrap's whole process group (bwrap runs with --die-with-parent, so the sandbox goes
//   with it); after any exit the group is killed too (kept: a no-op under the real line, it ends
//   stragglers of a line without a pid namespace, which would hold the output pipe and the worktree).
// - A tracked regular file over HASH_CAP_BYTES, past a picture's HASH_BUDGET_BYTES, or whose size changed
//   during the run, is not hashed: its lstat identity (dev, ino, size, mode, ctime and mtime in ns; ctime
//   cannot be set back, so any write shows) stands for it, and a `truncate -s 1T` cannot wedge the root. A listed lockfile is excused
//   only as a regular file (hashed) after the run, and a regular file or missing before.
// - The tracked-change check compares two pictures, taken under the mutex just before the spawn and after
//   the command: for every tracked path (HEAD's tree and the worktree's index, through git ls-tree and
//   ls-files), what `git add` would store, from the worktree's bytes and lstat. Each picture is built in a
//   temp index (never the worktree's): the entries go in through `update-index --index-info` with no stat
//   data, so every regular file and symlink is hashed again (`--info-only`: no objects written); a path
//   that is gone, beyond a non-directory or symlinked parent, unreadable, a directory or a special file is
//   pulled out with `--force-remove` and recorded by its kind (git would block on a FIFO or refuse the
//   rest). `--attr-source` is the empty tree, so no `.gitattributes` the run writes can normalise bytes
//   away; core.fileMode and core.symlinks are forced on, so a mode or a type change always shows. Every
//   git goes through run.ts's git() with the root's envFor (G98's check before each; the worktree's
//   `.git` file is never read).
// - One run at a time per root, module-wide by state dir; exclusive() holds a root across several steps
//   and a run inside it for that root goes at once (AsyncLocalStorage, a frame live only until its fn
//   settles, so a timer set inside it queues like anyone else). Rejections are infrastructure
//   faults: they never come back as ok:false.

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Paths } from '../daemon/paths.ts';
import type { TaskId } from '../domain.ts';
import type { EgressBox, EgressProxy } from '../egress/proxy.ts';
import { git, type GitEnv } from '../git/run.ts';
import type { Worktrees } from '../git/worktrees.ts';
import { netLine, scriptLine, type LineSpec, type NetSpec } from '../sandbox/bwrap.ts';
import type { TaskRow } from '../store/tasks.ts';

/** The default limit on one run's command. */
export const RUN_TIMEOUT_MS = 30 * 60_000;
/** PATH inside the sandbox when RunDeps.path is absent. */
export const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin';
/** A tracked regular file larger than this is not hashed: its lstat identity stands for it (RunDeps.hashCapBytes). */
export const HASH_CAP_BYTES = 512 * 1024 * 1024;
/** The most one picture hashes in all; files past it stand by lstat identity (RunDeps.hashBudgetBytes). */
export const HASH_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
/** The most a report takes; past it the run's group is SIGKILLed (RunDeps.reportCapBytes). */
export const REPORT_CAP_BYTES = 64 * 1024 * 1024;
/** The loopback port the forwarder listens on inside a net run's own network namespace (nothing else is there). */
const NET_PORT = 47613;
/** How long after bwrap exits its output pipes may stay open (a straggler outside its group) before fleetd closes them. */
const DRAIN_MS = 2000;
const DEFAULT_BWRAP = '/usr/bin/bwrap';
/** The empty tree, by object format: the attribute source that gives no attributes at all. */
const EMPTY_TREE: Readonly<Record<string, string>> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

export interface RunSpec {
  /** The report's task: <paths.tasks>/<task.id>/reports/. */
  task: TaskRow;
  /** The pipeline root whose record names the worktree (G171). */
  root: TaskId;
  name: string;
  line: 'script' | 'net';
  cwd: string;
  command: string[];
  env?: Record<string, string>;
  allow?: string[];
  /** Repo-relative paths a run may change, matched whole. */
  lockfileOk?: string[];
  timeoutMs?: number;
  ro?: string[];
  rw?: string[];
  homeBinds?: { path: string; rw: boolean }[];
  /** Dirs made an empty tmpfs before the ro binds inside them (G143's cache layout), passed to the LineSpec (G220). */
  tmpfs?: string[];
}

export interface RunResult {
  ok: boolean;
  code: number;
  report: string;
  /** Sorted, repo-relative. */
  trackedChanges: string[];
  /** Set exactly when !ok. */
  reason?: string;
  /** A net run's EgressBox.close() list. */
  refused?: string[];
}

export interface RunDeps {
  paths: Paths;
  worktrees: Pick<Worktrees, 'envFor'>;
  /** LineSpec.home and HOME inside. */
  home: string;
  /** Default /usr/bin/bwrap. */
  bwrap?: string;
  /** PATH inside; default DEFAULT_PATH. */
  path?: string;
  /** Required for line 'net'. */
  egress?: Pick<EgressProxy, 'open'>;
  /** Passed to netLine. */
  node?: string;
  lines?: { script?: typeof scriptLine; net?: typeof netLine };
  /** Default HASH_CAP_BYTES. */
  hashCapBytes?: number;
  /** Default HASH_BUDGET_BYTES. */
  hashBudgetBytes?: number;
  /** Default REPORT_CAP_BYTES. */
  reportCapBytes?: number;
}

/** The roots held, by `<stateDir>\0<root>`: each run or exclusive waits for the one before it. */
const queues = new Map<string, Promise<unknown>>();
/** One exclusive() frame: its key, live until its fn settles. */
interface Hold { key: string; live: boolean }
/**
 * The frames the current async context runs inside. The store outlives fn (a timer set inside it keeps
 * it), so a frame counts only while it is live.
 */
const holding = new AsyncLocalStorage<readonly Hold[]>();

/** A report name: a plain file-name stem. */
function nameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || name === '') return 'is empty';
  if (name === '.' || name === '..') return 'is a dot entry';
  if (name.includes('/')) return 'holds a /';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) return 'holds a control character';
  if (Buffer.byteLength(name) > 200) return 'is over 200 bytes';
  return undefined;
}

function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A real directory (no symlink) at `dir`, made if absent. */
function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`run: ${dir} is not a directory`);
}

/** Opens <dir>/<name>-<n>.log for writing, n one past the highest on disk; never an existing entry. */
function openReport(dir: string, name: string): { file: string; fd: number } {
  const re = new RegExp(`^${escapeRegExp(name)}-([0-9]+)\\.log$`);
  let n = 0;
  for (const entry of fs.readdirSync(dir)) {
    const m = re.exec(entry);
    if (m) n = Math.max(n, Number(m[1]));
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_APPEND;
  for (let tries = 0; ; tries++) {
    n += 1;
    const file = path.join(dir, `${name}-${n}.log`);
    try {
      return { file, fd: fs.openSync(file, flags, 0o640) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 1000) throw error;
    }
  }
}

/** What one tracked path is in the worktree, by lstat, with no parent followed through a symlink. */
type Kind = 'hash' | 'missing' | 'beyond-link' | 'unreadable' | 'dir' | 'fifo' | 'socket' | 'char-device' | 'block-device' | 'other';
/** A kind, with a regular file's size and lstat identity. */
interface Seen { kind: Kind; file?: { size: number; identity: string } }

function kindOf(wt: string, rel: string, parents: Map<string, boolean>): Seen {
  const k = statKind(wt, rel, parents);
  if (typeof k === 'string') return { kind: k };
  // ctime cannot be set back from userland, so any write or chmod changes this.
  const identity = `id:${k.dev} ${k.ino} ${k.size} ${k.mode.toString(8)} ${k.ctimeNs} ${k.mtimeNs}`;
  return { kind: 'hash', file: { size: Number(k.size), identity } };
}

function statKind(wt: string, rel: string, parents: Map<string, boolean>): Kind | fs.BigIntStats {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    let ok = parents.get(dir);
    if (ok === undefined) {
      try {
        ok = fs.lstatSync(path.join(wt, dir)).isDirectory();
      } catch {
        ok = false;
      }
      parents.set(dir, ok);
    }
    if (!ok) return 'beyond-link';
  }
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(path.join(wt, rel), { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    if (code === 'EACCES') return 'unreadable'; // a parent the run made unsearchable
    throw error;
  }
  if (st.isSymbolicLink()) return 'hash';
  if (st.isFile()) {
    try {
      fs.accessSync(path.join(wt, rel), fs.constants.R_OK);
      return st;
    } catch {
      return 'unreadable';
    }
  }
  if (st.isDirectory()) return 'dir';
  if (st.isFIFO()) return 'fifo';
  if (st.isSocket()) return 'socket';
  if (st.isCharacterDevice()) return 'char-device';
  if (st.isBlockDevice()) return 'block-device';
  return 'other';
}

/** `<mode> <oid> <stage>\t<path>` (ls-files -s -z) or `<mode> <type> <oid>\t<path>` (ls-tree -z) records. */
function parseEntries(out: string, ls: 'files' | 'tree'): { mode: string; oid: string; stage: string; path: string }[] {
  const entries = [];
  for (const rec of out.split('\0')) {
    if (rec === '') continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) throw new Error(`run: unexpected git ls-${ls} record ${JSON.stringify(rec)}`);
    const f = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (ls === 'files') entries.push({ mode: f[0]!, oid: f[1]!, stage: f[2]!, path: p });
    else entries.push({ mode: f[0]!, oid: f[2]!, stage: '0', path: p });
  }
  return entries;
}

interface Repo { env: GitEnv; worktree: string; commonDir: string; emptyTree: string }

/** The repo facts a run needs, through git() (G98's check runs). */
async function repoOf(env: GitEnv): Promise<Repo> {
  if (env.workTree === undefined) throw new Error(`run: the worktree record for ${env.gitDir} has no work tree`);
  const out = (await git(env, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-object-format'])).stdout.split('\n');
  const commonDir = out[0]?.trim() ?? '';
  const format = out[1]?.trim() ?? '';
  const emptyTree = EMPTY_TREE[format];
  if (!path.isAbsolute(commonDir) || emptyTree === undefined) {
    throw new Error(`run: git rev-parse gave no common dir or a format fleetd does not know: ${JSON.stringify(out)}`);
  }
  return { env, worktree: env.workTree, commonDir, emptyTree };
}

interface Picture { values: Map<string, string>; sizes: Map<string, number>; hashed: Set<string> }

/**
 * For every tracked path (HEAD's tree, the worktree's index, and `also`), what it is in the worktree now:
 * `<mode> <oid>` as `git add` would store its bytes, or its kind when git would not hash it. A regular
 * file is hashed only within the bounds; otherwise its lstat identity (`id:dev ino size mode ctimeNs
 * mtimeNs`, never of the `<mode> <oid>` form) stands for it. A file in `hashAlways` (the listed lockfiles)
 * is hashed up to `cap` in both pictures. The baseline hashes any other file up to `cap` while the
 * picture's hashed total stays within `budget`. After the run (`before` given), a file is hashed when
 * the baseline hashed it and its size is unchanged (so the total stays within the baseline's), when it is
 * in `hashAlways` and up to `cap`, or when it is new to the picture and fits both bounds; a file the
 * baseline did not hash is compared by identity again.
 */
async function picture(r: Repo, o: {
  cap: number; budget: number; also?: Iterable<string>; before?: Picture; hashAlways?: ReadonlySet<string>;
}): Promise<Picture> {
  const also = o.also ?? [];
  const head = await git(r.env, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { okCodes: [0, 1] });
  const tree = head.code === 0 ? parseEntries((await git(r.env, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'])).stdout, 'tree') : [];
  const index = parseEntries((await git(r.env, ['ls-files', '-s', '-z'])).stdout, 'files');
  // One stage-0 entry per path: the index's when it has one, else HEAD's, else an unmerged stage's.
  const entries = new Map<string, { mode: string; oid: string }>();
  for (const e of tree) entries.set(e.path, e);
  for (const e of index) if (e.stage !== '0' && !entries.has(e.path)) entries.set(e.path, e);
  for (const e of index) if (e.stage === '0') entries.set(e.path, e);
  const all = new Set([...entries.keys(), ...also]);

  const parents = new Map<string, boolean>();
  const result = new Map<string, string>();
  const sizes = new Map<string, number>();
  const hash: string[] = [];
  const pull: string[] = [];
  let total = 0;
  for (const p of all) {
    const { kind, file } = kindOf(r.worktree, p, parents);
    let value: string | undefined = kind === 'hash' ? undefined : kind;
    if (file !== undefined) {
      sizes.set(p, file.size);
      const b = o.before;
      let take: boolean;
      if (file.size > o.cap) take = false;
      else if (o.hashAlways?.has(p)) take = true;
      else if (b !== undefined && b.sizes.has(p)) take = b.hashed.has(p) && b.sizes.get(p) === file.size;
      else take = total + file.size <= o.budget;
      if (take) total += file.size;
      else value = file.identity;
    }
    if (value === undefined) hash.push(p);
    else {
      result.set(p, value);
      if (entries.has(p)) pull.push(p);
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-run-index-'));
  try {
    const t: GitEnv = { ...r.env, env: { ...r.env.env, GIT_INDEX_FILE: path.join(dir, 'index') } };
    const pre = ['-c', 'core.fileMode=true', '-c', 'core.symlinks=true', `--attr-source=${r.emptyTree}`];
    const z = (ps: string[]) => ps.map((p) => `${p}\0`).join('');
    // No stat data in these entries: the update below hashes every path again.
    const info = [...entries].map(([p, e]) => `${e.mode} ${e.oid}\t${p}\0`).join('');
    await git(t, [...pre, 'update-index', '-z', '--index-info'], { input: info });
    if (pull.length > 0) await git(t, [...pre, 'update-index', '--force-remove', '-z', '--stdin'], { input: z(pull) });
    if (hash.length > 0) await git(t, [...pre, 'update-index', '--add', '--info-only', '-z', '--stdin'], { input: z(hash) });
    // Only the hashed paths are left in the temp index.
    for (const e of parseEntries((await git(t, [...pre, 'ls-files', '-s', '-z'])).stdout, 'files')) {
      result.set(e.path, `${e.mode} ${e.oid}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const p of hash) if (!result.has(p)) throw new Error(`run: git did not hash the tracked path ${JSON.stringify(p)}`);
  return { values: result, sizes, hashed: new Set(hash) };
}

/** A regular file, hashed. */
const REGULAR = /^100(644|755) [0-9a-f]+$/;

/**
 * The paths whose values differ. A listed lockfile is excused only when it is a regular file after the run
 * and was one (or was missing, a lockfile the resolve writes again) before: a FIFO or a symlink there is
 * named, since 6b reads the file and the gate adds it.
 */
function changed(before: Map<string, string>, after: Map<string, string>, lockfileOk: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const [b, a] = [before.get(p), after.get(p)];
    if (b === a) continue;
    if (lockfileOk.has(p) && REGULAR.test(a ?? '') && (b === 'missing' || REGULAR.test(b ?? ''))) continue;
    out.push(p);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface Ended {
  code: number;
  signal: NodeJS.Signals | null;
  /** Why fleetd killed the group, when it did. */
  killed?: 'timeout' | 'output' | 'report-write';
  writeError?: string;
}

/**
 * Spawns bwrap in its own process group, its stdout and stderr piped into the report `fd` through a
 * counter. SIGKILLs the group on timeout, when the output passes `capBytes` (what fits is kept) or a write
 * to the report fails, and once more after bwrap exits (stragglers left in its group; a no-op under the
 * real line, whose --die-with-parent sandbox is gone with bwrap). Settles once both pipes are closed, or
 * DRAIN_MS after the exit.
 */
function runBwrap(bwrap: string, argv: string[], pathInside: string, fd: number, timeoutMs: number, capBytes: number): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const child = spawn(bwrap, argv, { cwd: '/', env: { PATH: pathInside }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let settled = false;
    let killed: Ended['killed'];
    let writeError: string | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let written = 0;
    let drain: NodeJS.Timeout | undefined;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // the group is gone
      }
    };
    const kill = (why: NonNullable<Ended['killed']>) => {
      killed ??= why;
      killGroup();
    };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onData = (b: Buffer) => {
      if (killed === 'output' || killed === 'report-write') return;
      const part = b.length > capBytes - written ? b.subarray(0, capBytes - written) : b;
      try {
        for (let off = 0; off < part.length;) off += fs.writeSync(fd, part, off);
      } catch (error) {
        writeError = (error as Error).message;
        kill('report-write');
        return;
      }
      written += part.length;
      if (part.length < b.length) kill('output');
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('error', (error) => {
      if (settled || child.pid !== undefined) return; // a spawned child ends with 'exit' and 'close'
      settled = true;
      clearTimeout(timer);
      reject(new Error(`run: ${bwrap} could not be started: ${error.message}`));
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      exit = { code, signal };
      killGroup();
      // A straggler outside the group holding a pipe does not hold the run.
      drain = setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); }, DRAIN_MS);
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain !== undefined) clearTimeout(drain);
      const { code, signal } = exit ?? { code: null, signal: null };
      const base = { signal, ...(killed !== undefined ? { killed } : {}), ...(writeError !== undefined ? { writeError } : {}) };
      if (killed !== undefined) resolve({ ...base, code: -1 });
      else if (code !== null) resolve({ ...base, code });
      else resolve({ ...base, code: 128 + (signal !== null ? os.constants.signals[signal] : 0) });
    });
  });
}

export class ScriptRunner {
  readonly #d: RunDeps;

  constructor(d: RunDeps) {
    this.#d = d;
  }

  /** Holds the root's turn for fn; a run() or exclusive() inside fn for the same root goes at once. */
  exclusive<T>(root: TaskId, fn: () => Promise<T>): Promise<T> {
    const key = `${this.#d.paths.stateDir}\0${String(root)}`;
    const held = (holding.getStore() ?? []).filter((h) => h.live);
    if (held.some((h) => h.key === key)) return fn();
    const hold: Hold = { key, live: true };
    const before = queues.get(key) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(() => holding.run([...held, hold], fn)).finally(() => { hold.live = false; });
    const tail = mine.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return mine;
  }

  async run(s: RunSpec): Promise<RunResult> {
    const bad = nameProblem(s.name);
    if (bad !== undefined) throw new Error(`run: report name ${JSON.stringify(s.name)} ${bad}`);
    if (s.line !== 'script' && s.line !== 'net') throw new Error(`run: unknown line ${JSON.stringify(s.line)}`);
    if (s.line === 'script' && s.allow !== undefined) throw new Error('run: a script line takes no allow list (it has no network)');
    if (s.line === 'net') {
      if (s.allow === undefined || s.allow.length === 0) throw new Error('run: a net line needs a non-empty allow list');
      if (this.#d.egress === undefined) throw new Error('run: a net line needs the egress proxy, and none was given');
    }
    if (!Array.isArray(s.command) || s.command.length === 0) throw new Error('run: the command is empty');
    const timeoutMs = s.timeoutMs ?? RUN_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`run: timeoutMs ${String(timeoutMs)} is not a positive integer`);
    for (const [k, v] of [['hashCapBytes', this.#d.hashCapBytes], ['hashBudgetBytes', this.#d.hashBudgetBytes], ['reportCapBytes', this.#d.reportCapBytes]] as const) {
      if (v !== undefined && (!Number.isSafeInteger(v) || v <= 0)) throw new Error(`run: ${k} ${String(v)} is not a positive integer`);
    }
    return this.exclusive(s.root, () => this.#run(s, timeoutMs));
  }

  async #run(s: RunSpec, timeoutMs: number): Promise<RunResult> {
    const d = this.#d;
    const env = d.worktrees.envFor(s.root); // throws for a root with no worktree record
    if (env.workTree === undefined) throw new Error(`run: root ${s.root}'s worktree record has no work tree`);
    const wtReal = fs.realpathSync(env.workTree);
    let cwdReal: string;
    try {
      cwdReal = fs.realpathSync(s.cwd);
    } catch (error) {
      throw new Error(`run: cwd ${s.cwd} cannot be resolved (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    if (!path.isAbsolute(s.cwd) || !within(cwdReal, wtReal)) {
      throw new Error(`run: cwd ${s.cwd} (real path ${cwdReal}) is not inside root ${s.root}'s worktree ${wtReal}`);
    }
    const repo = await repoOf(env);
    const cap = d.hashCapBytes ?? HASH_CAP_BYTES;
    const budget = d.hashBudgetBytes ?? HASH_BUDGET_BYTES;
    const lockfileOk = new Set(s.lockfileOk ?? []);
    const before = await picture(repo, { cap, budget, hashAlways: lockfileOk });

    const dir = path.join(d.paths.tasks, String(s.task.id), 'reports');
    ensureDir(path.dirname(dir));
    ensureDir(dir);
    const report = openReport(dir, s.name);
    let box: EgressBox | undefined;
    let refused: string[] | undefined;
    let ended: Ended;
    try {
      const spec: LineSpec = {
        cwd: cwdReal,
        ro: [repo.commonDir, ...(s.ro ?? [])],
        rw: [env.workTree, ...(s.rw ?? [])],
        homeBinds: s.homeBinds ?? [],
        masked: [d.paths.configDir, d.paths.socketDir, path.join(d.home, 'logins')],
        env: { PATH: d.path ?? DEFAULT_PATH, HOME: d.home, ...(s.env ?? {}) },
        command: [...s.command],
        home: d.home,
        ...(s.tmpfs !== undefined ? { tmpfs: [...s.tmpfs] } : {}),
      };
      let argv: string[];
      if (s.line === 'net') {
        const id = `run-${String(s.task.id)}-${randomBytes(4).toString('hex')}`;
        box = await d.egress!.open(id, [...s.allow!]);
        const net: NetSpec = { ...spec, proxySocket: box.socket, port: NET_PORT, ...(d.node !== undefined ? { node: d.node } : {}) };
        argv = (d.lines?.net ?? netLine)(net);
      } else {
        argv = (d.lines?.script ?? scriptLine)(spec);
      }
      const reportCap = d.reportCapBytes ?? REPORT_CAP_BYTES;
      ended = await runBwrap(d.bwrap ?? DEFAULT_BWRAP, argv, d.path ?? DEFAULT_PATH, report.fd, timeoutMs, reportCap);
    } finally {
      fs.closeSync(report.fd);
      if (box !== undefined) refused = await box.close();
    }

    const after = await picture(repo, { cap, budget, also: before.values.keys(), before, hashAlways: lockfileOk });
    const trackedChanges = changed(before.values, after.values, lockfileOk);
    const reasons: string[] = [];
    if (ended.killed === 'timeout') reasons.push(`timed out after ${timeoutMs} ms; its process group was killed`);
    else if (ended.killed === 'output') reasons.push(`its output passed ${d.reportCapBytes ?? REPORT_CAP_BYTES} bytes (the report keeps that much); its process group was killed`);
    else if (ended.killed === 'report-write') reasons.push(`writing its report failed (${ended.writeError ?? 'error'}); its process group was killed`);
    else if (ended.signal !== null) reasons.push(`was killed by ${ended.signal} (code ${ended.code})`);
    else if (ended.code !== 0) reasons.push(`exited ${ended.code}`);
    if (trackedChanges.length > 0) reasons.push(`changed tracked files: ${trackedChanges.join(', ')}`);
    const ok = reasons.length === 0;
    return {
      ok, code: ended.code, report: report.file, trackedChanges,
      ...(ok ? {} : { reason: `${s.name}: ${reasons.join('; ')}` }),
      ...(refused !== undefined ? { refused } : {}),
    };
  }
}
