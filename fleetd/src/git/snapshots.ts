// snapshots: attempt snapshots, the revision reset and the loop detector's tree hash (STEP-2-PLAN
// §2.3, §3 2c; DESIGN §4 Commits and snapshots, Revisions, Loop detection, §10 rollback_to; G43 as
// amended by G98). The rules are pinned in the header of test/git/snapshots.test.ts. This file also
// holds what commits.ts shares with it: the tree a gate or a snapshot commits (buildTree), the per-
// worktree turn, and the worker's index refresh.
//
// The tree (buildTree) is the worktree as `git add -A` sees it from the branch head, with the head's
// own `.gitignore` files deciding (G162), built in a temporary index (GIT_INDEX_FILE, never the
// worker's `<gitDir>/index`):
//   - `read-tree --reset <head>`; the head's `.gitignore` blobs are translated into one top-level
//     exclude file (each pattern prefixed with its directory; files ordered by depth, then path, so a
//     deeper file's patterns come later and win, as per-directory precedence has it), and `ls-files -o --exclude-from=<it>` lists the untracked
//     files with no other ignore source, so nothing the worker wrote to a `.gitignore` steers it.
//   - Embedded repos (G163) are never staged: untracked dirs holding `.git` (git lists them as
//     `dir/`; a dir with an invalid `.git` is found by lstat) and their contents are left out, and
//     the head's gitlinks keep their entries, since `add` on a tracked, populated gitlink runs the
//     nested repo's clean filter (BUILD-STATUS "For 2b/2c").
//   - Tracked files go in with `add -u` (gitlinks and the head's `.gitignore` files excluded by
//     pathspec, so those keep the head's entries); the listed untracked files with `add -A -f` on
//     literal paths. A worker-made `.gitignore` is left out. Afterwards every staged path must be
//     one the head had or one that was listed, and every gitlink the head's; anything else refuses.
//   - Violations: `gitignore` per head `.gitignore` whose file differs, is gone, or is not a regular
//     file, and per worker-made one; `nested-repo` per untracked dir holding `.git`; `gitlink` per
//     head gitlink whose dir holds `.git`; `path-encoding` per untracked name that is not UTF-8
//     (left out of the tree, never a refusal; the reset's clean removes it as untracked).
//   - fleetd's own TOOL_DIRS (G194) are ignored too, appended after the head's rules.
//   - Not honoured, unlike plain `add -A`: `$GIT_DIR/info/exclude` and core.excludesFile (fleetd's
//     clones are made with `--template=`, so they have no info/exclude, and its gitconfig sets none).
//
// Every git runs through run.ts's git() under worktrees' envFor (plus GIT_INDEX_FILE). Temporary
// indexes and exclude files live under `<state>/git-index/`; treeHash keeps one index per root there
// between calls (its stat cache makes it incremental; every read-tree into it is `--reset`). All acts
// on one worktree take turns, in this process.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../daemon/paths.ts';
import type { TaskId } from '../domain.ts';
import type { Store } from '../store/store.ts';
import type { Violation } from '../store/snapshots.ts';
import type { TaskRow } from '../store/tasks.ts';
import { git, type GitEnv } from './run.ts';
import type { Worktrees } from './worktrees.ts';

export interface Snapshots {
  snapshot(attemptId: number, why: 'end' | 'park' | 'reset'): Promise<{ ref: string; tree: string; violations: string[] }>;
  snapshotAndReset(root: TaskId, to: 'last_gate' | string, key?: number): Promise<void>;
  /** Sync: the store, never git. */
  ownsRef(root: TaskId, ref: string): boolean;
  treeHash(root: TaskId): Promise<string>;
}

export interface GitDeps { paths: Paths; store: Store; worktrees: Pick<Worktrees, 'envFor'> }

// ---- shared with commits.ts ------------------------------------------------------------------------

/** A pipeline root's git side: its task row, branch, worktree and env (envFor's). */
export interface RootGit { root: TaskId; task: TaskRow; branch: string; worktree: string; e: GitEnv }

/** The root's record and env; throws (before any git runs) when the root is unknown or has no record. */
export function rootGit(d: GitDeps, root: TaskId): RootGit {
  const task = d.store.tasks.get(root);
  if (task === undefined) throw new Error(`unknown pipeline root ${root}`);
  const e = d.worktrees.envFor(root);
  if (task.branch === null || e.workTree === undefined) throw new Error(`task ${root} has no worktree record`);
  return { root, task, branch: task.branch, worktree: e.workTree, e };
}

/** The acts in progress, by git dir: each waits for the one before it. */
const turns = new Map<string, Promise<unknown>>();

/** Runs `fn` after every act already queued for `key` (a worktree's git dir) has settled. */
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = turns.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(fn);
  const tail = mine.catch(() => undefined);
  turns.set(key, tail);
  void tail.then(() => { if (turns.get(key) === tail) turns.delete(key); });
  return mine;
}

/** G313 (9b): whether a serial() act (a commit, snapshot, reset or tree hash) is queued or running on a git dir under `dir`. */
export function gitActive(dir: string): boolean {
  const base = path.resolve(dir);
  for (const k of turns.keys()) if (k === base || k.startsWith(`${base}${path.sep}`)) return true;
  return false;
}

/** The commit `rev` names, or undefined. */
export async function commitOf(e: GitEnv, rev: string): Promise<string | undefined> {
  const r = await git(e, ['rev-parse', '--verify', '-q', `${rev}^{commit}`], { okCodes: [0, 1] });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}

/** The branch's head commit; throws when the branch is missing. */
export async function branchHead(e: GitEnv, branch: string): Promise<string> {
  const head = await commitOf(e, `refs/heads/${branch}`);
  if (head === undefined) throw new Error(`branch ${branch} is not in ${e.gitDir}`);
  return head;
}

/** `<state>/git-index`, created 0700. */
export function indexDir(p: Paths): string {
  const dir = path.join(p.stateDir, 'git-index');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** A fresh temporary file base under indexDir (nothing created). */
export function tempBase(p: Paths, root: TaskId): string {
  return path.join(indexDir(p), `${root}-${crypto.randomUUID()}`);
}

/** Removes the temporary files of `base` (index, its lock, the exclude files). */
export function dropTemp(base: string): void {
  for (const f of [`${base}.index`, `${base}.index.lock`, `${base}.exclude`, `${base}.tools`]) fs.rmSync(f, { force: true });
}

export function withIndex(e: GitEnv, index: string): GitEnv {
  return { ...e, env: { ...e.env, GIT_INDEX_FILE: index } };
}

/** G165: the worker's own index set to `head`'s tree (a mixed reset of every path; HEAD, branch and files untouched). */
export async function refreshWorkerIndex(e: GitEnv, head: string): Promise<void> {
  await git(e, ['reset', '-q', head, '--', ':/']);
}

export interface Built { tree: string; violations: Violation[]; gitignore: string[] }

// Paths and `.gitignore` text are handled as byte strings (latin1: one char per byte, from git()'s
// `bytes`), so a name that is not UTF-8 survives; they go back to git C-quoted (ASCII) and to the
// filesystem as Buffers.

const bytesOf = (s: string): Buffer => Buffer.from(s, 'latin1');
const strict = new TextDecoder('utf-8', { fatal: true });

/** The byte string's UTF-8 text, or undefined when it is not UTF-8. */
function utf8(s: string): string | undefined {
  try {
    return strict.decode(bytesOf(s));
  } catch {
    return undefined;
  }
}

const C_ESC: Readonly<Record<number, string>> = { 0x07: 'a', 0x08: 'b', 0x09: 't', 0x0a: 'n', 0x0b: 'v', 0x0c: 'f', 0x0d: 'r', 0x22: '"', 0x5c: '\\' };

/** git's C-style quoting of a byte string, always quoted: ASCII only, read back exactly by `--pathspec-from-file`. */
export function cQuote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const esc = C_ESC[c];
    if (esc !== undefined) out += `\\${esc}`;
    else if (c < 0x20 || c >= 0x7f) out += `\\${c.toString(8).padStart(3, '0')}`;
    else out += s[i];
  }
  return `${out}"`;
}

/** A path for people (violations, errors): its text when UTF-8, else git's quoted form. */
const shown = (s: string): string => utf8(s) ?? cQuote(s);

/** Pathspec-file input: one C-quoted element per line. */
const specInput = (elems: string[]): string => elems.map((x) => `${cQuote(x)}\n`).join('');

interface TreeEntry { mode: string; type: string; oid: string; path: string }

/** `<mode> SP <type> SP <oid> TAB <path>` (ls-tree) or `<mode> SP <oid> SP <stage> TAB <path>` (ls-files -s), NUL-ended. */
function records(bytes: Buffer): { head: string[]; path: string }[] {
  const out: { head: string[]; path: string }[] = [];
  for (const rec of bytes.toString('latin1').split('\0')) {
    if (rec === '') continue;
    const tab = rec.indexOf('\t');
    out.push({ head: rec.slice(0, tab).split(' '), path: rec.slice(tab + 1) });
  }
  return out;
}

async function lsTree(e: GitEnv, rev: string): Promise<TreeEntry[]> {
  return records((await git(e, ['ls-tree', '-r', '-z', '--full-tree', rev])).bytes)
    .map(({ head: [mode = '', type = '', oid = ''], path: p }) => ({ mode, type, oid, path: p }));
}

const isGitignore = (p: string): boolean => p === '.gitignore' || p.endsWith('/.gitignore');

/** The blobs' contents as byte strings, by oid (one `cat-file --batch`, cut by each record's byte size). */
async function blobs(e: GitEnv, oids: string[]): Promise<Map<string, string>> {
  const want = [...new Set(oids)];
  const got = new Map<string, string>();
  if (want.length === 0) return got;
  const buf = (await git(e, ['cat-file', '--batch'], { input: want.map((o) => `${o}\n`).join('') })).bytes;
  let at = 0;
  for (const oid of want) {
    const nl = buf.indexOf(0x0a, at);
    const header = nl < 0 ? '' : buf.toString('latin1', at, nl);
    const m = /^(\S+) blob (\d+)$/.exec(header);
    if (m === null || m[1] !== oid) throw new Error(`cat-file --batch: unexpected record ${JSON.stringify(header)} for ${oid}`);
    const end = nl + 1 + Number(m[2]);
    if (end >= buf.length || buf[end] !== 0x0a) throw new Error(`cat-file --batch: record ${oid} is cut short`);
    got.set(oid, buf.toString('latin1', nl + 1, end));
    at = end + 1;
  }
  return got;
}

/** git's trim_trailing_spaces: trailing spaces go unless escaped. */
function trimTrailing(s: string): string {
  let lastSpace = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === ' ') { if (lastSpace < 0) lastSpace = i; continue; }
    if (c === '\\') { i++; if (i >= s.length) return s; }
    lastSpace = -1;
  }
  return lastSpace < 0 ? s : s.slice(0, lastSpace);
}

/** A directory path as a literal glob prefix (`dir/`), safe at the start of a pattern line. */
function literalPrefix(dir: string): string {
  const esc = dir.replace(/[\\*?[]/g, (c) => `\\${c}`);
  return /^[!#]/.test(esc) ? `\\${esc}/` : `${esc}/`;
}

/**
 * The patterns of `<dir>/.gitignore` (byte strings) rewritten to apply from the top level: a pattern
 * with a slash (other than a trailing one) is anchored to its dir, one without matches at any depth
 * below it.
 */
export function topLevelPatterns(dir: string, text: string): string[] {
  const out: string[] = [];
  const prefix = dir === '' ? '' : literalPrefix(dir);
  const body = text.startsWith('ï»¿') ? text.slice(3) : text;   // a UTF-8 BOM, as bytes
  for (const raw of body.split('\n')) {
    const line = trimTrailing(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    if (line === '' || line.startsWith('#')) continue;
    const neg = line.startsWith('!');
    const pat = neg ? line.slice(1) : line;
    const core = pat.endsWith('/') ? pat.slice(0, -1) : pat;
    if (core === '') continue;
    if (prefix === '') { out.push(line); continue; }
    const anchored = core.includes('/');
    out.push(`${neg ? '!' : ''}${prefix}${anchored ? pat.replace(/^\//, '') : `**/${pat}`}`);
  }
  return out;
}

const dirOf = (p: string): string => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const depth = (d: string): number => (d === '' ? 0 : d.split('/').length);

/**
 * The ignore rules of a tree's `.gitignore` files as top-level patterns (byte strings), ordered by
 * the depth of their dir, then by path: a deeper file's patterns come later, so they win, as
 * per-directory precedence has it (a raw path sort would put `.github/` before its parent's `.gitignore`).
 */
export async function rulesOf(e: GitEnv, entries: TreeEntry[]): Promise<string[]> {
  const files = entries.filter((x) => x.type === 'blob' && x.mode !== '120000' && isGitignore(x.path))
    .map((x) => ({ ...x, dir: dirOf(x.path) }))
    .sort((a, b) => depth(a.dir) - depth(b.dir) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const text = await blobs(e, files.map((f) => f.oid));
  return files.flatMap((f) => topLevelPatterns(f.dir, text.get(f.oid) ?? ''));
}

/** Writes the patterns as an exclude file (exact bytes). */
function writeExclude(file: string, patterns: string[]): void {
  fs.writeFileSync(file, bytesOf(patterns.map((l) => `${l}\n`).join('')), { mode: 0o600 });
}

/** `<worktree>/<rel>` as a Buffer path (rel a byte string). */
const abs = (worktree: string, rel: string): Buffer => Buffer.concat([Buffer.from(`${worktree}/`), bytesOf(rel)]);

/** lstat of `<worktree>/<rel>` when every directory above it is a real directory, else undefined. */
function lstatIn(worktree: string, rel: string): fs.Stats | undefined {
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs(worktree, parts.slice(0, i + 1).join('/')));
    } catch {
      return undefined;
    }
    if (i === parts.length - 1) return st;
    if (!st.isDirectory()) return undefined;
  }
  return undefined;
}

/** Whether `<worktree>/<rel>` holds a `.git` of any kind. */
const holdsGit = (worktree: string, rel: string): boolean => lstatIn(worktree, `${rel}/.git`) !== undefined;

/** Whether the worktree's file still is the head's blob (a regular file, or a symlink for mode 120000), by its object id. */
function sameBlob(worktree: string, entry: TreeEntry): boolean {
  const st = lstatIn(worktree, entry.path);
  if (st === undefined) return false;
  let bytes: Buffer;
  if (entry.mode === '120000') {
    if (!st.isSymbolicLink()) return false;
    bytes = fs.readlinkSync(abs(worktree, entry.path), { encoding: 'buffer' });
  } else {
    if (!st.isFile()) return false;
    let fd: number;
    try {
      fd = fs.openSync(abs(worktree, entry.path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch {
      return false;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) return false;
      bytes = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  const algo = entry.oid.length === 64 ? 'sha256' : 'sha1';
  const oid = crypto.createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return oid === entry.oid;
}

/** The path up to its first component that is not UTF-8, or undefined when all of it is. */
function badPrefix(p: string): string | undefined {
  if (utf8(p) !== undefined) return undefined;
  const parts = p.split('/');   // '/' is ASCII, so no UTF-8 sequence spans it
  for (let i = 0; i < parts.length; i++) if (utf8(parts[i]!) === undefined) return parts.slice(0, i + 1).join('/');
  return p;
}

/**
 * The tree of the worktree as `add -A` sees it from `head` with the head's `.gitignore` rules, built in
 * `index` (read with `--reset`, so a kept index keeps its stat cache), and what it found (see the header).
 */
export async function buildTree(e: GitEnv, worktree: string, head: string, index: string, excludeFile: string): Promise<Built> {
  const ie = withIndex(e, index);
  await git(ie, ['read-tree', '--reset', head]);
  const entries = await lsTree(e, head);
  const headPaths = new Map(entries.map((x) => [x.path, x]));
  const gitlinks = entries.filter((x) => x.mode === '160000');
  const pinned = entries.filter((x) => x.type === 'blob' && isGitignore(x.path));
  writeExclude(excludeFile, [...await rulesOf(e, entries), ...TOOL_DIRS]);

  const violations: Violation[] = [];
  const gitignore: string[] = [];
  for (const g of pinned) {
    if (!sameBlob(worktree, g)) { violations.push({ kind: 'gitignore', path: shown(g.path) }); gitignore.push(shown(g.path)); }
  }
  for (const l of gitlinks) if (holdsGit(worktree, l.path)) violations.push({ kind: 'gitlink', path: shown(l.path) });

  const listed = records0((await git(ie, ['ls-files', '-o', '-z', `--exclude-from=${excludeFile}`])).bytes);
  const nested = new Set<string>();
  const badNames = new Set<string>();
  const known = new Map<string, boolean>();
  /** The shallowest dir above `rel` (below the top) that holds `.git`, if any. */
  const nestedAbove = (rel: string): string | undefined => {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (nested.has(dir)) return dir;
      let has = known.get(dir);
      if (has === undefined) { has = holdsGit(worktree, dir); known.set(dir, has); }
      if (has) return dir;
    }
    return undefined;
  };
  const fixed = new Set([...gitlinks, ...pinned].map((x) => x.path));
  /** Whether a dir above `rel` is a path the head's entry keeps (a `.gitignore` made a dir): staging it would drop that entry. */
  const underFixed = (rel: string): boolean => {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) if (fixed.has(parts.slice(0, i).join('/'))) return true;
    return false;
  };
  const untracked: string[] = [];
  for (const p of listed) {
    const bad = badPrefix(p.endsWith('/') ? p.slice(0, -1) : p);
    if (bad !== undefined) { badNames.add(bad); continue; }
    if (p.endsWith('/')) { nested.add(nestedAbove(p.slice(0, -1)) ?? p.slice(0, -1)); continue; }
    const above = nestedAbove(p);
    if (above !== undefined) { nested.add(above); continue; }
    if (underFixed(p)) continue;
    if (isGitignore(p)) { violations.push({ kind: 'gitignore', path: shown(p) }); gitignore.push(shown(p)); continue; }
    untracked.push(p);
  }
  for (const n of [...nested].sort()) violations.push({ kind: 'nested-repo', path: shown(n) });
  for (const b of [...badNames].sort()) violations.push({ kind: 'path-encoding', path: cQuote(b) });

  const keep = [...gitlinks, ...pinned].map((x) => `:(exclude,literal,top)${x.path}`);
  // With nothing tracked (a repo whose head is an empty commit), `add -u ':(top)'` exits 128: "did not match any
  // file(s) known to git" (2026-11-06, fleet-s5). Nothing tracked means nothing to update, so it is skipped.
  if ((await git(ie, ['ls-files', '-z', '--cached'])).bytes.length > 0) {
    await git(ie, ['add', '-u', '--pathspec-from-file=-'], { input: specInput([':(top)', ...keep]) });
  }
  if (untracked.length > 0) {
    await git(ie, ['--literal-pathspecs', 'add', '-A', '-f', '--pathspec-from-file=-'], { input: specInput(untracked) });
  }

  // What was staged must be what was planned: a path changed under the gate (a listed file swapped for
  // a dir, a tracked file for a repo) refuses rather than commits what no rule chose.
  const allowed = new Set(untracked);
  const staged = new Set<string>();
  for (const { head: [mode = '', oid = ''], path: p } of records((await git(ie, ['ls-files', '-s', '-z'])).bytes)) {
    staged.add(p);
    const was = headPaths.get(p);
    if (was === undefined && !allowed.has(p)) throw new Error(`refusing: ${shown(p)} was staged, though neither the head nor the listing had it (the worktree changed under fleetd)`);
    if (mode === '160000' && (was === undefined || was.mode !== mode || was.oid !== oid)) throw new Error(`refusing: ${shown(p)} was staged as a new gitlink`);
    if (isGitignore(p) && (was === undefined || was.oid !== oid)) throw new Error(`refusing: ${shown(p)} was staged with content other than the head's`);
  }
  for (const p of fixed) if (!staged.has(p)) throw new Error(`refusing: the head's ${shown(p)} is missing from the staged tree`);
  const tree = (await git(ie, ['write-tree'])).stdout.trim();
  return { tree, violations, gitignore };
}

/** NUL-separated byte strings. */
const records0 = (bytes: Buffer): string[] => bytes.toString('latin1').split('\0').filter(Boolean);

/**
 * fleetd's own exclude set (G194, a proposed default): dirs that tools make and that ignore themselves
 * (a `.venv/` holding its own `*` .gitignore, caches). Untracked ones count as ignored in buildTree's
 * listing and in the reset's clean, whatever the head's rules say; tracked files under them are staged
 * as before. Appended after the head's rules, so they win.
 */
export const TOOL_DIRS: readonly string[] = [
  '.venv/', 'venv/', 'node_modules/', '__pycache__/', '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '.tox/', 'target/',
];

/**
 * Makes the worktree hold `target`'s tree with the branch and HEAD unmoved (G164): a temp index from
 * `head` (stat data refreshed, so only what differs is rewritten) is moved to the target with
 * `read-tree --reset -u`, which also writes the target's `.gitignore` files; every other untracked
 * `.gitignore` outside TOOL_DIRS is unlinked, even one the target's rules ignore (a target `.*` must not
 * let a worker's `src/.gitignore` steer the clean); then `clean -ffd` with the target's rules and
 * TOOL_DIRS as core.excludesFile removes the untracked files they do not ignore, nested repos
 * included; ignored files stay. Last, the worker's index is set to the head.
 */
export async function resetTo(e: GitEnv, worktree: string, head: string, target: string, base: string): Promise<void> {
  const ie = withIndex(e, `${base}.index`);
  const exclude = `${base}.exclude`;
  const tools = `${base}.tools`;
  await git(ie, ['read-tree', '--reset', head]);
  await git(ie, ['update-index', '-q', '--ignore-submodules', '--refresh'], { okCodes: [0, 1] });
  await git(ie, ['read-tree', '--reset', '-u', target]);
  writeExclude(tools, [...TOOL_DIRS]);
  const made = await git(ie, ['ls-files', '-o', '-z', `--exclude-from=${tools}`, '--', ':(top,glob)**/.gitignore']);
  for (const p of records0(made.bytes)) {
    if (!isGitignore(p)) continue;
    const st = lstatIn(worktree, p);
    if (st !== undefined && !st.isDirectory()) fs.unlinkSync(abs(worktree, p));
  }
  writeExclude(exclude, [...await rulesOf(e, await lsTree(e, target)), ...TOOL_DIRS]);
  await git(ie, ['-c', `core.excludesFile=${exclude}`, 'clean', '-f', '-f', '-d', '-q']);
  await refreshWorkerIndex(e, head);
}

// ---- snapshots ----------------------------------------------------------------------------------------

const SNAP_REF = /^refs\/fleet\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/;

export class GitSnapshots implements Snapshots {
  readonly #d: GitDeps;

  constructor(d: GitDeps) {
    this.#d = d;
  }

  snapshot(attemptId: number, why: 'end' | 'park' | 'reset'): Promise<{ ref: string; tree: string; violations: string[] }> {
    const attempt = this.#d.store.attempts.get(attemptId);
    if (attempt === undefined) return Promise.reject(new Error(`snapshot: unknown attempt ${attemptId}`));
    const task = this.#d.store.tasks.get(attempt.task);
    if (task === undefined) return Promise.reject(new Error(`snapshot: attempt ${attemptId}'s task ${attempt.task} is unknown`));
    let g: RootGit;
    try {
      g = rootGit(this.#d, task.root);
    } catch (error) {
      return Promise.reject(error);
    }
    return serial(g.e.gitDir, () => this.#snapshot(g, attemptId, task.id, why));
  }

  async #snapshot(g: RootGit, attemptId: number, task: TaskId, why: string): Promise<{ ref: string; tree: string; violations: string[] }> {
    const head = await branchHead(g.e, g.branch);
    const base = tempBase(this.#d.paths, g.root);
    try {
      const built = await buildTree(g.e, g.worktree, head, `${base}.index`, `${base}.exclude`);
      const msg = `fleetd snapshot (${why}) of attempt ${attemptId}\n\nTask ${task} of pipeline ${g.root}, on ${g.branch} at ${head}.\n`;
      const commit = (await git(g.e, ['commit-tree', built.tree, '-p', head], { input: msg })).stdout.trim();
      const { ref, seq } = await this.#claim(g, task, attemptId, commit);
      this.#d.store.snapshots.add({ attempt: attemptId, seq, ref, tree: built.tree, violations: built.violations });
      return { ref, tree: built.tree, violations: built.gitignore };
    } finally {
      dropTemp(base);
    }
  }

  /** Creates the attempt's next free snapshot ref at `commit` (never over an existing one, row or not). */
  async #claim(g: RootGit, task: TaskId, attemptId: number, commit: string): Promise<{ ref: string; seq: number }> {
    let seq = this.#d.store.snapshots.nextSeq(attemptId);
    for (let tries = 0; tries < 1000; tries++, seq++) {
      const ref = `refs/fleet/${g.root}/${task}/${attemptId}/${seq}`;
      if (this.#d.store.snapshots.byRef(ref) !== undefined) continue;
      if (await commitOf(g.e, ref) !== undefined) continue;
      try {
        await git(g.e, ['update-ref', ref, commit, '']);   // '' as the old value: only if the ref does not exist
        return { ref, seq };
      } catch (error) {
        if (await commitOf(g.e, ref) !== undefined) continue;
        throw error;
      }
    }
    throw new Error(`snapshot: no free snapshot ref for attempt ${attemptId}`);
  }

  snapshotAndReset(root: TaskId, to: 'last_gate' | string, _key?: number): Promise<void> {
    if (to !== 'last_gate' && to !== 'gate' && !this.ownsRef(root, to)) {
      return Promise.reject(new Error(`snapshotAndReset: ${JSON.stringify(to)} is neither last_gate, gate, nor a snapshot ref of pipeline ${root}`));
    }
    let g: RootGit;
    try {
      g = rootGit(this.#d, root);
    } catch (error) {
      return Promise.reject(error);
    }
    return serial(g.e.gitDir, async () => {
      const head = await branchHead(g.e, g.branch);
      const gate = this.#d.store.pipelines.get(root)?.last_gate_commit ?? null;
      const want = to === 'last_gate' || to === 'gate' ? gate ?? head : to;
      const target = await commitOf(g.e, want);
      if (target === undefined) throw new Error(`snapshotAndReset: ${want} names no commit in ${g.e.gitDir}`);
      const attempt = this.#d.store.snapshots.workerAttempt(root);
      if (attempt !== undefined) {
        const a = this.#d.store.attempts.get(attempt)!;
        await this.#snapshot(g, attempt, a.task, 'reset');
      }
      const base = tempBase(this.#d.paths, root);
      try {
        await resetTo(g.e, g.worktree, head, target, base);
      } finally {
        dropTemp(base);
      }
    });
  }

  ownsRef(root: TaskId, ref: string): boolean {
    if (ref === 'gate') return true;
    const m = SNAP_REF.exec(ref);
    if (m === null || m[1] !== String(root)) return false;
    const row = this.#d.store.snapshots.byRef(ref);
    if (row === undefined || String(row.attempt) !== m[3] || String(row.seq) !== m[4]) return false;
    const attempt = this.#d.store.attempts.get(row.attempt);
    if (attempt === undefined || String(attempt.task) !== m[2]) return false;
    return this.#d.store.tasks.get(attempt.task)?.root === root;
  }

  treeHash(root: TaskId): Promise<string> {
    let g: RootGit;
    try {
      g = rootGit(this.#d, root);
    } catch (error) {
      return Promise.reject(error);
    }
    return serial(g.e.gitDir, async () => {
      const head = await branchHead(g.e, g.branch);
      const dir = indexDir(this.#d.paths);
      const index = path.join(dir, `${root}.treehash.index`);
      fs.rmSync(`${index}.lock`, { force: true });   // ours, from a killed run: no other git uses this index
      const exclude = `${tempBase(this.#d.paths, root)}.exclude`;
      try {
        return (await buildTree(g.e, g.worktree, head, index, exclude)).tree;
      } finally {
        fs.rmSync(exclude, { force: true });
      }
    });
  }
}
