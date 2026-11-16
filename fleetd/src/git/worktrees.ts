// worktrees: spec and card worktrees and branches (STEP-2-PLAN §2.3, §3 2b; DESIGN §2 Work isolation,
// §2b Projects, §4 Templates, Record, Commits and snapshots; G43 as amended by G98; G154, G155). The
// rules are pinned in the header of test/git/worktrees.test.ts; in short:
//
// - The root task's project names the clone `<projects>/<key>`; spec and card worktrees alike are
//   `<worktrees>/<key>/<root>`. Spec: branch `fleet/spec/<root>` at the clone's `refs/heads/<target>`
//   (merge.json's target). Card: branch `fleet/<root>` at the spec branch's head when first ensured;
//   the spec is ensured first when it has no record (an implicit spec parent has no node to do it).
//   A branch already ensured is never moved.
// - Every git call goes through run.ts's git() under env.ts's gitEnv, on the clone as GIT_DIR (or,
//   for envFor, the per-worktree admin dir): G98's config check runs before each one, and the
//   worktree's `.git` file is never read, by git or by this file.
// - New branches start from a commit id with `--no-track`, so no `branch.*` key enters the config.
// - The root records worktree, branch and git_dir, the admin dir git made (`<clone>/worktrees/<n>`,
//   found by its `gitdir` file; git picks and dedupes the name, so it is never derived).
// - Each ensure decides everything before it writes; a refusal throws an Error naming the value at
//   fault and leaves no record, dir, ref or admin entry. With no record, a worktree at the expected
//   path on the expected branch is adopted, unless it is locked (a `worktree add` killed mid-checkout
//   leaves `locked initializing` and a partial tree): then it is removed and added again, only while
//   the branch is still at the start commit. An existing branch with no worktree is taken only at the
//   start commit; anything else is refused. With a record, ensure returns it when its leaf is a real
//   dir and its admin dir's `gitdir` names it (no git runs); when the dir is gone the worktree is
//   re-added at the same path on the recorded branch (`add -f`, or `-f -f` when locked, reuses the
//   stale admin entry).
// - `branch.autoSetupMerge=false` is in run.ts's -c set: a branch that vanished between the check
//   and the add would otherwise be DWIMed from a remote-tracking ref with tracking.
// - One ensure at a time per root (ensureCard's nested ensureSpec takes the spec's turn).
// - 10b: refs/fleet/<root>/base is where the branch's own work starts, for cleanup's evidence diff. Written before
//   `worktree add` wherever the branch is about to start at `start` (a stale one from a crash before the add, with
//   the target moved since, is replaced); adoption of a branch already in use leaves it alone. Moved later only by
//   recordBase's callers: merge's clean take-in and landing, integrate's concluded take-in.
// - A new spec branch (no record, no branch yet) first has deps.syncTarget take a `pr` project's target from the
//   forge (DESIGN §4 Merge, 2026-11-15), so the spec starts from what is on GitHub; its failure is its own to log.
// - G335: every ensure that returns a record (the no-git fast path included) writes `* !merge` to
//   `<clone>/info/attributes` before returning, when it is not there (ensureMergeAttributes; a clone
//   made before G335 gets it at its next ensure, a new one at project-create).

import fs from 'node:fs';
import path from 'node:path';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ProjectKey, TaskId } from '../domain.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { dotGitProblem, realPathProblem } from './clone-path.ts';
import { gitEnv } from './env.ts';
import { branchProblem, partProblem, repoProblem } from './names.ts';
import { git, type GitEnv } from './run.ts';
import { atomicWrite } from '../util/atomic-write.ts';

export interface WorktreeRecord { worktree: string; branch: string; gitDir: string }

export interface Worktrees {
  ensureSpec(specRoot: TaskId): Promise<WorktreeRecord>;
  ensureCard(cardRoot: TaskId): Promise<WorktreeRecord>;
  envFor(root: TaskId): GitEnv;
}

export interface WorktreesDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  /** A `pr` project's target taken from the forge before a new spec branch starts (runners/forge-sync.ts); never throws. */
  syncTarget?: (key: ProjectKey, root: TaskId) => Promise<unknown>;
}

/** A linked worktree of the clone, from `git worktree list --porcelain -z`. */
interface Listed { worktree: string; branch?: string; locked: boolean }

/** The root's project, checked, and its clone. */
interface Where { key: ProjectKey; parts: string[]; clone: string; env: GitEnv }

/** The ensures in progress, by `<worktrees>` and root: each waits for the one before it. */
const inProgress = new Map<string, Promise<unknown>>();

/** `p` with its deepest existing ancestor resolved through symlinks (the rest appended as given). */
function realish(p: string): string {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

const samePath = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b) || realish(a) === realish(b);

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function parseList(out: string): Listed[] {
  const listed: Listed[] = [];
  let cur: { worktree?: string; branch?: string; locked: boolean; bare: boolean } = { locked: false, bare: false };
  const flush = () => {
    if (cur.worktree !== undefined && !cur.bare) {
      listed.push({ worktree: cur.worktree, ...(cur.branch !== undefined ? { branch: cur.branch } : {}), locked: cur.locked });
    }
    cur = { locked: false, bare: false };
  };
  for (const field of out.split('\0')) {
    if (field === '') { flush(); continue; }
    if (field.startsWith('worktree ')) cur.worktree = field.slice('worktree '.length);
    else if (field.startsWith('branch ')) cur.branch = field.slice('branch '.length);
    else if (field === 'bare') cur.bare = true;
    else if (field === 'locked' || field.startsWith('locked ')) cur.locked = true;
  }
  flush();
  return listed;
}

export class GitWorktrees implements Worktrees {
  readonly #d: WorktreesDeps;

  constructor(d: WorktreesDeps) {
    this.#d = d;
  }

  ensureSpec(specRoot: TaskId): Promise<WorktreeRecord> {
    return this.#serial(specRoot, () => this.#ensureSpec(specRoot));
  }

  ensureCard(cardRoot: TaskId): Promise<WorktreeRecord> {
    return this.#serial(cardRoot, () => this.#ensureCard(cardRoot));
  }

  envFor(root: TaskId): GitEnv {
    const task = this.#d.store.tasks.get(root);
    if (task === undefined) throw new Error(`envFor: unknown task ${root}`);
    const rec = recordOf(task);
    if (rec === undefined) throw new Error(`envFor: task ${root} has no worktree record`);
    return gitEnv(this.#d.paths, { gitDir: rec.gitDir, workTree: rec.worktree });
  }

  #serial<T>(root: TaskId, run: () => Promise<T>): Promise<T> {
    const k = `${this.#d.paths.worktrees}\0${root}`;
    const before = inProgress.get(k) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(run);
    const tail = mine.catch(() => undefined);
    inProgress.set(k, tail);
    void tail.then(() => { if (inProgress.get(k) === tail) inProgress.delete(k); });
    return mine;
  }

  async #ensureSpec(id: TaskId): Promise<WorktreeRecord> {
    const task = this.#root(id);
    const rec = recordOf(task);
    if (rec !== undefined) return this.#keep(task, rec);
    if (task.project !== null) this.#target(task.project); // a config fault is named before a clone fault
    const where = this.#where(task);
    const target = this.#target(where.key);
    // Only for a branch not yet made: one left by a crash is adopted only at the start it was made from.
    if (this.#d.syncTarget !== undefined && await commitOf(where.env, `refs/heads/fleet/spec/${id}`) === undefined) {
      await this.#d.syncTarget(where.key, id);
    }
    const start = await commitOf(where.env, `refs/heads/${target}`);
    if (start === undefined) throw new Error(`project ${where.key}: its merge target ${target} is not a branch of the clone ${where.clone}`);
    return this.#create(task, where, `fleet/spec/${id}`, start);
  }

  async #ensureCard(id: TaskId): Promise<WorktreeRecord> {
    const task = this.#root(id);
    const rec = recordOf(task);
    if (rec !== undefined) return this.#keep(task, rec);
    const where = this.#where(task);
    const parentTask = this.#d.store.pipelines.get(id)?.parent_task ?? null;
    if (parentTask === null) throw new Error(`card ${id} has no spec parent (its pipeline has no parent task)`);
    const parent = this.#d.store.tasks.get(parentTask);
    if (parent === undefined) throw new Error(`card ${id}: its parent task ${parentTask} is unknown`);
    const spec = parent.root;
    const specTask = this.#root(spec);
    if (specTask.project !== task.project) {
      throw new Error(`card ${id} is of project ${task.project}, its spec ${spec} of ${specTask.project ?? 'none'}`);
    }
    const s = recordOf(specTask) ?? await this.ensureSpec(spec);
    const start = await commitOf(where.env, `refs/heads/${s.branch}`);
    if (start === undefined) throw new Error(`card ${id}: its spec branch ${s.branch} is not in the clone ${where.clone}`);
    return this.#create(task, where, `fleet/${id}`, start);
  }

  /** The task `id`, which must be a pipeline root. */
  #root(id: TaskId): TaskRow {
    const task = this.#d.store.tasks.get(id);
    if (task === undefined) throw new Error(`unknown task ${id}`);
    if (task.root !== id) throw new Error(`task ${id} is not a pipeline root (its root is ${task.root})`);
    if (this.#d.store.pipelines.get(id) === undefined) throw new Error(`task ${id} has no pipeline`);
    return task;
  }

  /** The root's project and clone, checked before any git runs in it. */
  #where(task: TaskRow): Where {
    const key = task.project;
    if (key === null) throw new Error(`task ${task.id} has no project, so no clone to take a worktree from`);
    const parts = key.split('/');
    const problem = parts.length !== 3
      ? 'it is not <source>/<org>/<repo>'
      : partProblem('the source', parts[0]!) ?? partProblem('the org', parts[1]!) ?? repoProblem('the repo', parts[2]!);
    if (problem !== undefined) throw new Error(`task ${task.id}: project ${JSON.stringify(key)}: ${problem}`);
    const p = this.#d.paths;
    const clone = path.join(p.projects, ...parts);
    const elsewhere = realPathProblem(p.projects, parts);
    if (elsewhere !== undefined) throw new Error(`project ${key}: ${elsewhere}`);
    let isDir = false;
    try {
      isDir = fs.lstatSync(clone).isDirectory();
    } catch {
      // absent
    }
    if (!isDir) throw new Error(`project ${key} has no clone at ${clone}`);
    const dotGit = dotGitProblem(clone);
    if (dotGit !== undefined) throw new Error(`project ${key}: ${dotGit}`);
    return { key, parts, clone, env: gitEnv(p, { gitDir: clone }) };
  }

  /** merge.json's target for the project, read from the config now. */
  #target(key: ProjectKey): string {
    const project = this.#d.config().projects.get(key);
    if (project === undefined) throw new Error(`project ${key} is not configured`);
    const target = project.merge?.target;
    if (target === undefined) throw new Error(`project ${key} has no merge.json, so no merge target to start a spec branch from`);
    const bad = branchProblem(target);
    if (bad !== undefined) throw new Error(`project ${key}: its merge target: ${bad}`);
    return target;
  }

  /** A recorded root: returned as it is, or re-added at its path on its branch when the dir is gone. */
  async #keep(task: TaskRow, rec: WorktreeRecord): Promise<WorktreeRecord> {
    const where = this.#where(task);
    const wt = this.#path(task, where);
    if (rec.worktree !== wt) {
      throw new Error(`task ${task.id}: its recorded worktree ${rec.worktree} is not ${wt}`);
    }
    if (lexists(wt)) {
      // Returned with no git run; what it names is checked first, from fleetd's side only: the leaf is
      // a real dir (not a symlink steering GIT_WORK_TREE) and the admin dir's `gitdir` names it.
      if (!fs.lstatSync(wt).isDirectory()) throw new Error(`task ${task.id}: its worktree ${wt} is not a directory`);
      checkAdminDir(task.id, where.clone, rec);
      ensureMergeAttributes(where.clone);
      return rec;
    }
    const listed = await worktreeList(where.env);
    const ref = `refs/heads/${rec.branch}`;
    const other = listed.find((w) => w.branch === ref && !samePath(w.worktree, wt));
    if (other !== undefined) throw new Error(`task ${task.id}: branch ${rec.branch} is checked out at ${other.worktree}, not at ${wt}`);
    const here = listed.find((w) => samePath(w.worktree, wt));
    if (here !== undefined && here.branch !== ref) {
      throw new Error(`task ${task.id}: ${wt} is registered on ${here.branch ?? 'a detached HEAD'}, not ${rec.branch}`);
    }
    if (await commitOf(where.env, ref) === undefined) throw new Error(`task ${task.id}: its branch ${rec.branch} is not in the clone ${where.clone}`);
    // A stale entry at the path is reused: `-f` for a missing one, `-f -f` for a missing, locked one.
    await git(where.env, ['worktree', 'add', '-q', ...overrides(here), wt, rec.branch]);
    return this.#record(task.id, where.clone, wt, rec.branch);
  }

  /** `<worktrees>/<key>/<root>`, after checking no level of it resolves elsewhere. */
  #path(task: TaskRow, where: Where): string {
    const levels = [...where.parts, String(task.id)];
    const elsewhere = realPathProblem(this.#d.paths.worktrees, levels);
    if (elsewhere !== undefined) throw new Error(`task ${task.id}: ${elsewhere}`);
    return path.join(this.#d.paths.worktrees, ...levels);
  }

  /** A root with no record: adopt, take or create its branch and worktree (see the header). */
  async #create(task: TaskRow, where: Where, branch: string, start: string): Promise<WorktreeRecord> {
    const wt = this.#path(task, where);
    if (lexists(wt) && !fs.lstatSync(wt).isDirectory()) throw new Error(`task ${task.id}: ${wt} exists and is not a directory`);
    const ref = `refs/heads/${branch}`;
    const listed = await worktreeList(where.env);
    const other = listed.find((w) => w.branch === ref && !samePath(w.worktree, wt));
    if (other !== undefined) throw new Error(`task ${task.id}: branch ${branch} is checked out at ${other.worktree}, not at ${wt}`);
    const here = listed.find((w) => samePath(w.worktree, wt));
    if (here !== undefined) {
      if (here.branch !== ref) throw new Error(`task ${task.id}: ${wt} is registered on ${here.branch ?? 'a detached HEAD'}, not ${branch}`);
      if (here.locked) {
        // Locked: `worktree add` was killed mid-way (it locks `initializing` until the checkout is
        // done; no index, a partial tree) or someone locked it. Its tree is not trusted: it is
        // removed and added again, only while the branch is still where it would start.
        const cur = await commitOf(where.env, ref);
        if (cur !== start) {
          throw new Error(`task ${task.id}: ${wt} is a locked worktree of ${branch}, which is at ${cur ?? 'no commit'}, not at ${start} where it would start; fleetd does not take it`);
        }
        await recordBase(where.env, task.id, start);
        if (lexists(wt)) {
          await git(where.env, ['worktree', 'remove', '-f', '-f', wt]);
          await git(where.env, ['worktree', 'add', '-q', wt, branch]);
        } else {
          await git(where.env, ['worktree', 'add', '-q', '-f', '-f', wt, branch]);
        }
        return this.#record(task.id, where.clone, wt, branch);
      }
      // A crash after `worktree add`, before the record: adopted wherever the branch now points
      // (re-added over the stale entry when the dir is gone).
      if (!lexists(wt)) await git(where.env, ['worktree', 'add', '-q', ...overrides(here), wt, branch]);
      return this.#record(task.id, where.clone, wt, branch);
    }
    if (lexists(wt)) throw new Error(`task ${task.id}: ${wt} exists and is not a worktree of ${branch}`);
    const cur = await commitOf(where.env, ref);
    if (cur !== undefined && cur !== start) {
      throw new Error(`task ${task.id}: branch ${branch} exists at ${cur}, not at ${start} where it would start; fleetd does not move it`);
    }
    await recordBase(where.env, task.id, start);
    await git(where.env, cur !== undefined
      ? ['worktree', 'add', '-q', wt, branch]
      : ['worktree', 'add', '-q', '--no-track', '-b', branch, wt, start]);
    return this.#record(task.id, where.clone, wt, branch);
  }

  /** Records the worktree with the admin dir git made for it, and returns the record. */
  #record(id: TaskId, clone: string, worktree: string, branch: string): WorktreeRecord {
    const rec: WorktreeRecord = { worktree, branch, gitDir: adminDirOf(clone, worktree) };
    this.#d.store.tasks.update(id, { worktree: rec.worktree, branch: rec.branch, git_dir: rec.gitDir });
    ensureMergeAttributes(clone);
    return rec;
  }
}

/** The ref holding where a root's branch's own work starts (10b); under refs/fleet/<root>/, so cleanup deletes it. */
export const baseRef = (root: TaskId): string => `refs/fleet/${root}/base`;

/** Points baseRef(root) at `commit`. `e` is the clone's env or a worktree's: the ref is shared. */
export async function recordBase(e: GitEnv, root: TaskId, commit: string): Promise<void> {
  await git(e, ['update-ref', baseRef(root), commit]);
}

/** What `<clone>/info/attributes` holds (G335): no merge attribute of the repo's steers fleetd's merges. */
export const MERGE_ATTRIBUTES = '* !merge\n';

/**
 * G335 (ruled): writes MERGE_ATTRIBUTES to `<clone>/info/attributes` unless it is there already. It beats
 * every in-tree `.gitattributes` and applies in the clone's linked worktrees (git reads it from the common
 * dir), so a `merge=union` a card commits cannot silence the next card's conflict; never a
 * `-c merge.<driver>.driver` override. Called at clone creation (project-create.ts) and by every ensure
 * (for a clone made before G335). `info` is made 0700; an `info` or `attributes` that is not a real dir
 * or file is refused.
 */
export function ensureMergeAttributes(clone: string): void {
  const info = path.join(clone, 'info');
  const file = path.join(info, 'attributes');
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(info);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (st === undefined) {
    try {
      fs.mkdirSync(info, { mode: 0o700 });
      fs.chmodSync(info, 0o700);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!fs.lstatSync(info).isDirectory()) throw new Error(`the clone ${clone}: ${info} is not a directory`);
  let cur: string | undefined;
  try {
    const f = fs.lstatSync(file);
    if (!f.isFile()) throw new Error(`the clone ${clone}: ${file} is not a regular file`);
    cur = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (cur === MERGE_ATTRIBUTES) return;
  atomicWrite(file, MERGE_ATTRIBUTES, 0o644);
}

/** The force flags `worktree add` needs at a path whose dir is gone: one over a stale entry, two over a locked one. */
function overrides(here: Listed | undefined): string[] {
  if (here === undefined) return [];
  return here.locked ? ['-f', '-f'] : ['-f'];
}

/** Throws unless the record's admin dir is `<clone>/worktrees/<n>`, a real dir whose `gitdir` file names `<worktree>/.git`. */
function checkAdminDir(id: TaskId, clone: string, rec: WorktreeRecord): void {
  const base = path.join(clone, 'worktrees');
  const name = path.basename(rec.gitDir);
  if (rec.gitDir !== path.join(base, name)) throw new Error(`task ${id}: its recorded git dir ${rec.gitDir} is not under ${base}`);
  const elsewhere = realPathProblem(clone, ['worktrees', name]);
  if (elsewhere !== undefined) throw new Error(`task ${id}: its git dir: ${elsewhere}`);
  let gitdir: string;
  try {
    gitdir = fs.readFileSync(path.join(rec.gitDir, 'gitdir'), 'utf8').trim();
  } catch (error) {
    throw new Error(`task ${id}: its git dir ${rec.gitDir} has no readable gitdir file (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  if (!samePath(gitdir, path.join(rec.worktree, '.git'))) {
    throw new Error(`task ${id}: its git dir ${rec.gitDir} belongs to ${gitdir}, not ${path.join(rec.worktree, '.git')}`);
  }
}

/** The task's record, or undefined unless all three of worktree, branch and git_dir are set. */
function recordOf(task: TaskRow): WorktreeRecord | undefined {
  if (task.worktree === null || task.branch === null || task.git_dir === null) return undefined;
  return { worktree: task.worktree, branch: task.branch, gitDir: task.git_dir };
}

/** The commit `ref` names in the clone, or undefined when it names none. */
async function commitOf(e: GitEnv, ref: string): Promise<string | undefined> {
  const r = await git(e, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { okCodes: [0, 1] });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}

async function worktreeList(e: GitEnv): Promise<Listed[]> {
  return parseList((await git(e, ['worktree', 'list', '--porcelain', '-z'])).stdout);
}

/** The one `<clone>/worktrees/<n>` whose `gitdir` file names `<worktree>/.git`. */
function adminDirOf(clone: string, worktree: string): string {
  const base = path.join(clone, 'worktrees');
  const want = path.join(worktree, '.git');
  const found: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    // none
  }
  for (const n of names) {
    let gitdir: string;
    try {
      gitdir = fs.readFileSync(path.join(base, n, 'gitdir'), 'utf8').trim();
    } catch {
      continue;
    }
    if (samePath(gitdir, want)) found.push(path.join(base, n));
  }
  if (found.length !== 1) {
    throw new Error(`the clone ${clone} has ${found.length} admin dirs for the worktree ${worktree}, not one`);
  }
  return found[0]!;
}
