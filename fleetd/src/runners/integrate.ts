// integrate: the card's `integrate` node, script:integrate (STEP-2-PLAN §3 6c; DESIGN §0, §4 Integrate,
// Routing, Commits and snapshots, Bootstrap "Resync" and "Script runs change no tracked file", §4a; G44,
// G98, G162–G164, G171, G173, G190–G194, G221, G274; G335, G336). The rules are pinned in the headers of
// test/runners/integrate{,-conflict,-review}.test.ts; in short:
//
// - The task is the card's running integrate node; the spec is the root of the card pipeline's parent
//   task. Project and merge.json are the card root's, read from config() at the call.
// - Everything below runs inside runner.exclusive(spec), and within it exclusive(card), so two integrates
//   into one spec never overlap (6a's mutex, G171); the spec is always taken first.
// - `failed` (not the card's doing) has no engine event (integrateEvent → null; G370): an ok:false at
//   integrate routes to the card's fix and would cost it a round. The scheduler stalls the act and runs it
//   again (backoff, or at once when a person acts). No unit_test raises the engineer's issue keyed
//   `unit-test-config:<project key>` (test-run.ts); a failed spec bootstrap (bootstrap.json via status()) one
//   keyed `spec-bootstrap:<spec>`. Both before any merge. A spec bootstrap that waited on an ask is run
//   again first (outside the hold; the ask may be answered since); still waiting, the outcome is `pending`,
//   an outage (the task back to ready, no attempt used), and the scheduler holds the card's acts on the
//   spec's ask. A plain failure is not run again here: a re-run would raise a fresh ask. Each issue kind has its own
//   standalone key (`integrate-merge:<spec>`, `spec-resync:<spec>` too), never the spec's root key, which
//   the store upserts by (account, root), so one cannot overwrite another.
// - Recovery first, in the spec worktree: MERGE_HEAD → `merge --abort` (`--quit` when the abort fails);
//   then always 2c's reset to the spec head (G164: tracked files restored, untracked files and nested
//   repos cleaned, ignored files and TOOL_DIRS kept, no `reset --hard`, the branch unmoved). Always, not
//   only when `status` says dirty: a unit-test run there may have planted a `.gitignore` that hides its
//   leftovers from `status`, and the reset unlinks it.
// - The card worktree (I7): its tree by 2c's rules (snapshots.ts buildTree: nested repos and TOOL_DIRS
//   out, the reference's gitlinks and `.gitignore` files kept) is committed onto the card branch by fleetd
//   when it differs from the head, or when the worktree holds a merge of the spec (MERGE_HEAD, left by a
//   conflict): then with parents [card head, that spec head], else the card head alone. G374: with a merge
//   held, the reference is not the card head but `git merge-tree --write-tree <card head> <spec head>`, so
//   the spec's own `.gitignore`, gitlink and un-ignored files survive the resolution; a `.gitignore` in the
//   conflict set is taken from the worktree as resolved (a regular file; gone when deleted; a gitignore
//   violation on the worker attempt when it matches neither side), a gitlink in it keeps the card head's
//   entry (the nested repo is never read, G163). A resolved tree with a conflict block left at one of
//   merge-tree's conflicted paths (its blob scanned like the conflict list's ranges, no attributes) is
//   `red`, nothing committed, the merge left for the fixer. The branch moves
//   only by `update-ref <branch> <new> <old>`; the merge is concluded with `merge --quit`, the worker's
//   index set to the new head (G165), violations recorded on the card's worker attempt.
// - A card head the spec branch already holds is integrated with nothing written (a re-run).
// - `merge --no-ff --no-commit <card head>` (the commit refs/heads/fleet/<card> names, so a tag of that
//   name is never taken; never a fast-forward). Every merge sees `* !merge` from the clone's
//   info/attributes (G335, written by every worktree ensure), and rerere is off.
// - Clean: a resync when the merge changed an input (bootstrap.inputs); G375: then every input whose
//   worktree bytes differ from the merge index (the lockfile a resolve rewrote) is staged, exactly as on
//   disk, so the commit carries it; then the unit tests (6a, script line, task = the integrate task, root =
//   the spec root, the spec worktree, `/bin/sh -c <unit_test>`). Green: `write-tree`, `commit-tree -p
//   <spec head> -p <card head>` (author fleetd; trailers Fleet-Task, Fleet-Root = the card root,
//   Fleet-Spec, Fleet-Db), `update-ref` guarded by the old spec head, `merge --quit`. Red, or a failed
//   resync: the spec merge aborted and reset, `red` with a report in the integrate task's artifact dir
//   (one-off.ts). Any rejection after the merge started aborts and resets the spec the same way (to the
//   new head once the branch moved), then rethrows. G375: after an abort that followed a resync, the spec
//   worktree is resynced again at its head (its deps were synced to the merge); a failure there is an
//   issue for the engineer.
// - Conflict: the spec merge aborted and reset; then `merge --no-ff --no-commit <spec head>` in the card
//   worktree leaves the markers and MERGE_HEAD there (the card branch unmoved). Groups: one per conflicted
//   file citing its marker ranges in the card worktree (at most MAX_RANGES; past that, or with none: a
//   binary or modify/delete conflict, the whole file); then per winner one group citing its card text and
//   its diff (limited to the conflicted files, at most DIFF_MAX bytes), one-off files in the integrate
//   task's artifact dir. The winners (G336) are the fleetd integrate merges on the spec branch's
//   first-parent line that the card does not hold (Fleet-Root and Fleet-Db this store's, author fleetd)
//   whose own diff (first parent → merge) touches a conflicted file; never the loser.
// - Every git is fleetd's (run.ts git(), G98's check first) with GIT_DIR from the root's record; nothing
//   reads a worktree's `.git` file. A git refusal or fault rejects run().

import fs from 'node:fs';
import path from 'node:path';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { Citation, CitationGroup, TaskId } from '../domain.ts';
import { git, type GitEnv } from '../git/run.ts';
import { branchHead, buildTree, commitOf, dropTemp, refreshWorkerIndex, resetTo, tempBase, withIndex } from '../git/snapshots.ts';
import { recordBase, type WorktreeRecord, type Worktrees } from '../git/worktrees.ts';
import type { Violation } from '../store/snapshots.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from '../templates/engine.ts';
import type { IssueSpec, Ports } from '../templates/ports.ts';
import { log } from '../util/log.ts';
import { waitingOnAsk, type Bootstrapper } from './bootstrap/index.ts';
import { engineerOf } from './forge.ts';
import { capWords, writeOneOff } from './one-off.ts';
import type { ScriptRunner } from './run.ts';
import { UNIT_TEST_REPORT, raiseUnitTestIssue, redHeader, unitTestOf, type ScriptEvent } from './test-run.ts';

export type IntegrateOutcome =
  | { kind: 'integrated'; head: string }
  | { kind: 'conflict'; files: string[]; groups: CitationGroup[] }
  | { kind: 'red'; report: string }
  | { kind: 'failed'; reason: string; report?: string }
  /** The spec's bootstrap waits on an ask: the task goes back to ready, no attempt used, held until it is answered. */
  | { kind: 'pending'; reason: string };

export interface IntegrateDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  worktrees: Pick<Worktrees, 'ensureSpec' | 'ensureCard' | 'envFor'>;
  runner: Pick<ScriptRunner, 'run' | 'exclusive'>;
  bootstrap: Pick<Bootstrapper, 'status' | 'inputs' | 'resync' | 'bootstrap'>;
  artifacts: Pick<Ports, 'readArtifact' | 'writeArtifact'>;
  issues: Pick<Ports, 'raiseIssue'>;
}

/**
 * The engine's event for an outcome: integrated → ok; red → ok false with the report; conflict → ok false
 * with the groups. `failed` is not the card's doing and has no event (null): the caller leaves the task
 * to the engineer's issue rather than send the card to fix for it.
 */
export function integrateEvent(task: TaskRow, o: IntegrateOutcome): ScriptEvent | Extract<EngineEvent, { kind: 'outage' }> | null {
  switch (o.kind) {
    case 'pending': return { kind: 'outage', task: task.id, reason: o.reason };
    case 'integrated': return { kind: 'script', task: task.id, ok: true };
    case 'red': return { kind: 'script', task: task.id, ok: false, report: o.report };
    case 'conflict': return { kind: 'script', task: task.id, ok: false, conflict: { groups: o.groups } };
    case 'failed': return null;
  }
}

const FLEETD_EMAIL = 'fleetd@localhost';
/** The most of a file the marker scan reads; a larger one is cited whole. */
export const MARKER_SCAN_MAX = 16 * 1024 * 1024;
/** The most marker ranges one file's citation carries; past it the file is cited whole. */
export const MAX_RANGES = 100;
/** The most of a winner's diff kept in its one-off file, in bytes. */
export const DIFF_MAX = 4 * 1024 * 1024;
/** rerere off: an `rr-cache` dir would otherwise turn it on and replay a recorded resolution. */
const NO_RERERE = ['-c', 'rerere.enabled=false'];

const zList = (out: string): string[] => out.split('\0').filter((f) => f !== '');
const byteSort = (xs: string[]): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const isGitignore = (p: string): boolean => p === '.gitignore' || p.endsWith('/.gitignore');
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function isAncestor(e: GitEnv, a: string, b: string): Promise<boolean> {
  return (await git(e, ['merge-base', '--is-ancestor', a, b], { okCodes: [0, 1] })).code === 0;
}

/** The first line of a regular file, opened O_NOFOLLOW|O_NONBLOCK; undefined when absent or not a regular file. */
function readSmall(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096) return undefined;
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The commit in `<gitDir>/MERGE_HEAD` (fleetd's record of the git dir): undefined when none, '' when it holds no commit id. */
function mergeHeadOf(gitDir: string): string | undefined {
  const file = path.join(gitDir, 'MERGE_HEAD');
  let present = false;
  try {
    fs.lstatSync(file);
    present = true;
  } catch {
    // none
  }
  if (!present) return undefined;
  const first = readSmall(file)?.split('\n')[0]?.trim() ?? '';
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(first) ? first : '';
}

/** Whether `<worktree>/<rel>` is a regular file with every dir above it a real dir (no symlink followed). */
function regularIn(worktree: string, rel: string): boolean {
  const parts = rel.split('/');
  let cur = worktree;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (i === parts.length - 1) return st.isFile();
    if (!st.isDirectory()) return false;
  }
  return false;
}

/** Throws unless the worktree's HEAD is its recorded branch (so a merge there is a merge into that branch). */
async function onBranch(e: GitEnv, rec: WorktreeRecord): Promise<void> {
  const r = await git(e, ['symbolic-ref', '-q', 'HEAD'], { okCodes: [0, 1] });
  if (r.code !== 0 || r.stdout.trim() !== `refs/heads/${rec.branch}`) {
    throw new Error(`integrate: the worktree ${rec.worktree} is not on ${rec.branch} (HEAD is ${r.code === 0 ? r.stdout.trim() : 'detached'})`);
  }
}

/** The unmerged paths of the worktree's index, sorted. */
async function unmerged(e: GitEnv): Promise<string[]> {
  return byteSort([...new Set(zList((await git(e, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout))]);
}

/** `<mode> <oid>` by path of `rev`'s entries at the given paths. */
async function entriesAt(e: GitEnv, rev: string, paths: string[]): Promise<Map<string, { mode: string; oid: string }>> {
  const out = new Map<string, { mode: string; oid: string }>();
  if (paths.length === 0) return out;
  const r = await git(e, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', rev, '--', ...paths]);
  for (const rec of zList(r.stdout)) {
    const tab = rec.indexOf('\t');
    const [mode = '', , oid = ''] = rec.slice(0, tab).split(' ');
    out.set(rec.slice(tab + 1), { mode, oid });
  }
  return out;
}

/**
 * The 1-based [start, end] ranges of the conflict blocks in a regular file; [] for none or an unreadable
 * one. A `<<<<<<<` inside an open block does not restart it.
 */
function markerRanges(file: string): [number, number][] {
  let fd: number | undefined;
  let text: string;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MARKER_SCAN_MAX) return [];
    text = fs.readFileSync(fd).toString('utf8');
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return rangesIn(text);
}

/** The 1-based [start, end] ranges of the conflict blocks (`<<<<<<<` .. `>>>>>>>`) in a text. */
function rangesIn(text: string): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  text.split('\n').forEach((l, i) => {
    if (l.startsWith('<<<<<<<') && start === 0) start = i + 1;
    else if (l.startsWith('>>>>>>>') && start > 0) { out.push([start, i + 1]); start = 0; }
  });
  return out;
}

interface Ctx {
  task: TaskRow; card: TaskId; spec: TaskId; cmd: string;
  specRec: WorktreeRecord; cardRec: WorktreeRecord; se: GitEnv; ce: GitEnv;
}

export class Integrate {
  readonly #d: IntegrateDeps;

  constructor(d: IntegrateDeps) {
    this.#d = d;
  }

  async run(task: TaskRow): Promise<IntegrateOutcome> {
    const d = this.#d;
    const card = task.root;
    const parent = d.store.pipelines.get(card)?.parent_task ?? null;
    if (parent === null) throw new Error(`integrate: card ${card} has no spec parent (its pipeline has no parent task)`);
    const spec = d.store.tasks.get(parent)?.root;
    if (spec === undefined) throw new Error(`integrate: card ${card}'s parent task ${parent} is unknown`);
    const cfg = d.config();
    const u = unitTestOf(d.store, cfg, card);
    if ('why' in u) {
      log('warn', 'integrate: failed', { task: task.id, root: card, spec, why: u.why });
      raiseUnitTestIssue(d.issues, cfg, card, u.key, `the integrate of card ${card} into spec ${spec}`, u.why);
      return { kind: 'failed', reason: u.why };
    }
    const specRec = await d.worktrees.ensureSpec(spec);
    const cardRec = await d.worktrees.ensureCard(card);
    // A spec bootstrap that waited on an ask runs again (the ask may be answered since), outside the hold, which the
    // bootstrap takes itself. Only a pending one: a plain failure is the engineer's issue, and a re-run would ask again.
    if (d.bootstrap.status(spec)?.pending === true) {
      const st = await d.bootstrap.bootstrap({ root: spec, kind: 'spec' });
      if (!st.ok && st.pending === true) return { kind: 'pending', reason: waitingOnAsk(st.ask) };
    }
    return d.runner.exclusive(spec, () => d.runner.exclusive(card, async () => {
      // Read under the hold: a spec bootstrap runs under the same mutex.
      const status = d.bootstrap.status(spec);
      if (status !== undefined && !status.ok) {
        return this.#fail(task, spec, 'spec-bootstrap', `the bootstrap of spec ${spec}'s worktree failed (${status.reason ?? 'no reason given'}), so no card integrates into it`, status.report);
      }
      const ctx: Ctx = { task, card, spec, cmd: u.cmd, specRec, cardRec, se: d.worktrees.envFor(spec), ce: d.worktrees.envFor(card) };
      return this.#integrate(ctx);
    }));
  }

  /**
   * `failed`, with an issue for the engineer keyed `<kind>:<spec>` (spec-bootstrap, integrate-merge): the
   * store upserts root-keyed issues by (account, root), so each kind has its own key and none overwrites
   * another (spec-resync likewise). Nothing has been merged.
   */
  #fail(task: TaskRow, spec: TaskId, kind: string, reason: string, report?: string): IntegrateOutcome {
    log('warn', 'integrate: failed', { task: task.id, root: task.root, spec, why: reason });
    this.#raise(kind, spec, `the integrate of card ${task.root} into spec ${spec} cannot run`, reason);
    return { kind: 'failed', reason, ...(report !== undefined ? { report } : {}) };
  }

  async #integrate(c: Ctx): Promise<IntegrateOutcome> {
    const { se, specRec } = c;
    await onBranch(se, specRec);
    const specHead = await this.#recover(c);
    const card = await this.#commitCard(c, specHead);
    if (typeof card !== 'string') return card;
    const cardHead = card;
    if (await isAncestor(se, cardHead, specHead)) {
      log('info', 'integrate: the spec branch already holds the card', { task: c.task.id, card: c.card, spec: c.spec, head: specHead });
      return { kind: 'integrated', head: specHead };
    }
    let resynced = false;
    let moved: string | undefined;
    /** The spec merge aborted and reset (to the new head once the branch moved); a resync undone when one ran. */
    const undo = async (): Promise<void> => {
      await this.#abortSpec(c, moved ?? specHead);
      if (resynced && moved === undefined) await this.#resyncBack(c);
    };
    try {
      const m = await git(se, [...NO_RERERE, 'merge', '--no-ff', '--no-commit', cardHead], { okCodes: [0, 1, 2] });
      if (m.code !== 0) {
        const files = await unmerged(se);
        await this.#abortSpec(c, specHead);
        if (files.length === 0) {
          return this.#fail(c.task, c.spec, 'integrate-merge', `git merge of card ${c.card} (${cardHead}) into ${specRec.branch} failed with no conflicted file (exit ${m.code})`);
        }
        return await this.#conflict(c, specHead, cardHead, files);
      }
      const changed = zList((await git(se, ['diff', '--cached', '--name-only', '--no-renames', '-z', specHead])).stdout).map((f) => path.normalize(f));
      const inputs = [...new Set(this.#d.bootstrap.inputs(c.spec).map((f) => path.normalize(f)))];
      if (changed.some((f) => inputs.includes(f))) {
        resynced = true;
        const rs = await this.#d.bootstrap.resync({ root: c.spec, task: c.task.id });
        if (!rs.ok) {
          await undo();
          const head = [
            `integrate of card ${c.card} into spec ${c.spec} (task ${c.task.id}): the merge changed a bootstrap input, and the resync of the spec worktree failed: ${rs.reason ?? 'no reason given'}`,
            ...(rs.reports.length > 0 ? ['', 'Its reports:', ...rs.reports.map((r) => `  ${r}`)] : []), '',
          ].join('\n');
          return { kind: 'red', report: writeOneOff(this.#d.paths, c.task.id, 'resync', 'log', head, rs.report) };
        }
        await this.#stageInputs(c, inputs);
      }
      const r = await this.#d.runner.run({
        task: c.task, root: c.spec, name: UNIT_TEST_REPORT, line: 'script', cwd: specRec.worktree, command: ['/bin/sh', '-c', c.cmd],
      });
      if (!r.ok) {
        await undo();
        const report = writeOneOff(this.#d.paths, c.task.id, UNIT_TEST_REPORT, 'log', redHeader(`integrate of card ${c.card} into spec ${c.spec} (task ${c.task.id})`, c.cmd, r), r.report);
        log('info', 'integrate: red', { task: c.task.id, card: c.card, spec: c.spec, report });
        return { kind: 'red', report };
      }
      const tree = (await git(se, ['write-tree'])).stdout.trim();
      const commit = (await git(se, ['commit-tree', tree, '-p', specHead, '-p', cardHead], { input: this.#specMessage(c, specHead, cardHead) })).stdout.trim();
      await git(se, ['update-ref', '-m', `fleetd: integrate card ${c.card} (task ${c.task.id})`, `refs/heads/${specRec.branch}`, commit, specHead]);
      moved = commit;
      await git(se, ['merge', '--quit']);
      log('info', 'integrate: integrated', { task: c.task.id, card: c.card, spec: c.spec, head: commit });
      return { kind: 'integrated', head: commit };
    } catch (error) {
      try {
        await undo();
      } catch (again) {
        log('error', 'integrate: the spec worktree could not be restored after a fault', { spec: c.spec, error: errText(again) });
      }
      throw error;
    }
  }

  /** Recovery: an interrupted merge aborted, the worktree back at the spec head (2c's reset). Returns that head. */
  async #recover(c: Ctx): Promise<string> {
    const head = await branchHead(c.se, c.specRec.branch);
    await this.#abortSpec(c, head);
    return head;
  }

  /** The spec worktree's merge aborted (when one is in progress) and the worktree reset to `head` by 2c's rules. */
  async #abortSpec(c: Ctx, head: string): Promise<void> {
    if (mergeHeadOf(c.se.gitDir) !== undefined) {
      try {
        await git(c.se, ['merge', '--abort']);
      } catch (error) {
        log('warn', 'integrate: merge --abort failed; forgetting the merge instead', { spec: c.spec, error: errText(error) });
        await git(c.se, ['merge', '--quit']);
      }
    }
    const base = tempBase(this.#d.paths, c.spec);
    try {
      await resetTo(c.se, c.specRec.worktree, head, head, base);
    } finally {
      dropTemp(base);
    }
  }

  /** G375: the spec worktree, reset to its head after a merge's resync, resynced again; a failure is the engineer's issue. */
  async #resyncBack(c: Ctx): Promise<void> {
    const rs = await this.#d.bootstrap.resync({ root: c.spec, task: c.task.id });
    if (rs.ok) return;
    log('warn', 'integrate: the resync back to the spec head failed', { spec: c.spec, why: rs.reason });
    this.#raise('spec-resync', c.spec, `spec ${c.spec}'s worktree could not be resynced to its head`,
      `After the integrate of card ${c.card} (task ${c.task.id}) was undone, the resync of spec ${c.spec}'s worktree at its head failed: ${rs.reason ?? 'no reason given'}. Its next unit-test runs may see the card's dependencies.`);
  }

  /** An issue for the engineer with its own standalone key `<kind>:<spec>`. */
  #raise(kind: string, spec: TaskId, title: string, text: string): void {
    const issue: IssueSpec = { account: engineerOf(this.#d.config()), kind, standalone_key: `${kind}:${spec}`, title, text };
    this.#d.issues.raiseIssue(issue);
  }

  /** G375: each input whose worktree bytes differ from the merge index (a lockfile the resync rewrote) staged as on disk. */
  async #stageInputs(c: Ctx, inputs: string[]): Promise<void> {
    const { se, specRec } = c;
    if (inputs.length === 0) return;
    const index = new Map<string, { mode: string; oid: string }>();
    for (const rec of zList((await git(se, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...inputs])).stdout)) {
      const tab = rec.indexOf('\t');
      const [mode = '', oid = ''] = rec.slice(0, tab).split(' ');
      index.set(rec.slice(tab + 1), { mode, oid });
    }
    for (const p of inputs) {
      if (!regularIn(specRec.worktree, p)) continue;
      const oid = (await git(se, ['hash-object', '-w', '--no-filters', '--', p])).stdout.trim();
      const had = index.get(p);
      if (had?.oid === oid) continue;
      const mode = had?.mode === '100755' ? '100755' : '100644';
      await git(se, ['update-index', '--add', '--cacheinfo', `${mode},${oid},${p}`]);
      log('info', 'integrate: staged an input the resync rewrote', { spec: c.spec, path: p });
    }
  }

  /**
   * G374: the reference tree a held merge's resolution is built from: the merge of the card head and the
   * spec head it took in, a conflicted `.gitignore` as the worktree resolved it and a conflicted gitlink as
   * the card head has it. Returns the tree, its violations and merge-tree's conflicted paths.
   */
  async #mergeReference(c: Ctx, head: string, taken: string): Promise<{ tree: string; violations: Violation[]; conflicted: string[] }> {
    const { ce, cardRec } = c;
    const mt = await git(ce, [...NO_RERERE, 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', head, taken], { okCodes: [0, 1] });
    const [tree = '', ...rest] = mt.stdout.split('\0');
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree)) throw new Error(`integrate: git merge-tree gave no tree for ${head} and ${taken}: ${JSON.stringify(mt.stdout.slice(0, 200))}`);
    const conflicted = [...new Set(rest.filter((f) => f !== ''))];
    if (conflicted.length === 0) return { tree, violations: [], conflicted };
    const [ours, theirs, merged] = await Promise.all([entriesAt(ce, head, conflicted), entriesAt(ce, taken, conflicted), entriesAt(ce, tree, conflicted)]);
    const violations: Violation[] = [];
    const edits: string[][] = [];
    for (const p of conflicted) {
      const gitlink = [ours.get(p), theirs.get(p), merged.get(p)].some((x) => x?.mode === '160000');
      if (gitlink) {
        const o = ours.get(p);
        edits.push(o !== undefined ? ['--add', '--cacheinfo', `${o.mode},${o.oid},${p}`] : ['--force-remove', '--', p]);
      } else if (isGitignore(p)) {
        if (!regularIn(cardRec.worktree, p)) {
          if (!fs.existsSync(path.join(cardRec.worktree, p))) edits.push(['--force-remove', '--', p]);
          continue; // not a regular file: the merged entry (with its markers) stands, and the marker scan sends it back
        }
        const oid = (await git(ce, ['hash-object', '-w', '--no-filters', '--', p])).stdout.trim();
        edits.push(['--add', '--cacheinfo', `100644,${oid},${p}`]);
        if (oid !== ours.get(p)?.oid && oid !== theirs.get(p)?.oid) violations.push({ kind: 'gitignore', path: p });
      }
    }
    if (edits.length === 0) return { tree, violations, conflicted };
    const base = tempBase(this.#d.paths, c.card);
    try {
      const ie = withIndex(ce, `${base}.index`);
      await git(ie, ['read-tree', '--reset', tree]);
      for (const e of edits) await git(ie, ['update-index', ...e]);
      return { tree: (await git(ie, ['write-tree'])).stdout.trim(), violations, conflicted };
    } finally {
      dropTemp(base);
    }
  }

  /**
   * The conflict blocks still in `tree` at the merge's conflicted paths (merge-tree's list), as
   * `<path>:<start>-<end>`: each blob read with `cat-file blob` (no attributes, no filters) and scanned like
   * the conflict list's markerRanges. Only those paths: a card's own marker-like fixtures elsewhere are not
   * leftovers. A blob over MARKER_SCAN_MAX is not scanned and counts as left (it cannot be shown clean).
   */
  async #markersLeft(e: GitEnv, tree: string, conflicted: string[]): Promise<string[]> {
    const out: string[] = [];
    const entries = await entriesAt(e, tree, conflicted);
    for (const p of conflicted) {
      const x = entries.get(p);
      if (x === undefined || !/^100(644|755)$/.test(x.mode)) continue;
      const size = Number((await git(e, ['cat-file', '-s', x.oid])).stdout.trim());
      if (!(size <= MARKER_SCAN_MAX)) { out.push(`${p}: ${size} bytes, over ${MARKER_SCAN_MAX}: not scanned, so it cannot be shown free of conflict blocks`); continue; }
      const text = (await git(e, ['cat-file', 'blob', x.oid], { bytesOnly: true })).bytes.toString('utf8');
      for (const [a, b] of rangesIn(text)) out.push(`${p}:${a}-${b}: a conflict block is left`);
    }
    return out;
  }

  /**
   * I7: the card worktree's tree committed onto the card branch when it differs or holds a merge of the
   * spec; the card head after, or `red` when the resolution still holds conflict markers.
   */
  async #commitCard(c: Ctx, specHead: string): Promise<string | IntegrateOutcome> {
    const { ce, cardRec } = c;
    await onBranch(ce, cardRec);
    const head = await branchHead(ce, cardRec.branch);
    const mh = mergeHeadOf(cardRec.gitDir);
    let taken: string | undefined;
    if (mh !== undefined && mh !== '' && await commitOf(ce, mh) === mh && await isAncestor(ce, mh, specHead)) taken = mh;
    else if (mh !== undefined) log('warn', 'integrate: the card worktree\'s MERGE_HEAD is not a spec head; committed with one parent', { card: c.card, mergeHead: mh });
    const ref = taken === undefined ? { tree: head, violations: [] as Violation[], conflicted: [] as string[] } : await this.#mergeReference(c, head, taken);
    const base = tempBase(this.#d.paths, c.card);
    let built;
    try {
      built = await buildTree(ce, cardRec.worktree, ref.tree, `${base}.index`, `${base}.exclude`);
    } finally {
      dropTemp(base);
    }
    const headTree = (await git(ce, ['rev-parse', '--verify', `${head}^{tree}`])).stdout.trim();
    if (taken === undefined && built.tree === headTree) {
      if (mh !== undefined) await git(ce, ['merge', '--quit']);
      return head;
    }
    if (taken !== undefined) {
      const left = await this.#markersLeft(ce, built.tree, ref.conflicted);
      if (left.length > 0) {
        const text = [
          `integrate of card ${c.card} (task ${c.task.id}): the resolved worktree still holds conflict markers, so nothing was committed or integrated; the merge of ${c.specRec.branch} at ${taken} is still in the worktree.`,
          '', ...left.map((x) => `  ${x}`), '',
        ].join('\n');
        log('info', 'integrate: the resolution still holds conflict markers', { task: c.task.id, card: c.card, count: left.length });
        return { kind: 'red', report: writeOneOff(this.#d.paths, c.task.id, 'unresolved', 'log', text) };
      }
    }
    const parents = taken === undefined ? ['-p', head] : ['-p', head, '-p', taken];
    const commit = (await git(ce, ['commit-tree', built.tree, ...parents], { input: this.#cardMessage(c, head, taken) })).stdout.trim();
    await git(ce, ['update-ref', '-m', `fleetd: integrate ${c.task.id} commits card ${c.card}'s tree`, `refs/heads/${cardRec.branch}`, commit, head]);
    if (mh !== undefined) await git(ce, ['merge', '--quit']);
    if (taken !== undefined) {
      // 10b: the evidence diff's base, once the take-in is in the head and not before: one abandoned leaves it alone.
      try {
        await recordBase(ce, c.card, taken);
      } catch (e) {
        log('warn', 'integrate: the evidence base was not recorded', { card: c.card, error: errText(e) });
      }
    }
    const violations = [...ref.violations, ...built.violations];
    const worker = this.#d.store.snapshots.workerAttempt(c.card, c.task.id);
    if (worker !== undefined && violations.length > 0) this.#d.store.snapshots.addViolations(worker, violations);
    await refreshWorkerIndex(ce, commit);
    log('info', 'integrate: committed the card worktree', { task: c.task.id, card: c.card, commit, parents: parents.filter((p) => p !== '-p') });
    return commit;
  }

  /** I6: the spec merged into the losing card's worktree, markers left; the conflict list. */
  async #conflict(c: Ctx, specHead: string, cardHead: string, files: string[]): Promise<IntegrateOutcome> {
    const { ce, cardRec } = c;
    await refreshWorkerIndex(ce, cardHead);
    const m = await git(ce, [...NO_RERERE, 'merge', '--no-ff', '--no-commit', specHead], { okCodes: [0, 1, 2] });
    if (mergeHeadOf(cardRec.gitDir) === undefined) {
      return this.#fail(c.task, c.spec, 'integrate-merge',
        `card ${c.card} conflicts with ${c.specRec.branch} in ${files.join(', ')}, but git merge of the spec head into the card's worktree left no merge (exit ${m.code})`);
    }
    const words = this.#d.config().policy.citation_header_words;
    const groups: CitationGroup[] = files.map((f) => {
      const lines = markerRanges(path.join(cardRec.worktree, f));
      const cite: Citation = lines.length > 0 && lines.length <= MAX_RANGES
        ? { path: f, lines }
        : lines.length > MAX_RANGES
          ? { path: f, note: `${lines.length} conflict blocks, more than ${MAX_RANGES}: the whole file` }
          : { path: f, note: 'no conflict markers (a binary or a modify/delete conflict): the whole file' };
      return { header: capWords(`Merge conflict in ${f}: the spec branch is merged into this worktree with the markers left; resolve each one`, words), citations: [cite] };
    });
    groups.push(...await this.#winners(c, specHead, cardHead, files, words));
    log('info', 'integrate: conflict', { task: c.task.id, card: c.card, spec: c.spec, files });
    return { kind: 'conflict', files, groups };
  }

  /** G336: the integrated cards the loser does not hold whose own diff touches a conflicted file, each card's text and diff as one-off files. */
  async #winners(c: Ctx, specHead: string, cardHead: string, files: string[], words: number): Promise<CitationGroup[]> {
    const { se } = c;
    const fmt = '--format=%H%x09%P%x09%ae%x09%(trailers:key=Fleet-Root,valueonly,unfold,separator=%x2C)%x09%(trailers:key=Fleet-Db,valueonly,unfold,separator=%x2C)';
    const out = (await git(se, ['log', '--first-parent', '--merges', '--no-show-signature', fmt, `${cardHead}..${specHead}`, '--'])).stdout;
    const db = this.#d.store.dbId();
    const conflicted = new Set(files);
    const groups: CitationGroup[] = [];
    for (const line of out.split('\n')) {
      const [commit, parentList, email, root, dbs] = line.split('\t');
      if (commit === undefined || commit === '' || email !== FLEETD_EMAIL || dbs !== db) continue;
      const winner = Number(root);
      if (!Number.isSafeInteger(winner) || winner <= 0 || winner === c.card || winner === c.spec) continue;
      const first = parentList?.split(' ')[0];
      if (first === undefined || first === '') continue;
      const touched = zList((await git(se, ['diff', '--name-only', '--no-renames', '-z', first, commit])).stdout);
      if (!touched.some((f) => conflicted.has(f))) continue;
      const row = this.#d.store.tasks.get(winner);
      const card = row === undefined ? undefined : this.#d.artifacts.readArtifact(row, 'card');
      const cardText = [
        `Card ${winner}, integrated into spec ${c.spec} as ${commit}: its card${card === undefined ? ' (none recorded)' : ''}.`, '',
        ...(card === undefined ? [] : [JSON.stringify(card, null, 2)]), '',
      ].join('\n');
      const raw = (await git(se, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', first, commit, '--', ...files], { bytesOnly: true })).bytes;
      const diff = raw.length > DIFF_MAX ? `${raw.subarray(0, DIFF_MAX).toString('utf8')}\n[cut at ${DIFF_MAX} bytes]\n` : raw.toString('utf8');
      const diffHead = `What card ${winner}'s integrate (${commit}) changed in the spec branch in the conflicted files: git diff ${first} ${commit} -- ${files.join(' ')}\n\n`;
      const cardFile = writeOneOff(this.#d.paths, c.task.id, `winner-${winner}-card`, 'txt', cardText);
      const diffFile = writeOneOff(this.#d.paths, c.task.id, `winner-${winner}-diff`, 'diff', `${diffHead}${diff}`);
      groups.push({
        header: capWords(`Card ${winner} was integrated first and changed the same files: what it was for, and its diff`, words),
        citations: [
          { path: cardFile, note: `card ${winner}'s card` },
          { path: diffFile, note: `card ${winner}'s diff in the spec branch, the conflicted files only` },
        ],
      });
    }
    return groups;
  }

  #specMessage(c: Ctx, specHead: string, cardHead: string): string {
    return [
      `fleetd: integrate card ${c.card} into spec ${c.spec}`, '',
      `Integrate (task ${c.task.id}) of ${c.cardRec.branch} at ${cardHead} into ${c.specRec.branch} at ${specHead}.`, '',
      `Fleet-Task: ${c.task.id}`, `Fleet-Root: ${c.card}`, `Fleet-Spec: ${c.spec}`, `Fleet-Db: ${this.#d.store.dbId()}`, '',
    ].join('\n');
  }

  #cardMessage(c: Ctx, head: string, taken: string | undefined): string {
    const what = taken === undefined
      ? `The tree of card ${c.card}'s worktree, fixed after its integrate went red.`
      : `The tree of card ${c.card}'s worktree with ${c.specRec.branch} at ${taken} merged in and its conflicts resolved.`;
    return [
      `fleetd: commit card ${c.card}'s tree before integrate ${c.task.id}`, '',
      `${what} On ${c.cardRec.branch} at ${head}.`, '',
      `Fleet-Task: ${c.task.id}`, `Fleet-Root: ${c.card}`, `Fleet-Db: ${this.#d.store.dbId()}`, '',
    ].join('\n');
  }
}
