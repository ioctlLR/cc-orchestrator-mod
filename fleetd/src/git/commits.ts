// commits: the gate commit (STEP-2-PLAN §2.3, §3 2c, §6 G44; DESIGN §4 Commits and snapshots; G43 as
// amended by G98). The rules are pinned in the header of test/git/commits.test.ts; in short:
//
// - The tree is snapshots.ts's buildTree (a temporary index from the branch head, the head's
//   `.gitignore` rules, embedded repos left out); `commit-tree` onto the head as its one parent and
//   `update-ref refs/heads/<branch> <new> <head>`, so a branch moved meanwhile is refused, never
//   clobbered. Author and committer are fleetd's (`<state>/gitconfig`, G43).
// - G165: only after update-ref, the worker's own index is set to the new head (a mixed reset); a
//   re-issue sets it again.
// - G44: a re-issue first walks the branch from its head (to `last_gate_commit` inclusive when there
//   is one, at most LOOKBACK commits) for a fleetd commit whose `Fleet-Task` trailer is exactly this
//   task's id, whose `Fleet-Root` is its root and whose `Fleet-Db` is this store's id (Store.dbId,
//   random, kept in `meta`), and returns it, moving nothing. Without Fleet-Db an upstream commit, or
//   one from a reset database whose ids restart, could be taken for this gate.
// - The message names the gate node, the card root and its spec root; the gate task's notes (model
//   output) go in its body indented, so no line of them can be read as a trailer; the trailers are
//   the last paragraph.
// - Violations go on the pipeline's latest attempt that is neither the gate's nor a judge's (G166).

import type { Paths } from '../daemon/paths.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { git, type GitEnv } from './run.ts';
import { branchHead, buildTree, commitOf, dropTemp, refreshWorkerIndex, rootGit, serial, tempBase, type RootGit } from './snapshots.ts';
import type { Worktrees } from './worktrees.ts';

export interface Commits { commitGate(task: TaskRow, key?: number): Promise<{ commit: string }> }

export interface CommitsDeps { paths: Paths; store: Store; worktrees: Pick<Worktrees, 'envFor'> }

/** How far back (in commits) a re-issue looks for its gate commit. */
const LOOKBACK = 1000;
const FLEETD_EMAIL = 'fleetd@localhost';
const NOTES_MAX = 8000;

/** One line of plain text: control characters become spaces, capped. */
const oneLine = (s: string, max = 200): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

function notesText(notes: unknown): string | undefined {
  if (notes === null || notes === undefined) return undefined;
  const s = typeof notes === 'string' ? notes : JSON.stringify(notes);
  const clean = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return clean === '' ? undefined : clean.length > NOTES_MAX ? `${clean.slice(0, NOTES_MAX)}...` : clean;
}

export class GitCommits implements Commits {
  readonly #d: CommitsDeps;

  constructor(d: CommitsDeps) {
    this.#d = d;
  }

  commitGate(task: TaskRow, _key?: number): Promise<{ commit: string }> {
    let g: RootGit;
    try {
      g = rootGit(this.#d, task.root);
    } catch (error) {
      return Promise.reject(error);
    }
    return serial(g.e.gitDir, () => this.#commit(g, task));
  }

  async #commit(g: RootGit, task: TaskRow): Promise<{ commit: string }> {
    const head = await branchHead(g.e, g.branch);
    const found = await this.#find(g.e, task, head);
    if (found !== undefined) {
      await refreshWorkerIndex(g.e, head);
      return { commit: found };
    }
    const base = tempBase(this.#d.paths, g.root);
    let built;
    try {
      built = await buildTree(g.e, g.worktree, head, `${base}.index`, `${base}.exclude`);
    } finally {
      dropTemp(base);
    }
    const commit = (await git(g.e, ['commit-tree', built.tree, '-p', head], { input: this.#message(g, task) })).stdout.trim();
    await git(g.e, ['update-ref', '-m', `fleetd: gate ${oneLine(task.node)} (task ${task.id})`, `refs/heads/${g.branch}`, commit, head]);
    const worker = this.#d.store.snapshots.workerAttempt(g.root, task.id);
    if (worker !== undefined) this.#d.store.snapshots.addViolations(worker, built.violations);
    await refreshWorkerIndex(g.e, commit);
    return { commit };
  }

  /** G44: the fleetd commit on the branch whose trailers name this task and root, if any. */
  async #find(e: GitEnv, task: TaskRow, head: string): Promise<string | undefined> {
    const range = [head];
    const gate = this.#d.store.pipelines.get(task.root)?.last_gate_commit ?? null;
    if (gate !== null && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(gate) && await commitOf(e, gate) !== undefined) range.push(`${gate}^!`);
    const fmt = '--format=%H%x09%ae%x09%(trailers:key=Fleet-Task,valueonly,unfold,separator=%x2C)%x09%(trailers:key=Fleet-Root,valueonly,unfold,separator=%x2C)%x09%(trailers:key=Fleet-Db,valueonly,unfold,separator=%x2C)';
    const out = (await git(e, ['log', `--max-count=${LOOKBACK}`, '--no-show-signature', fmt, ...range, '--'])).stdout;
    const db = this.#d.store.dbId();
    for (const line of out.split('\n')) {
      const [commit, email, taskIds, roots, dbs] = line.split('\t');
      if (commit === undefined || email !== FLEETD_EMAIL) continue;
      if (taskIds === String(task.id) && roots === String(task.root) && dbs === db) return commit;
    }
    return undefined;
  }

  #message(g: RootGit, task: TaskRow): string {
    const pipeline = this.#d.store.pipelines.get(g.root);
    const node = oneLine(task.node);
    let what: string;
    if (pipeline?.template === 'spec') {
      what = `spec ${g.root}`;
    } else {
      const parent = pipeline?.parent_task ?? null;
      const spec = parent === null ? undefined : this.#d.store.tasks.get(parent)?.root;
      what = spec === undefined ? `card ${g.root} (no spec parent)` : `card ${g.root} of spec ${spec}`;
    }
    const lines = [
      `fleetd: ${node} accepted for ${what}`,
      '',
      `Gate ${node} (task ${task.id}) of pipeline ${g.root}, template ${oneLine(pipeline?.template ?? g.task.template)}, branch ${oneLine(g.branch)}.`,
    ];
    const notes = notesText(task.notes);
    if (notes !== undefined) lines.push('', 'Notes on the gate task:', ...notes.split('\n').map((l) => `    ${l}`));
    lines.push('', `Fleet-Task: ${task.id}`, `Fleet-Root: ${g.root}`, `Fleet-Gate: ${node}`, `Fleet-Db: ${this.#d.store.dbId()}`, '');
    return lines.join('\n');
  }
}
