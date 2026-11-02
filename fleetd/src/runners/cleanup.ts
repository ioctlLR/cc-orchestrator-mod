// cleanup: what fleetd removes when a pipeline closes, and the gc passes (STEP-2-PLAN §3 6d, §6 G46; 8c's
// `gc`; DESIGN §4 Cleanup, §8 Storage, §0 park; G93, G148, G154, G240, G246, G247). The rules are pinned in
// the header of test/runners/cleanup.test.ts; in short:
//
// - cleanup(root), closed or cancelled pipelines only: the worktree removed (`worktree remove --force`)
//   and the clone's stale entries pruned; the branch (fleet/<root> or fleet/spec/<root>) and every ref
//   under refs/fleet/<root>/ deleted; for each task of the pipeline <workers>/<task>/ and the ESA job dir
//   <esa>/jobs/<task>-<n> of each attempt removed. A symlink is removed, never followed. <tasks>/<task>/ is
//   retention's. Idempotent. Before any of it, evidence.ts writes <tasks>/<task>/evidence/ (10b); its failures
//   are logged and recorded and never stop the removal.
// - retention(): <tasks>/<task>/, evidence included, of every task of a pipeline closed more than retention_days ago, unless
//   its parent pipeline is still open (G247).
// - stale(): an open pipeline with no task state change (its own tasks and its open descendants') for
//   stale_days, and nobody waited on, is marked and gets an issue for its account; staleGraceMs after the
//   mark, still unchanged, it gets the engine's cancel. A change, or a person waited on, clears the mark.
//   A pipeline whose parent pipeline is open is never marked itself: its parent covers it.
// - pruneIncoming() (G148): objects/tmp_objdir-incoming-* dirs untouched for an hour, in clones with no
//   stream open.
// - startup(): cleanup() for every closed or cancelled pipeline that still has its worktree dir, a branch
//   or refs under refs/fleet/<root>/.
// - gc() (7a review, G272): git never auto-gcs under fleetd (`gc.auto=0` in run.ts's -c set), so this pass
//   packs each configured clone with no stream open and no fleetd git act in flight on it (deps.gitBusy):
//   `git gc --prune=<GC_PRUNE_DAYS>.days.ago`. The trees fleetd pins at result-tool calls have no ref, so the
//   expiry is longer than a pin is read (a manifest names a pruned one "rev gone").

import fs from 'node:fs';
import path from 'node:path';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ProjectKey, TaskId } from '../domain.ts';
import { dotGitProblem, realPathProblem } from '../git/clone-path.ts';
import { git, type GitEnv } from '../git/run.ts';
import type { PipelineRow } from '../store/pipelines.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from '../templates/engine.ts';
import type { Ports } from '../templates/ports.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { captureEvidence, type EvidenceLimits } from './evidence.ts';
import { cloneOf, errText } from './forge.ts';

export { EVIDENCE_DIFF_BYTES, EVIDENCE_FILE_BYTES, EVIDENCE_MAX_ENTRIES, EVIDENCE_MAX_ITEMS, EVIDENCE_PIPELINE_BYTES, EVIDENCE_TIMEOUT_MS } from './evidence.ts';

export interface CleanupDeps {
  paths: Paths; store: Store; config: () => FleetConfig; clock: Clock;
  issues: Pick<Ports, 'raiseIssue'>;
  events: { handle(ev: EngineEvent): Promise<void> };
  /** G148: whether a git_stream is open on the clone (9b wires GitStreams' answer). */
  streamOpen(clone: string): boolean;
  /** How long a marked pipeline stays before it is cancelled. */
  staleGraceMs: number;
  /** gc(): whether fleetd has a git act (a worktree ensure, a snapshot) in flight on the clone (9b wires it). */
  gitBusy?(clone: string): boolean;
  /** 10b: the evidence limits, each defaulting to evidence.ts's export. */
  evidence?: EvidenceLimits;
}

/** gc(): unreferenced objects younger than this many days are kept (longer than a pinned tree is read, G272). */
export const GC_PRUNE_DAYS = 30;
/** gc() may take a while on a large clone. */
const GC_TIMEOUT_MS = 30 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A quarantine dir untouched this long is no push in flight (G148). */
const INCOMING_MS = 60 * 60 * 1000;
const INCOMING = /^tmp_objdir-incoming-/;

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Removes `p`: a link or file is unlinked, a dir removed recursively without following any link in it. */
function removeNoFollow(p: string): boolean {
  const st = lstatOrNull(p);
  if (st === null) return false;
  if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
  else fs.unlinkSync(p);
  return true;
}

/** The newest mtime in a tree, by lstat (no link followed). */
function newestMtime(p: string): number {
  const st = fs.lstatSync(p);
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(p)) {
      try {
        newest = Math.max(newest, newestMtime(path.join(p, e)));
      } catch {
        // gone meanwhile
      }
    }
  }
  return newest;
}

/** A project's clone, checked like 2b's; undefined when the key has none on disk. */
interface Clone { key: ProjectKey; parts: string[]; clone: string; env: GitEnv }

export class Cleanup {
  readonly #d: CleanupDeps;

  constructor(d: CleanupDeps) {
    this.#d = d;
  }

  #clone(key: ProjectKey | null): Clone | undefined {
    if (key === null) return undefined;
    const parts = key.split('/');
    if (parts.length !== 3) return undefined;
    const { clone, env } = cloneOf(this.#d.paths, key);
    if (!lstatOrNull(clone)?.isDirectory()) return undefined;
    const elsewhere = realPathProblem(this.#d.paths.projects, parts) ?? dotGitProblem(clone);
    if (elsewhere !== undefined) throw new Error(`project ${key}: ${elsewhere}`);
    return { key, parts, clone, env };
  }

  /** The root's worktree path: its record, or where 2b would put it; checked to resolve under <worktrees>. */
  #worktreeOf(root: TaskRow, c: Clone): string {
    const levels = [...c.parts, String(root.id)];
    const elsewhere = realPathProblem(this.#d.paths.worktrees, levels);
    if (elsewhere !== undefined) throw new Error(`pipeline ${root.id}: ${elsewhere}`);
    const want = path.join(this.#d.paths.worktrees, ...levels);
    if (root.worktree !== null && path.resolve(root.worktree) !== want) {
      throw new Error(`pipeline ${root.id}: its recorded worktree ${root.worktree} is not ${want}`);
    }
    return want;
  }

  /** The root's branches and refs/fleet/<root>/ refs present in the clone. */
  async #refs(root: TaskId, c: Clone): Promise<string[]> {
    const mine = (r: string): boolean => r === `refs/heads/fleet/${root}` || r === `refs/heads/fleet/spec/${root}` || r.startsWith(`refs/fleet/${root}/`);
    const out = await git(c.env, ['for-each-ref', '--format=%(refname)', `refs/heads/fleet/${root}`, `refs/heads/fleet/spec/${root}`, `refs/fleet/${root}/`]);
    return out.stdout.split('\n').filter((r) => r !== '' && mine(r));
  }

  async cleanup(root: TaskId, _key?: number): Promise<void> {
    const pl = this.#d.store.pipelines.get(root);
    if (pl === undefined) throw new Error(`cleanup: unknown pipeline ${root}`);
    if (pl.state === 'open') throw new Error(`cleanup: pipeline ${root} is open; only a closed or cancelled one is cleaned`);
    const rootTask = this.#d.store.tasks.get(root);
    if (rootTask === undefined) throw new Error(`cleanup: pipeline ${root} has no root task`);
    const c = this.#clone(rootTask.project);
    try {
      await captureEvidence(this.#d, root, c);
    } catch (e) {
      log('warn', 'cleanup: the evidence capture failed', { root, error: errText(e) });
    }
    if (c !== undefined) {
      const wt = this.#worktreeOf(rootTask, c);
      const st = lstatOrNull(wt);
      if (st !== null) {
        if (!st.isDirectory()) {
          fs.unlinkSync(wt);
        } else {
          try {
            await git(c.env, ['worktree', 'remove', '--force', wt]);
          } catch (e) {
            // Not a registered worktree (or git would not remove it): fleetd's own dir, removed directly.
            log('warn', 'cleanup: worktree remove failed; removing the dir', { root, worktree: wt, error: errText(e) });
            removeNoFollow(wt);
          }
        }
      }
      await git(c.env, ['worktree', 'prune']);
      const refs = await this.#refs(root, c);
      if (refs.length > 0) await git(c.env, ['update-ref', '--stdin'], { input: refs.map((r) => `delete ${r}\n`).join('') });
    }
    for (const t of this.#d.store.tasks.byRoot(root)) {
      removeNoFollow(path.join(this.#d.paths.workers, String(t.id)));
      for (const a of this.#d.store.attempts.byTask(t.id)) removeNoFollow(path.join(this.#d.paths.esaState, 'jobs', `${t.id}-${a.n}`));
    }
    log('info', 'cleanup: pipeline cleaned', { root, state: pl.state });
  }

  async retention(): Promise<TaskId[]> {
    const keepMs = this.#d.config().policy.retention_days * DAY_MS;
    const now = this.#d.clock.now();
    const out: TaskId[] = [];
    for (const pl of this.#d.store.pipelines.ended()) {
      if (pl.closed_at === null || now - pl.closed_at <= keepMs) continue;
      if (this.#parentOpen(pl)) continue;
      let removed = false;
      for (const t of this.#d.store.tasks.byRoot(pl.root)) {
        if (removeNoFollow(path.join(this.#d.paths.tasks, String(t.id)))) removed = true;
      }
      if (removed) out.push(pl.root);
    }
    return out;
  }

  #parentOpen(pl: PipelineRow): boolean {
    if (pl.parent_task === null) return false;
    const parent = this.#d.store.tasks.get(pl.parent_task);
    return parent !== undefined && this.#d.store.pipelines.get(parent.root)?.state === 'open';
  }

  async stale(): Promise<{ marked: TaskId[]; cancelled: TaskId[] }> {
    const cfg = this.#d.config();
    const staleMs = cfg.policy.stale_days * DAY_MS;
    const now = this.#d.clock.now();
    const asked = new Set(this.#d.store.asks.pending().map((a) => a.task));
    const marked: TaskId[] = [];
    const cancelled: TaskId[] = [];
    for (const pl of this.#d.store.pipelines.open()) {
      // A child of an open pipeline goes stale with its parent, which counts its changes: one mark, one issue.
      if (this.#parentOpen(pl)) {
        if (pl.stale_marked_at !== null) this.#d.store.pipelines.setStaleMarked(pl.root, null);
        continue;
      }
      const pipelines = [pl, ...this.#openDescendants(pl.root)];
      let newest = 0;
      let waiting = false;
      for (const p of pipelines) {
        newest = Math.max(newest, p.created_at);
        for (const t of this.#d.store.tasks.byRoot(p.root)) {
          for (const e of this.#d.store.tasks.events(t.id)) newest = Math.max(newest, e.at);
          if (this.#waitsOnPerson(t, asked)) waiting = true;
        }
      }
      if (waiting || now - newest <= staleMs) {
        if (pl.stale_marked_at !== null) this.#d.store.pipelines.setStaleMarked(pl.root, null);
        continue;
      }
      if (pl.stale_marked_at === null) {
        this.#d.store.pipelines.setStaleMarked(pl.root, now);
        const days = Math.floor((now - newest) / DAY_MS);
        this.#d.issues.raiseIssue({
          account: pl.account, kind: 'stale', root: pl.root, title: `pipeline ${pl.root} is stale`,
          text: `pipeline ${pl.root} (${pl.template}) has had no state change for ${days} days and waits on nobody; fleetd cancels it in ${Math.round(this.#d.staleGraceMs / DAY_MS * 10) / 10} days unless it moves`,
        });
        marked.push(pl.root);
      } else if (now - pl.stale_marked_at >= this.#d.staleGraceMs) {
        await this.#d.events.handle({ kind: 'cancel', task: pl.root });
        cancelled.push(pl.root);
      }
    }
    return { marked, cancelled };
  }

  /** The open pipelines spawned from this one's tasks, and theirs, by root. */
  #openDescendants(root: TaskId): PipelineRow[] {
    const out: PipelineRow[] = [];
    const seen = new Set<TaskId>([root]);
    const queue = [root];
    while (queue.length > 0) {
      for (const child of this.#d.store.tasks.children(queue.shift()!)) {
        if (seen.has(child)) continue;
        seen.add(child);
        const p = this.#d.store.pipelines.get(child);
        if (p?.state !== 'open') continue;
        out.push(p);
        queue.push(child);
      }
    }
    return out;
  }

  /** A check by user in needs-approval, a park on an open user-rung question, or a park on a pending ask. */
  #waitsOnPerson(t: TaskRow, asked: ReadonlySet<TaskId>): boolean {
    if (t.state === 'needs-approval') return t.performer?.kind === 'user' || asked.has(t.id);
    if (t.state === 'needs-input') return this.#d.store.questions.open(t.id).some((q) => q.rung === 'user');
    return false;
  }

  async pruneIncoming(): Promise<string[]> {
    const now = this.#d.clock.now();
    const out: string[] = [];
    for (const key of this.#d.config().projects.keys()) {
      let c: Clone | undefined;
      try {
        c = this.#clone(key);
      } catch (e) {
        log('warn', 'cleanup: clone skipped', { project: key, error: errText(e) });
        continue;
      }
      if (c === undefined || this.#d.streamOpen(c.clone)) continue;
      const objects = path.join(c.clone, 'objects');
      let names: string[];
      try {
        names = fs.readdirSync(objects);
      } catch {
        continue;
      }
      for (const name of names.filter((n) => INCOMING.test(n)).sort()) {
        const d = path.join(objects, name);
        try {
          if (!fs.lstatSync(d).isDirectory()) continue;
          if (now - newestMtime(d) <= INCOMING_MS) continue;
          fs.rmSync(d, { recursive: true, force: true });
          out.push(d);
        } catch (e) {
          log('warn', 'cleanup: quarantine dir not removed', { dir: d, error: errText(e) });
        }
      }
    }
    if (out.length > 0) log('info', 'cleanup: stale quarantine dirs removed (G148)', { dirs: out });
    return out;
  }

  /** Packs each configured clone with no stream open and nothing of fleetd's in flight; returns the clones gc'd. */
  async gc(): Promise<string[]> {
    const out: string[] = [];
    for (const key of this.#d.config().projects.keys()) {
      let c: Clone | undefined;
      try {
        c = this.#clone(key);
      } catch (e) {
        log('warn', 'cleanup: clone skipped', { project: key, error: errText(e) });
        continue;
      }
      if (c === undefined || this.#d.streamOpen(c.clone) || this.#d.gitBusy?.(c.clone) === true) continue;
      try {
        await git(c.env, ['gc', '--quiet', `--prune=${GC_PRUNE_DAYS}.days.ago`], { timeoutMs: GC_TIMEOUT_MS });
        out.push(c.clone);
      } catch (e) {
        log('warn', 'cleanup: gc failed', { project: key, error: errText(e) });
      }
    }
    return out;
  }

  /**
   * Runs in the background once the socket is up (wire.ts). `roots` is the ended pipelines as wire.ts snapshotted
   * them before listen: a pipeline closing later has its own cleanup effect, with its wait for live jobs and its
   * serial(), and is never touched here (default: every ended pipeline now). `stopped` ends the pass between
   * pipelines at shutdown; `busy` names a root the close port is cleaning now.
   */
  async startup(o: { roots?: readonly TaskId[]; stopped?: () => boolean; busy?: (root: TaskId) => boolean } = {}): Promise<TaskId[]> {
    const out: TaskId[] = [];
    for (const root of o.roots ?? this.#d.store.pipelines.ended().map((pl) => pl.root)) {
      if (o.stopped?.() === true) break;
      if (o.busy?.(root) === true) continue;
      try {
        if (!(await this.#leftovers(root))) continue;
        await this.cleanup(root);
        out.push(root);
      } catch (e) {
        log('warn', 'cleanup: startup cleanup of a pipeline failed', { root, error: errText(e) });
      }
    }
    return out;
  }

  async #leftovers(root: TaskId): Promise<boolean> {
    const rootTask = this.#d.store.tasks.get(root);
    if (rootTask === undefined) return false;
    const c = this.#clone(rootTask.project);
    if (c === undefined) return false;
    if (lstatOrNull(this.#worktreeOf(rootTask, c)) !== null) return true;
    return (await this.#refs(root, c)).length > 0;
  }
}
