// 6d: cleanup (STEP-2-PLAN §3 6d, §6 G46; 8c's `gc` runs these passes; DESIGN §4 Cleanup, §8 Storage
// (worktrees, workers/<task>/<attempt>/<session>/, the ESA job dirs, tasks/<task>/, refs/fleet/), §0 park;
// BUILD-STATUS G148 (stale quarantine dirs from a killed push), G93 (job dirs <esa>/jobs/<task>-<n>), G154
// (the recorded admin dir)). Unit level with real git: fleetd-shaped clones and 2b's GitWorktrees; a
// FakeClock store for the stale and retention passes, real time for G148 (git's and the fs's own clock).
//
// Seam (src/runners/cleanup.ts):
//   export interface CleanupDeps {
//     paths: Paths; store: Store; config: () => FleetConfig; clock: Clock;
//     issues: Pick<Ports, 'raiseIssue'>;
//     events: { handle(ev: EngineEvent): Promise<void> };   // the stale cancel
//     streamOpen(clone: string): boolean;     // G148: whether a git_stream is open on the clone (GitStreams has
//                                             //   no such query yet; 9b wires one)
//     staleGraceMs: number;                   // how long a marked pipeline stays before it is cancelled
//   }
//   export class Cleanup {
//     constructor(d: CleanupDeps);
//     cleanup(root: TaskId, key?: number): Promise<void>;  // G46's cleanup { root } effect, on close
//     retention(): Promise<TaskId[]>;                      // closed pipelines whose task dirs it removed
//     stale(): Promise<{ marked: TaskId[]; cancelled: TaskId[] }>;
//     pruneIncoming(): Promise<string[]>;                  // the quarantine dirs it removed (G148)
//     startup(): Promise<TaskId[]>;                        // closed pipelines with leftovers it cleaned
//     gc(): Promise<string[]>;                             // the clones it gc'd (7a review, G272)
//   }
//   CleanupDeps.gitBusy?(clone): boolean                    // a fleetd git act in flight on the clone (9b wires it)
//   CleanupDeps.evidence?: {                                // 10b: the limits, optional (each default the export below)
//     fileBytes?: number; pipelineBytes?: number; diffBytes?: number; timeoutMs?: number; deadlineMs?: number; maxEntries?: number;
//     compressor?: () => Transform;                         //   default zlib.createGzip: every capture streams through it
//   }
//   export const EVIDENCE_FILE_BYTES, EVIDENCE_PIPELINE_BYTES, EVIDENCE_DIFF_BYTES, EVIDENCE_TIMEOUT_MS: number;
//   src/git/worktrees.ts and src/runners/merge.ts (or whatever else holds it) keep each branch's base, see the
//   diff rule; run.ts's git() collects all of stdout, so the diff needs a bounded, streaming way to run git.
//
// Rules pinned here:
//   - cleanup(root), for a closed or cancelled pipeline only (an open one rejects and nothing is removed):
//     its worktree removed even when dirty (`worktree remove --force`) and unregistered (the admin dir gone,
//     `worktree list` without it); its branch deleted (fleet/<root>, or fleet/spec/<root> for a spec); every
//     ref under refs/fleet/<root>/ (2c's snapshots are refs/fleet/<root>/<task>/<attempt>/<seq>) deleted and none under another root (refs/fleet/<root>0/ stays); for every
//     task of the pipeline, <workers>/<task>/ and <esa>/jobs/<task>-<n> for each of its attempts removed,
//     never through a symlink (a link is removed, its target kept); another pipeline's worktree, branch and
//     dirs, the target branch and <tasks>/<task>/ (retention's) untouched. Idempotent: again, or after part of
//     it was done (the dir already gone), it resolves and leaves the same end state. [§4 Cleanup "On close
//     fleetd removes the pipeline's worktree (git worktree remove --force), deletes its branch, prunes
//     refs/fleet/<root>/*, and deletes its Anthropic agents' CLAUDE_CONFIG_DIRs and its ESA job state"; G46]
//   - retention(): <tasks>/<task>/ removed for every task of a pipeline closed more than retention_days ago
//     by deps.clock; younger and open pipelines kept; a closed pipeline whose parent pipeline is still open
//     is kept too (the spec's merge report reads its cards' artifacts; proposed, G-item). [§4 Cleanup "the
//     tasks' artifact dirs stay for policy.json's retention_days and are then deleted"; §8]
//   - stale(): an open pipeline whose newest task state change (task_events, over its own tasks and its open
//     descendants') is more than stale_days old by deps.clock, with nobody waited on, is marked
//     (pipelines.stale_marked_at = now) and gets an issue for its account naming it; it is not cancelled in
//     that pass. A later pass, staleGraceMs after the mark and still with no change, delivers
//     { kind: 'cancel', task: root } (the engine's cancel closes it, and the close queues cleanup). A state
//     change after the mark clears it, and nothing is cancelled. Marked twice is one issue. A pipeline whose
//     parent pipeline is open is never marked itself: its parent's pass counts its changes (impl review 1:
//     one mark, one issue). [§4 Cleanup "A
//     pipeline with no state change for stale_days is marked stale in the pane and, after an issue naming
//     it, cancelled by fleetd"]
//   - Never stale while waiting on a person: a check by user in needs-approval, a task parked in needs-input
//     on an open question at the user rung, a task parked in needs-approval on a pending ask; an answered
//     question or a resolved ask waits on nobody, so those still go stale. [§4 Cleanup "A
//     pipeline waiting on a person (a check by user, or a task parked on a person's answer) is never stale"]
//   - pruneIncoming(): in each configured project's clone with no stream open, objects/tmp_objdir-incoming-*
//     dirs older than an hour are removed; younger ones, and every one in a clone with a stream open, stay.
//     [G148]
//   - gc() (7a review, G272: `gc.auto=0` means git never packs on its own): in each configured clone with no
//     stream open and gitBusy false, `git gc --prune=<GC_PRUNE_DAYS>.days.ago` (GC_PRUNE_DAYS >= 30): an
//     unreferenced object older than that is pruned, a younger one (a tree pinned at a call) kept, the
//     referenced objects packed; a clone with a stream open or busy is untouched.
//   - startup(): cleanup() for every closed or cancelled pipeline with leftovers (its worktree dir, its
//     branch or refs under refs/fleet/<root>/), returning those roots; clean and open pipelines untouched.
//     [STEP-2-PLAN 6d "idempotent and re-run at startup for closed pipelines with leftovers"]
//     Its options: roots limits it to wire.ts's snapshot taken before listen; stopped() ends it between pipelines;
//     busy(root) skips a root the close port is cleaning.
//
//   - Evidence (10b; §4 Cleanup "Evidence"; §12b reads it): cleanup(root) writes it BEFORE it removes anything,
//     for closed and cancelled pipelines alike; an open one is refused with none written. Under
//     <tasks>/<task>/evidence/, for each task of the pipeline:
//       esa/<n>/<session-subdir>/<name>.jsonl.gz       <esa>/jobs/<task>-<n>/sessions/<session-subdir>/*.jsonl
//                                                       (n: the task's attempts in the store; direct children only)
//       claude/<attempt>/<session>/<rel>.jsonl.gz       <workers>/<task>/<attempt>/<session>/projects/<rel>.jsonl
//                                                       (<rel> any depth, relative to projects/)
//       diff.patch.gz                                   the root task only
//       manifest.json                                   each task with anything to report; the root always
//     Nothing else: job.json, logs, a `.credentials.json`, settings, `pi-agent/auth.json`, a .jsonl outside
//     those two places, a non-.jsonl inside them. ESA's session files were confirmed on a real job dir
//     (sessions/<k>/*.jsonl), which settles §4's "to be confirmed". The workers layout is §8's and §11a's;
//     the Anthropic half does not write it yet.
//   - manifest.json is { items: Item[] }, Item { source; path?; bytes; truncated?; skipped?; reason?; base?;
//     head? }: source is the absolute source path, or 'diff'; path is relative to evidence/; bytes the source's
//     size when it is a file; truncated or skipped carries a reason. A capture failure is a skipped item, and
//     is logged.
//   - Untrusted sources (a job dir is bound writable into ESA's sandbox): regular files only, opened no-follow
//     and non-blocking. A symlink at a file or dir position (job dir, sessions, a session subdir, projects, a
//     level under it, the attempt or session dir, <workers>/<task>) is a skipped item naming that path, and its
//     target's content appears nowhere. A file with nlink > 1 is skipped. A FIFO is skipped and never hangs.
//   - After the open the fd's /proc path must be exactly the one scanned, under the real job or workers root: a dir
//     level swapped for a link after the scan is a skipped item. A name that is not UTF-8 is a skipped item.
//   - The walk visits at most evidence.maxEntries names (any name, dirs too) and stops; past evidence.deadlineMs the
//     walk, captures and diff stop; each is recorded.
//   - Limits: over evidence.fileBytes a file is truncated (a valid gzip of a prefix) or skipped; over
//     evidence.pipelineBytes the rest is truncated or skipped; both recorded. A sparse 10 TiB file costs next
//     to nothing. Compression is node:zlib streaming: the event loop keeps turning.
//   - The diff's base: nothing recorded it before 10b, and the obvious merge-base gives the WRONG answer once a
//     branch has landed: a card's head is in the spec branch after integrate, and a merged spec's head is in the
//     target (build fast-forwards it), so merge-base is the head itself and the diff is empty. The answer pinned:
//     what the pipeline changed, not empty after it landed, and without what it took in. A spec: from the
//     target commit it started at, or the last it took in (Merge's take-in), or the target just before landing where
//     that is an ancestor of the spec (merge.ts, before the update-ref and before `gh pr merge`: the target can
//     enter by the project judge or a crash before the record), to its head. The record comes from 2b's ensure and
//     those acts and survives #create's crash adoption. A card: from its fork point on the spec branch, or the spec
//     head it last took in (integrate's conflict path, which refreshes the record, pinned in
//     integrate-conflict.test.ts), to its head, also after integrate and after the spec's branch is gone. A branch with no record (one from before this) still yields a diff, against its merge-base with
//     the target. No clone or no branch: a skipped item with a reason. Run through fleetd's git with
//     --no-ext-diff --no-textconv, bounded: over evidence.diffBytes it is truncated and git is killed, past
//     evidence.timeoutMs it is killed and recorded; a failed diff leaves no diff.patch.gz; cleanup goes on.
//   - Failure and idempotence: cleanup finishes whatever the capture did, even when evidence/ cannot be written.
//     A write that dies midway (evidence.compressor's fault) leaves nothing at the final name.
//     Files are written under a temp name and renamed, none left behind. Evidence already there is never
//     overwritten or removed, by a rerun or startup(), and a source that is gone does not downgrade its
//     item: a rerun only fills in what is missing, including an item skipped earlier whose source now reads.
//   - Modes: nothing under evidence/ wider than ARTIFACT_DIR_MODE (dirs) and ARTIFACT_FILE_MODE (files), whatever
//     the umask or the source's mode. No `artifacts` row, nothing added to artifacts/ or reports/: readers
//     look at those by name, and a worker's sandbox binds <task>/artifacts, never <task>.
//   - retention(): evidence goes with the rest of <tasks>/<task>/, at retention_days (its hard limit), not at
//     evidence_grace_days, which nothing reads until the harness review.
//
// For impl review, not pinnable without spying on internals: sources opened with O_NOFOLLOW | O_NONBLOCK (an lstat
// then a plain open passes every test here, since the swap between them cannot be timed).
//
// Left open: the record columns (tasks.worktree/branch/git_dir) after cleanup; the snapshots and artifacts
// index rows; a locked worktree (`--force` once does not remove one); ESA's own job record beside the job
// dir; package caches unused for retention_days (§8; no item names their pass); the issue's kind and text
// beyond the root; staleGraceMs's default; a question parked at the judge rung (stale or not); whether
// retention also removes reports and exchange dirs earlier, at close; the G148 method (git prune
// --expire=1.hour.ago or removing the dirs); uncommitted work in a cancelled card's worktree (the diff is the branch's); whether the
// pipeline cap counts raw or compressed bytes, and a rerun's earlier bytes; a dir level swapped between its lstat
// and the open (node has no openat, and close waits for the jobs only up to LIVE_WAIT_MS); a temp file left by
// a killed run; a clone that refuses (#clone throws, as before, and nothing is captured or removed).
//
// Until src/runners/cleanup.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import path from 'node:path';
import zlib from 'node:zlib';
import { Merge } from '../../src/runners/merge.ts';
import { WakeQueue } from '../../src/wakes/queue.ts';
import { ARTIFACT_DIR_MODE, ARTIFACT_FILE_MODE } from '../../src/ports/artifacts.ts';
import * as cleanupModule from '../../src/runners/cleanup.ts';
import { Cleanup, GC_PRUNE_DAYS, type CleanupDeps } from '../../src/runners/cleanup.ts';
import { realClock, type Clock } from '../../src/util/clock.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskId } from '../../src/domain.ts';
import { seedPipeline, seedTask } from '../helpers/store.ts';
import { sh } from '../helpers/git-repo.ts';
import { BUILD_KEY, DAY_MS, PR_KEY, SKIP, fixture, forgeFor, moveTarget, onNextDiff, refOf, seedSpec, shims, specHead, splitGit, workCommit, type Fx } from './fixture-6d.ts';
import { DiskArtifacts } from '../../src/ports/artifacts.ts';

const s = shims();
const GRACE = 2 * DAY_MS;
const STALE = 14 * DAY_MS;      // the basic policy's stale_days
const RETAIN = 30 * DAY_MS;     // and retention_days

interface Limits { fileBytes?: number; pipelineBytes?: number; diffBytes?: number; timeoutMs?: number; deadlineMs?: number; maxEntries?: number; compressor?: () => Transform }
interface Rig { c: Cleanup; events: EngineEvent[]; open: Set<string>; busy: Set<string> }
function rig(fx: Fx, o: { clock?: Clock; evidence?: Limits } = {}): Rig {
  const events: EngineEvent[] = [];
  const open = new Set<string>();
  const busy = new Set<string>();
  const deps: CleanupDeps = {
    paths: fx.p, store: fx.store, config: () => fx.cfg, clock: o.clock ?? fx.clock, issues: fx.issues,
    events: { handle: async (ev: EngineEvent): Promise<void> => { events.push(ev); } },
    streamOpen: (clone: string): boolean => open.has(fs.realpathSync(clone)), staleGraceMs: GRACE,
    gitBusy: (clone: string): boolean => busy.has(fs.realpathSync(clone)),
  };
  return { c: new Cleanup({ ...deps, ...(o.evidence !== undefined ? { evidence: o.evidence } : {}) } as CleanupDeps), events, open, busy };
}

interface Tree { spec: TaskId; specNode: TaskId; card: TaskId; cardNode: TaskId; cardWt: string; specWt: string; dirs: string[]; keep: string[] }
/** A spec with one card, both worktrees ensured; snapshot refs, worker config dirs and job dirs for both. */
async function tree(fx: Fx): Promise<Tree> {
  const clone = fx.clone[BUILD_KEY]!;
  const spec = seedPipeline(fx.store, { template: 'spec', project: BUILD_KEY });
  const specNode = seedTask(fx.store, spec, { node: 'spawn-cards', fn: 'spawn', state: 'running' });
  const card = seedPipeline(fx.store, { template: 'software', project: BUILD_KEY, parent_task: specNode });
  const cardNode = seedTask(fx.store, card, { node: 'implement', fn: 'produce', state: 'done' });
  const specRec = await fx.wt.ensureSpec(spec);
  const cardRec = await fx.wt.ensureCard(card);
  const head = refOf(fx, BUILD_KEY, 'refs/heads/main')!;
  for (const ref of [`refs/fleet/${card}/${cardNode}/1/1`, `refs/fleet/${card}/1`, `refs/fleet/${card}0/${cardNode}/1/1`, `refs/fleet/${spec}/${specNode}/1/1`]) {
    sh(clone, ['update-ref', ref, head]);   // 2c's snapshot refs are refs/fleet/<root>/<task>/<attempt>/<seq>
  }
  const dirs: string[] = [];
  const keep: string[] = [];
  for (const [task, mine] of [[card, true], [cardNode, true], [specNode, false]] as const) {
    fx.store.attempts.start({ task, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });
    const n = fx.store.attempts.byTask(task)[0]!.n;
    const w = path.join(fx.p.workers, String(task));
    const j = path.join(fx.p.esaState, 'jobs', `${task}-${n}`);
    for (const d of [path.join(w, String(n), '1'), j]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(w, String(n), '1', 'transcript.jsonl'), '{}\n');
    fs.writeFileSync(path.join(j, 'job.json'), '{}\n');
    (mine ? dirs : keep).push(w, j);
    fs.mkdirSync(path.join(fx.p.tasks, String(task), 'artifacts'), { recursive: true });
    keep.push(path.join(fx.p.tasks, String(task)));
  }
  for (const d of [path.join(fx.p.workers, `${card}0`), path.join(fx.p.esaState, 'jobs', `${card}0-1`), path.join(fx.p.esaState, 'jobs', `${cardNode}0-1`)]) {
    fs.mkdirSync(d, { recursive: true });   // decoys: other tasks' dirs whose names start with this pipeline's ids
    keep.push(d);
  }
  fs.writeFileSync(path.join(cardRec.worktree, 'src', 'a.txt'), 'dirty\n');
  fs.writeFileSync(path.join(cardRec.worktree, 'untracked.txt'), 'new\n');
  return { spec, specNode, card, cardNode, cardWt: cardRec.worktree, specWt: specRec.worktree, dirs, keep };
}
const listed = (fx: Fx): string => sh(fx.clone[BUILD_KEY]!, ['worktree', 'list', '--porcelain']);
const exists = (p: string): boolean => { try { fs.lstatSync(p); return true; } catch { return false; } };

describe('cleanup(root): on close (G46)', { skip: SKIP, timeout: 120_000 }, () => {
  it("removes the card's worktree (dirty), branch, refs/fleet/<root>/*, worker and job dirs; nothing of anyone else's", async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const adminDir = fx.store.tasks.get(t.card)!.git_dir!;
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card, 11);
    assert.equal(exists(t.cardWt), false, 'the worktree dir is gone');
    assert.equal(exists(adminDir), false, 'its admin dir is gone');
    assert.ok(!listed(fx).includes(t.cardWt), 'unregistered');
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${t.card}`), null, 'the card branch is deleted');
    assert.equal(refOf(fx, BUILD_KEY, `refs/fleet/${t.card}/${t.cardNode}/1/1`), null, 'a snapshot ref at full depth');
    assert.equal(refOf(fx, BUILD_KEY, `refs/fleet/${t.card}/1`), null);
    assert.notEqual(refOf(fx, BUILD_KEY, `refs/fleet/${t.card}0/${t.cardNode}/1/1`), null, "another root's refs stay");
    assert.notEqual(refOf(fx, BUILD_KEY, `refs/fleet/${t.spec}/${t.specNode}/1/1`), null);
    for (const d of t.dirs) assert.equal(exists(d), false, `${d} removed`);
    for (const d of t.keep) assert.equal(exists(d), true, `${d} kept`);
    assert.equal(exists(t.specWt), true, "the spec's worktree stays");
    assert.notEqual(refOf(fx, BUILD_KEY, `refs/heads/fleet/spec/${t.spec}`), null, "and its branch");
    assert.notEqual(refOf(fx, BUILD_KEY, 'refs/heads/main'), null, 'and the target');
  });

  it('a cancelled spec: its worktree and fleet/spec/<root> go', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    fx.store.pipelines.close(t.card, 'cancelled');
    fx.store.pipelines.close(t.spec, 'cancelled');
    const r = rig(fx);
    await r.c.cleanup(t.card);
    await r.c.cleanup(t.spec);
    assert.equal(exists(t.specWt), false);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/spec/${t.spec}`), null);
    assert.equal(refOf(fx, BUILD_KEY, `refs/fleet/${t.spec}/${t.specNode}/1/1`), null);
    assert.notEqual(refOf(fx, BUILD_KEY, 'refs/heads/main'), null, 'the target is never deleted');
  });

  it('is idempotent: again, or with the worktree dir already gone, it resolves to the same end state', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    fx.store.pipelines.close(t.card, 'closed');
    fs.rmSync(t.cardWt, { recursive: true, force: true });
    const r = rig(fx);
    await r.c.cleanup(t.card);
    await r.c.cleanup(t.card);
    assert.ok(!listed(fx).includes(t.cardWt), 'the stale registration is pruned');
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${t.card}`), null);
    for (const d of t.dirs) assert.equal(exists(d), false);
  });

  it('refuses an open pipeline and removes nothing', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    await assert.rejects(rig(fx).c.cleanup(t.card));
    assert.equal(exists(t.cardWt), true);
    assert.notEqual(refOf(fx, BUILD_KEY, `refs/heads/fleet/${t.card}`), null);
    for (const d of t.dirs) assert.equal(exists(d), true);
  });

  it('never follows a symlink: a planted link in a job dir, or a job dir that is a link, keeps its target', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const victim = path.join(fx.root, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'precious'), 'x');
    const jobs = path.join(fx.p.esaState, 'jobs');
    fs.symlinkSync(victim, path.join(jobs, `${t.cardNode}-1`, 'escape'));
    const w = path.join(fx.p.workers, String(t.card));
    fs.rmSync(w, { recursive: true });
    fs.symlinkSync(victim, w);
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    assert.equal(exists(w), false, 'the link is removed');
    assert.equal(fs.readFileSync(path.join(victim, 'precious'), 'utf8'), 'x', 'its target is kept');
  });
});

describe('retention(): task dirs after retention_days', { skip: SKIP, timeout: 60_000 }, () => {
  it('removes the task dirs of pipelines closed longer ago than retention_days; younger, open and open-parented stay', async () => {
    const fx = fixture(s);
    const dirOf = (t: TaskId): string => path.join(fx.p.tasks, String(t));
    const mk = (t: TaskId): void => { fs.mkdirSync(path.join(dirOf(t), 'artifacts'), { recursive: true }); fs.writeFileSync(path.join(dirOf(t), 'artifacts', 'x.json'), '{}'); };
    const old = seedPipeline(fx.store, { project: BUILD_KEY });
    const oldNode = seedTask(fx.store, old, { node: 'a', state: 'done' });
    const openSpec = seedPipeline(fx.store, { template: 'spec', project: BUILD_KEY });
    const spawn = seedTask(fx.store, openSpec, { node: 'spawn-cards', fn: 'spawn', state: 'running' });
    const child = seedPipeline(fx.store, { project: BUILD_KEY, parent_task: spawn });
    const childNode = seedTask(fx.store, child, { node: 'a', state: 'done' });
    for (const t of [old, oldNode, openSpec, spawn, child, childNode]) mk(t);
    fx.store.pipelines.close(old, 'closed');
    fx.store.pipelines.close(child, 'closed');
    fx.clock.advance(RETAIN - DAY_MS);
    const young = seedPipeline(fx.store, { project: BUILD_KEY });
    mk(young);
    fx.store.pipelines.close(young, 'cancelled');
    fx.clock.advance(2 * DAY_MS);
    const r = rig(fx);
    assert.deepEqual(await r.c.retention(), [old]);
    assert.equal(exists(dirOf(old)), false);
    assert.equal(exists(dirOf(oldNode)), false);
    for (const t of [openSpec, spawn, child, childNode, young]) assert.equal(exists(dirOf(t)), true, `task ${t} kept`);
    assert.deepEqual(await r.c.retention(), [], 'nothing left to do');
  });
});

describe('stale(): marked, an issue, then cancelled; never while a person is waited on', { skip: SKIP, timeout: 60_000 }, () => {
  it('marks a pipeline with no state change for stale_days, raises one issue, then cancels after the grace', async () => {
    const fx = fixture(s);
    const p = seedPipeline(fx.store, { project: BUILD_KEY, account: 'second' });
    seedTask(fx.store, p, { node: 'a', state: 'ready' });
    fx.clock.advance(STALE - DAY_MS);
    const r = rig(fx);
    assert.deepEqual(await r.c.stale(), { marked: [], cancelled: [] }, 'not yet stale');
    fx.clock.advance(2 * DAY_MS);
    assert.deepEqual(await r.c.stale(), { marked: [p], cancelled: [] });
    assert.equal(fx.store.pipelines.get(p)!.stale_marked_at, fx.clock.now());
    assert.equal(fx.raised.length, 1);
    assert.equal(fx.raised[0]!.account, 'second', "the pipeline's account");
    assert.equal(fx.raised[0]!.root, p);
    assert.deepEqual(r.events, [], 'not cancelled in the marking pass');
    fx.clock.advance(GRACE / 2);
    assert.deepEqual(await r.c.stale(), { marked: [], cancelled: [] });
    assert.equal(fx.raised.length, 1, 'one issue');
    fx.clock.advance(GRACE);
    assert.deepEqual(await r.c.stale(), { marked: [], cancelled: [p] });
    assert.deepEqual(r.events, [{ kind: 'cancel', task: p }]);
  });

  it('a state change after the mark clears it: no cancel', async () => {
    const fx = fixture(s);
    const p = seedPipeline(fx.store, { project: BUILD_KEY });
    const a = seedTask(fx.store, p, { node: 'a', state: 'ready' });
    fx.clock.advance(STALE + DAY_MS);
    const r = rig(fx);
    assert.deepEqual((await r.c.stale()).marked, [p]);
    fx.store.tasks.setState(a, 'assigned', 'test: moving again');
    fx.clock.advance(GRACE + DAY_MS);
    assert.deepEqual(await r.c.stale(), { marked: [], cancelled: [] });
    assert.equal(fx.store.pipelines.get(p)!.stale_marked_at, null, 'unmarked');
    assert.deepEqual(r.events, []);
  });

  it('a pipeline whose open child pipeline is still moving is not stale', async () => {
    const fx = fixture(s);
    const spec = seedPipeline(fx.store, { template: 'spec', project: BUILD_KEY });
    const spawn = seedTask(fx.store, spec, { node: 'join-cards', fn: 'join', state: 'running' });
    const card = seedPipeline(fx.store, { project: BUILD_KEY, parent_task: spawn });
    const a = seedTask(fx.store, card, { node: 'a', state: 'ready' });
    fx.clock.advance(STALE + DAY_MS);
    fx.store.tasks.setState(a, 'assigned', 'test: the card moves');
    assert.deepEqual(await rig(fx).c.stale(), { marked: [], cancelled: [] });
  });

  it('a stale card under an open spec: only the spec is marked, one issue (impl review 1)', async () => {
    const fx = fixture(s);
    const spec = seedPipeline(fx.store, { template: 'spec', project: BUILD_KEY });
    const spawn = seedTask(fx.store, spec, { node: 'join-cards', fn: 'join', state: 'running' });
    const card = seedPipeline(fx.store, { project: BUILD_KEY, parent_task: spawn });
    seedTask(fx.store, card, { node: 'a', state: 'ready' });
    fx.clock.advance(STALE + DAY_MS);
    assert.deepEqual(await rig(fx).c.stale(), { marked: [spec], cancelled: [] });
    assert.deepEqual(fx.raised.map((i) => i.root), [spec]);
    assert.equal(fx.store.pipelines.get(card)!.stale_marked_at, null);
  });

  it('never marks one waiting on a person (a user check, an open question at the user rung, a pending ask); answered ones go stale', async () => {
    const fx = fixture(s);
    const userCheck = seedPipeline(fx.store, { project: BUILD_KEY });
    const u = seedTask(fx.store, userCheck, { node: 'approve', fn: 'check', state: 'needs-approval' });
    fx.store.tasks.update(u, { performer: { kind: 'user' } });
    const asked = seedPipeline(fx.store, { project: BUILD_KEY });
    const q = seedTask(fx.store, asked, { node: 'a', state: 'needs-input' });
    fx.store.questions.create({ task: q, question: 'which?', citations: [], rung: 'user' });
    const permission = seedPipeline(fx.store, { project: BUILD_KEY });
    const k = seedTask(fx.store, permission, { node: 'a', state: 'needs-approval' });
    fx.store.asks.create({ task: k, tool: 'Bash', input: { command: 'curl' }, input_key: 'k', scope_key: 's', reason: 'grey', routed_to: 'owner' });
    const answered = seedPipeline(fx.store, { project: BUILD_KEY });
    const qa = seedTask(fx.store, answered, { node: 'a', state: 'needs-input' });
    fx.store.questions.answer(fx.store.questions.create({ task: qa, question: 'which?', citations: [], rung: 'user' }), { answer: 'this', by: 'owner' });
    const resolved = seedPipeline(fx.store, { project: BUILD_KEY });
    const ka = seedTask(fx.store, resolved, { node: 'a', state: 'needs-approval' });
    fx.store.asks.answer(fx.store.asks.create({ task: ka, tool: 'Bash', input: { command: 'curl' }, input_key: 'k2', scope_key: 's2', reason: 'grey', routed_to: 'owner' }), { state: 'approved', scope: 'once', by: 'owner' });
    fx.clock.advance(STALE * 3);
    const r = rig(fx);
    assert.deepEqual(await r.c.stale(), { marked: [answered, resolved], cancelled: [] }, 'an answered question and a resolved ask wait on nobody');
    assert.deepEqual(fx.raised.map((i) => i.root), [answered, resolved]);
    for (const p of [userCheck, asked, permission]) assert.equal(fx.store.pipelines.get(p)!.stale_marked_at, null);
  });
});

describe('pruneIncoming() (G148) and startup()', { skip: SKIP, timeout: 120_000 }, () => {
  it('removes quarantine dirs older than an hour in clones with no stream open', async () => {
    const fx = fixture(s);
    const mk = (key: string, name: string, ageMs: number): string => {
      const d = path.join(fx.clone[key]!, 'objects', name);
      fs.mkdirSync(path.join(d, 'pack'), { recursive: true });
      fs.writeFileSync(path.join(d, 'pack', 'tmp_pack_x'), 'x'.repeat(1024));
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(path.join(d, 'pack', 'tmp_pack_x'), t, t);
      fs.utimesSync(path.join(d, 'pack'), t, t);
      fs.utimesSync(d, t, t);
      return d;
    };
    const HOUR = 60 * 60_000;
    const stale = mk(BUILD_KEY, 'tmp_objdir-incoming-aaaa', 2 * HOUR);
    const fresh = mk(BUILD_KEY, 'tmp_objdir-incoming-bbbb', 10 * 60_000);
    const busy = mk(PR_KEY, 'tmp_objdir-incoming-cccc', 3 * HOUR);
    const r = rig(fx, { clock: realClock });
    r.open.add(fs.realpathSync(fx.clone[PR_KEY]!));
    const removed = await r.c.pruneIncoming();
    assert.equal(exists(stale), false, 'the old one is gone');
    assert.equal(exists(fresh), true, 'a young one may be a push in flight');
    assert.equal(exists(busy), true, 'a clone with a stream open is left alone');
    assert.deepEqual(removed.map((d: string) => path.basename(d)), ['tmp_objdir-incoming-aaaa']);
  });

  it('startup(): a stopped pass ends between pipelines, and a root being closed is left to its close', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    fx.store.pipelines.close(t.card, 'closed');
    const r = rig(fx);
    assert.deepEqual(await r.c.startup({ stopped: () => true }), []);
    assert.deepEqual(await r.c.startup({ busy: (root) => root === t.card }), []);
    assert.deepEqual(await r.c.startup({ roots: [] }), [], 'closed after the snapshot: not its to touch');
    assert.equal(exists(t.cardWt), true);
  });

  it('startup() cleans every closed pipeline with leftovers and leaves clean and open ones alone', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const other = seedPipeline(fx.store, { project: BUILD_KEY });
    fx.store.pipelines.close(other, 'closed');
    fx.store.pipelines.close(t.card, 'closed');
    const r = rig(fx);
    assert.deepEqual(await r.c.startup(), [t.card], 'the card had leftovers; the other none; the spec is open');
    assert.equal(exists(t.cardWt), false);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${t.card}`), null);
    assert.equal(exists(t.specWt), true, 'the open spec is untouched');
    assert.deepEqual(await r.c.startup(), [], 'nothing left');
  });
});

describe('gc() (7a review, G272)', { skip: SKIP, timeout: 120_000 }, () => {
  it('packs idle clones, pruning unreferenced objects older than GC_PRUNE_DAYS and keeping younger ones; a clone with a stream open or busy is untouched', async () => {
    assert.ok(GC_PRUNE_DAYS >= 30, `GC_PRUNE_DAYS ${GC_PRUNE_DAYS}`);
    const fx = fixture(s);
    /** An unreferenced loose blob in the clone, its file's mtime `ageDays` ago. */
    const loose = (key: string, body: string, ageDays: number): { oid: string; file: string } => {
      const clone = fx.clone[key]!;
      const src = path.join(fx.p.stateDir, `gc-body-${body.length}-${Math.random().toString(36).slice(2)}`);
      fs.mkdirSync(fx.p.stateDir, { recursive: true });
      fs.writeFileSync(src, body);
      const oid = sh(clone, ['hash-object', '-w', src]);
      const file = path.join(clone, 'objects', oid.slice(0, 2), oid.slice(2));
      const t = new Date(Date.now() - ageDays * DAY_MS);
      fs.utimesSync(file, t, t);
      return { oid, file };
    };
    const has = (key: string, oid: string): boolean => {
      try { sh(fx.clone[key]!, ['cat-file', '-e', oid]); return true; } catch { return false; }
    };
    const old = loose(BUILD_KEY, 'old unreferenced\n', GC_PRUNE_DAYS + 10);
    const pin = loose(BUILD_KEY, 'a tree pinned last week\n', 7);
    const head = refOf(fx, BUILD_KEY, 'refs/heads/main')!;
    const streamed = loose(PR_KEY, 'old, but a stream is open\n', GC_PRUNE_DAYS + 10);
    const r = rig(fx, { clock: realClock });
    r.open.add(fs.realpathSync(fx.clone[PR_KEY]!));
    const done = await r.c.gc();
    const real = (key: string): string => fs.realpathSync(fx.clone[key]!);
    assert.ok(done.map((c) => fs.realpathSync(c)).includes(real(BUILD_KEY)), 'the idle clone is gc\'d');
    assert.ok(!done.map((c) => fs.realpathSync(c)).includes(real(PR_KEY)), 'the one with a stream open is not');
    assert.equal(has(BUILD_KEY, old.oid), false, 'older than the expiry: pruned');
    assert.equal(has(BUILD_KEY, pin.oid), true, 'younger: kept');
    assert.equal(has(BUILD_KEY, head), true, 'referenced: kept');
    assert.equal(exists(path.join(fx.clone[BUILD_KEY]!, 'objects', head.slice(0, 2), head.slice(2))), false, 'referenced objects are packed');
    assert.equal(exists(streamed.file), true, 'a clone with a stream open is untouched');

    r.open.clear();
    r.busy.add(fs.realpathSync(fx.clone[PR_KEY]!));
    r.busy.add(fs.realpathSync(fx.clone[BUILD_KEY]!));
    const again = (await r.c.gc()).map((c) => fs.realpathSync(c));
    assert.ok(!again.includes(real(BUILD_KEY)) && !again.includes(real(PR_KEY)), 'a busy clone is skipped');
    assert.equal(exists(streamed.file), true);
  });
});

// ---- 10b: evidence ----

interface Item { source: string; path?: string; bytes: number; truncated?: boolean; skipped?: boolean; reason?: string; base?: string; head?: string }
const SECRET = 'CANARY-must-never-appear';
const KIB = 1024;
const evDir = (fx: Fx, t: TaskId): string => path.join(fx.p.tasks, String(t), 'evidence');
const items = (fx: Fx, t: TaskId): Item[] => (JSON.parse(fs.readFileSync(path.join(evDir(fx, t), 'manifest.json'), 'utf8')) as { items: Item[] }).items;
const gun = (f: string): Buffer => zlib.gunzipSync(fs.readFileSync(f));
const jobDir = (fx: Fx, t: TaskId, n = 1): string => path.join(fx.p.esaState, 'jobs', `${t}-${n}`);
const cfgDir = (fx: Fx, t: TaskId, a = 1, s = 1): string => path.join(fx.p.workers, String(t), String(a), String(s));
const put = (file: string, body: string | Buffer): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const session = (fx: Fx, t: TaskId, name: string, body: string | Buffer, o: { n?: number; k?: string } = {}): string =>
  put(path.join(jobDir(fx, t, o.n), 'sessions', o.k ?? '1', name), body);
const transcript = (fx: Fx, t: TaskId, rel: string, body: string | Buffer): string => put(path.join(cfgDir(fx, t), 'projects', rel), body);
/** A task of `root`'s pipeline with one attempt (no dirs). */
function attempted(fx: Fx, root: TaskId, id: string): TaskId {
  const task = seedTask(fx.store, root, { node: id, fn: 'produce', state: 'done' });
  fx.store.attempts.start({ task, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });
  return task;
}
/** Every path under `dir` relative to it, by lstat, sorted. */
function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out.sort();
}
/** Every byte under the evidence dirs of these tasks, decompressed. */
function evidenceText(fx: Fx, tasks: TaskId[]): string {
  let out = '';
  for (const t of tasks) {
    const d = evDir(fx, t);
    if (!exists(d)) continue;
    for (const f of walk(d)) out += f.endsWith('.gz') ? gun(path.join(d, f)).toString('latin1') : fs.readFileSync(path.join(d, f), 'latin1');
  }
  return out;
}
const snapshot = (dir: string): Map<string, string> => new Map(walk(dir).map((f) => {
  const st = fs.statSync(path.join(dir, f));
  // The manifest may be rewritten as long as it says the same; a captured file is not touched at all.
  return [f, `${f === 'manifest.json' ? '' : st.mtimeMs}:${fs.readFileSync(path.join(dir, f)).toString('base64')}`];
}));
/** The evidence's diff of a root, as text. */
const diffOf = (fx: Fx, root: TaskId): string => gun(path.join(evDir(fx, root), 'diff.patch.gz')).toString('utf8');
const diffItem = (fx: Fx, root: TaskId): Item => {
  const it = items(fx, root).find((i) => i.source === 'diff');
  assert.ok(it, 'the manifest has a diff item');
  return it;
};
/** The card's own work: neither what the spec held at its fork nor what the spec gained after. */
function ownWorkOnly(d: string): void {
  assert.match(d, /\+the card work/);
  assert.doesNotMatch(d, /before the card forked/, 'a base of merge-base with the target would show this');
  assert.doesNotMatch(d, /another card/);
}
/** A card with one commit of its own, forked after spec work, the spec branch moved on by another card's commit after it started. */
async function cardOnMovedSpec(fx: Fx): Promise<{ spec: TaskId; card: TaskId; specRec: Awaited<ReturnType<Fx['wt']['ensureSpec']>>; cardRec: Awaited<ReturnType<Fx['wt']['ensureCard']>>; cardHead: string; otherHead: string }> {
  const spec = seedPipeline(fx.store, { template: 'spec', project: BUILD_KEY });
  const specNode = seedTask(fx.store, spec, { node: 'spawn-cards', fn: 'spawn', state: 'running' });
  const card = seedPipeline(fx.store, { template: 'software', project: BUILD_KEY, parent_task: specNode });
  const specRec = await fx.wt.ensureSpec(spec);
  workCommit(specRec, { 'before.txt': 'spec work before the card forked\n' });   // so the card's start is not the target
  const cardRec = await fx.wt.ensureCard(card);
  const cardHead = workCommit(cardRec, { 'card.txt': 'the card work\n' });
  const otherHead = workCommit(specRec, { 'other.txt': 'another card, integrated first\n' });
  return { spec, card, specRec, cardRec, cardHead, otherHead };
}
const gitOf = (rec: { gitDir: string; worktree: string }): Record<string, string> => ({ GIT_DIR: rec.gitDir, GIT_WORK_TREE: rec.worktree });
/** As integrate leaves it: a --no-ff merge of the card's head into the spec branch. */
const integrateCard = (specRec: { gitDir: string; worktree: string }, head: string): void => {
  sh(specRec.worktree, ['merge', '-q', '--no-ff', '--no-edit', head], gitOf(specRec));
};
function merger(fx: Fx): Merge {
  return new Merge({
    paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt,
    runner: { exclusive: <T>(_root: TaskId, fn: () => Promise<T>): Promise<T> => fn() },
    wakes: new WakeQueue(fx.store), artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }), issues: fx.issues, events: { handle: async (): Promise<void> => {} }, clock: fx.clock, intervalMs: 60_000,
  });
}

describe('cleanup(root): what evidence holds (10b)', { skip: SKIP, timeout: 120_000 }, () => {
  it('writes the layout for each task of the pipeline: sessions, transcripts, the root\'s diff, a manifest; nothing else', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const empty = seedTask(fx.store, t.card, { node: 'nothing-ran', state: 'done' });
    const sess = session(fx, t.cardNode, 'a.jsonl', '{"esa":"one"}\n');
    session(fx, t.cardNode, 'b.jsonl', '{"esa":"two"}\n', { k: '2' });
    const tr = transcript(fx, t.cardNode, '-work-x/abc.jsonl', '{"claude":"one"}\n');
    transcript(fx, t.cardNode, '-work-x/abc/subagents/deep.jsonl', '{"claude":"deep"}\n');
    // None of these is a transcript or a session file.
    session(fx, t.cardNode, 'notes.txt', SECRET);
    put(path.join(jobDir(fx, t.cardNode), 'sessions', '1', 'nested', 'n.jsonl'), SECRET);
    put(path.join(jobDir(fx, t.cardNode), 'pi-agent', 'auth.json'), SECRET);
    put(path.join(jobDir(fx, t.cardNode), 'result.jsonl'), SECRET);
    put(path.join(cfgDir(fx, t.cardNode), '.credentials.json'), SECRET);
    put(path.join(cfgDir(fx, t.cardNode), 'settings.json'), SECRET);
    put(path.join(cfgDir(fx, t.cardNode), 'history.jsonl'), SECRET);
    transcript(fx, t.cardNode, 'notes.json', SECRET);
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    assert.deepEqual(walk(evDir(fx, t.cardNode)), [
      'claude/1/1/-work-x/abc.jsonl.gz', 'claude/1/1/-work-x/abc/subagents/deep.jsonl.gz',
      'esa/1/1/a.jsonl.gz', 'esa/1/2/b.jsonl.gz', 'manifest.json',
    ], 'no diff on a non-root task');
    const d = evDir(fx, t.cardNode);
    assert.equal(gun(path.join(d, 'esa/1/1/a.jsonl.gz')).toString(), '{"esa":"one"}\n');
    assert.equal(gun(path.join(d, 'claude/1/1/-work-x/abc/subagents/deep.jsonl.gz')).toString(), '{"claude":"deep"}\n');
    const its = items(fx, t.cardNode);
    assert.deepEqual(its.find((i) => i.source === sess), { source: sess, path: 'esa/1/1/a.jsonl.gz', bytes: 14 });
    assert.deepEqual(its.find((i) => i.source === tr), { source: tr, path: 'claude/1/1/-work-x/abc.jsonl.gz', bytes: 17 });
    assert.ok(exists(path.join(evDir(fx, t.card), 'diff.patch.gz')), 'the root task has the diff');
    assert.ok(!evidenceText(fx, [t.card, t.cardNode]).includes(SECRET), 'nothing from the rest of a config or job dir');
    assert.equal(exists(evDir(fx, empty)), false, 'a task with nothing to report has no evidence');
    assert.equal(exists(evDir(fx, t.specNode)), false, "another pipeline's task has none");
    assert.equal(exists(jobDir(fx, t.cardNode)), false, 'and the sources are gone');
    assert.equal(exists(cfgDir(fx, t.cardNode)), false);
  });

  it('a cancelled pipeline keeps evidence as a closed one does; an open one is refused with none written', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    session(fx, t.cardNode, 'a.jsonl', '{}\n');
    await assert.rejects(rig(fx).c.cleanup(t.card));
    assert.equal(exists(evDir(fx, t.cardNode)), false);
    assert.equal(exists(evDir(fx, t.card)), false);
    fx.store.pipelines.close(t.card, 'cancelled');
    await rig(fx).c.cleanup(t.card);
    assert.ok(exists(path.join(evDir(fx, t.cardNode), 'esa/1/1/a.jsonl.gz')));
    assert.ok(exists(path.join(evDir(fx, t.card), 'manifest.json')));
  });

  it('modes: nothing wider than the artifact dir, whatever the umask and the source; no artifact row, nothing in artifacts/ or reports/', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    fs.chmodSync(session(fx, t.cardNode, 'a.jsonl', '{}\n'), 0o666);
    const artifactsBefore = walk(path.join(fx.p.tasks, String(t.cardNode), 'artifacts'));
    const rowsBefore = fx.store.artifacts.forTask(t.cardNode);
    fx.store.pipelines.close(t.card, 'closed');
    const was = process.umask(0);
    try {
      await rig(fx).c.cleanup(t.card);
    } finally {
      process.umask(was);
    }
    const checkTree = (d: string): void => {
      assert.equal(fs.lstatSync(d).mode & 0o777 & ~ARTIFACT_DIR_MODE, 0, `${d} no wider than the artifact dir`);
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) checkTree(p);
        else assert.equal(fs.lstatSync(p).mode & 0o777 & ~ARTIFACT_FILE_MODE, 0, `${p} no wider than an artifact file`);
      }
    };
    checkTree(evDir(fx, t.cardNode));
    checkTree(evDir(fx, t.card));
    assert.deepEqual(fx.store.artifacts.forTask(t.cardNode), rowsBefore, 'evidence is no artifact');
    assert.deepEqual(walk(path.join(fx.p.tasks, String(t.cardNode), 'artifacts')), artifactsBefore);
    assert.equal(exists(path.join(fx.p.tasks, String(t.cardNode), 'reports')), false);
  });

  it('retention(): evidence stays past evidence_grace_days, up to retention_days, and then goes with the rest', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    session(fx, t.cardNode, 'a.jsonl', '{}\n');
    fx.store.pipelines.close(t.card, 'closed');
    fx.store.pipelines.close(t.spec, 'closed');   // an open parent would keep it (G247)
    const r = rig(fx);
    await r.c.cleanup(t.card);
    fx.clock.advance(RETAIN - DAY_MS);
    assert.deepEqual(await r.c.retention(), []);
    assert.ok(exists(path.join(evDir(fx, t.cardNode), 'manifest.json')), 'evidence_grace_days alone removes nothing');
    assert.ok(exists(path.join(evDir(fx, t.card), 'diff.patch.gz')));
    fx.clock.advance(2 * DAY_MS);
    assert.ok((await r.c.retention()).includes(t.card));
    assert.equal(exists(evDir(fx, t.cardNode)), false);
    assert.equal(exists(evDir(fx, t.card)), false);
  });
});

describe('cleanup(root): evidence sources are untrusted (10b)', { skip: SKIP, timeout: 120_000 }, () => {
  it('a symlink at any file or dir position is skipped and recorded; its target appears nowhere; the real files beside it are kept', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const out = path.join(fx.root, 'outside');
    const secretFile = put(path.join(out, 'secret.jsonl'), SECRET);
    put(path.join(out, 'sub', 'inner.jsonl'), SECRET);
    put(path.join(out, 'sessions', '1', 'x.jsonl'), SECRET);
    put(path.join(out, 'projects', 'p', 'x.jsonl'), SECRET);
    const secretDir = path.join(out, 'sub');
    const link = (target: string, at: string): string => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.rmSync(at, { recursive: true, force: true }); fs.symlinkSync(target, at); return at; };
    const expected: [TaskId, string][] = [];
    const n = t.cardNode;
    session(fx, n, 'real.jsonl', '{"kept":1}\n');
    expected.push([n, link(secretFile, path.join(jobDir(fx, n), 'sessions', '1', 'file.jsonl'))]);
    expected.push([n, link(secretDir, path.join(jobDir(fx, n), 'sessions', 'k'))]);
    const asJob = attempted(fx, t.card, 'job-link');
    expected.push([asJob, link(out, jobDir(fx, asJob))]);
    const asSessions = attempted(fx, t.card, 'sessions-link');
    expected.push([asSessions, link(path.join(out, 'sessions'), path.join(jobDir(fx, asSessions), 'sessions'))]);
    transcript(fx, n, 'p/real.jsonl', '{"kept":2}\n');
    expected.push([n, link(secretFile, path.join(cfgDir(fx, n), 'projects', 'p', 'file.jsonl'))]);
    expected.push([n, link(secretDir, path.join(cfgDir(fx, n), 'projects', 'p', 'dir'))]);
    const asProjects = attempted(fx, t.card, 'projects-link');
    expected.push([asProjects, link(path.join(out, 'projects'), path.join(cfgDir(fx, asProjects), 'projects'))]);
    const asSession = attempted(fx, t.card, 'session-link');
    expected.push([asSession, link(out, cfgDir(fx, asSession))]);
    const asAttempt = attempted(fx, t.card, 'attempt-link');
    expected.push([asAttempt, link(out, path.join(fx.p.workers, String(asAttempt), '1'))]);
    const asWorkers = attempted(fx, t.card, 'workers-link');
    expected.push([asWorkers, link(out, path.join(fx.p.workers, String(asWorkers)))]);
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    const all = [t.card, n, asJob, asSessions, asProjects, asSession, asAttempt, asWorkers];
    assert.ok(!evidenceText(fx, all).replaceAll(out, '').includes(SECRET), "a link's target appears nowhere");
    for (const [task, at] of expected) {
      const it = items(fx, task).find((i) => i.source === at);
      assert.ok(it?.skipped === true && typeof it.reason === 'string' && it.reason !== '', `${at} recorded as skipped: ${JSON.stringify(it)}`);
      assert.equal(it.path, undefined);
    }
    assert.equal(gun(path.join(evDir(fx, n), 'esa/1/1/real.jsonl.gz')).toString(), '{"kept":1}\n');
    assert.equal(gun(path.join(evDir(fx, n), 'claude/1/1/p/real.jsonl.gz')).toString(), '{"kept":2}\n');
    assert.equal(fs.readFileSync(secretFile, 'utf8'), SECRET, 'and nothing outside is touched');
  });

  it('a session dir swapped for a link during the capture of an earlier file: caught on the opened fd, its target appears nowhere', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const out = path.join(fx.root, 'outside');
    put(path.join(out, 'b.jsonl'), SECRET);
    session(fx, t.card, 'a.jsonl', '{"kept":1}\n', { k: '1' });
    const b = session(fx, t.card, 'b.jsonl', '{"inside":1}\n', { k: '2' });
    const dir2 = path.dirname(b);
    let swapped = false;
    const compressor = (): Transform => {
      if (!swapped) {   // the root's first capture is a.jsonl: its scan is done, and b.jsonl is planned
        swapped = true;
        fs.rmSync(dir2, { recursive: true });
        fs.symlinkSync(out, dir2);
      }
      return zlib.createGzip();
    };
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx, { evidence: { compressor } }).c.cleanup(t.card);
    assert.equal(swapped, true);
    assert.ok(!evidenceText(fx, [t.card]).includes(SECRET));
    const it = items(fx, t.card).find((i) => i.source === b);
    assert.equal(it?.skipped, true, JSON.stringify(it));
    assert.equal(exists(path.join(evDir(fx, t.card), 'esa/1/2/b.jsonl.gz')), false);
    assert.equal(gun(path.join(evDir(fx, t.card), 'esa/1/1/a.jsonl.gz')).toString(), '{"kept":1}\n');
    assert.equal(fs.readFileSync(path.join(out, 'b.jsonl'), 'utf8'), SECRET);
  });

  it('a name that is not UTF-8 is recorded, not lost', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    session(fx, t.cardNode, 'real.jsonl', '{}\n');
    const dir = Buffer.from(path.join(jobDir(fx, t.cardNode), 'sessions', '1') + path.sep);
    fs.writeFileSync(Buffer.concat([dir, Buffer.from([0xff, 0xfe]), Buffer.from('.jsonl')]), SECRET);
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    const it = items(fx, t.cardNode).find((i) => i.reason?.includes('UTF-8') === true);
    assert.equal(it?.skipped, true, JSON.stringify(items(fx, t.cardNode)));
    assert.ok(exists(path.join(evDir(fx, t.cardNode), 'esa/1/1/real.jsonl.gz')));
  });

  it('a hard link (nlink > 1) is skipped and recorded', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const secret = put(path.join(fx.root, 'outside', 'secret'), SECRET);
    const at = path.join(jobDir(fx, t.cardNode), 'sessions', '1', 'hard.jsonl');
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.linkSync(secret, at);
    const at2 = path.join(cfgDir(fx, t.cardNode), 'projects', 'p', 'hard.jsonl');
    fs.mkdirSync(path.dirname(at2), { recursive: true });
    fs.linkSync(secret, at2);
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    assert.ok(!evidenceText(fx, [t.cardNode]).includes(SECRET));
    for (const p of [at, at2]) assert.equal(items(fx, t.cardNode).find((i) => i.source === p)?.skipped, true, p);
    assert.equal(fs.readFileSync(secret, 'utf8'), SECRET);
  });

  it('a FIFO, or a dir, named like a session file neither hangs nor is captured', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const fifo = path.join(jobDir(fx, t.cardNode), 'sessions', '1', 'pipe.jsonl');
    const fifo2 = path.join(cfgDir(fx, t.cardNode), 'projects', 'p', 'pipe.jsonl');
    fs.mkdirSync(path.dirname(fifo), { recursive: true });
    fs.mkdirSync(path.dirname(fifo2), { recursive: true });
    for (const f of [fifo, fifo2]) assert.equal(spawnSync('/usr/bin/mkfifo', [f]).status, 0);
    fs.mkdirSync(path.join(jobDir(fx, t.cardNode), 'sessions', '1', 'dir.jsonl'));
    session(fx, t.cardNode, 'real.jsonl', '{}\n');
    // A blocking open would hang this whole process past any test timeout: a writer frees it, late, so the run ends and fails on the clock.
    const guard = spawn('/bin/sh', ['-c', `sleep 20; for f in '${fifo}' '${fifo2}'; do [ -p "$f" ] && : > "$f"; done`], { stdio: 'ignore', detached: true });
    guard.unref();
    fx.store.pipelines.close(t.card, 'closed');
    const start = Date.now();
    try {
      await rig(fx).c.cleanup(t.card);
    } finally {
      try { process.kill(-guard.pid!, 'SIGKILL'); } catch { /* ended */ }
    }
    assert.ok(Date.now() - start < 15_000, 'no blocking open');
    for (const p of [fifo, fifo2]) assert.equal(items(fx, t.cardNode).find((i) => i.source === p)?.skipped, true, p);
    assert.deepEqual(walk(evDir(fx, t.cardNode)), ['esa/1/1/real.jsonl.gz', 'manifest.json']);
  });
});

describe('cleanup(root): evidence limits (10b)', { skip: SKIP, timeout: 120_000 }, () => {
  it('exports its defaults, sane ones', () => {
    const m = cleanupModule as unknown as Record<string, number>;
    for (const k of ['EVIDENCE_FILE_BYTES', 'EVIDENCE_PIPELINE_BYTES', 'EVIDENCE_DIFF_BYTES', 'EVIDENCE_TIMEOUT_MS']) {
      assert.ok(Number.isSafeInteger(m[k]) && m[k]! > 0, `${k} = ${m[k]}`);
    }
    assert.ok(m.EVIDENCE_FILE_BYTES! <= m.EVIDENCE_PIPELINE_BYTES!);
    assert.ok(m.EVIDENCE_PIPELINE_BYTES! <= 16 * 1024 ** 3, 'a stuck worker cannot fill the disk');
  });

  it('over the per-file cap: truncated to a valid gzip of a prefix, or skipped, and recorded with the source size', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const body = randomBytes(200 * KIB);
    const big = session(fx, t.cardNode, 'big.jsonl', body);
    const small = session(fx, t.cardNode, 'small.jsonl', '{}\n');
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx, { evidence: { fileBytes: 64 * KIB } }).c.cleanup(t.card);
    const its = items(fx, t.cardNode);
    const it = its.find((i) => i.source === big)!;
    assert.equal(it.bytes, body.length);
    assert.ok((it.truncated === true || it.skipped === true) && typeof it.reason === 'string', JSON.stringify(it));
    const gz = path.join(evDir(fx, t.cardNode), 'esa/1/1/big.jsonl.gz');
    if (it.truncated === true) {
      const got = gun(gz);
      assert.ok(got.length <= 64 * KIB && got.length > 0);
      assert.ok(body.subarray(0, got.length).equals(got), 'a prefix');
    } else {
      assert.equal(exists(gz), false);
    }
    assert.equal(its.find((i) => i.source === small)?.truncated, undefined);
    assert.ok(exists(path.join(evDir(fx, t.cardNode), 'esa/1/1/small.jsonl.gz')));
  });

  it('a sparse 10 TiB file is cheap', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const sparse = session(fx, t.cardNode, 'sparse.jsonl', '');
    fs.truncateSync(sparse, 10 * 1024 ** 4);
    fx.store.pipelines.close(t.card, 'closed');
    const start = Date.now();
    await rig(fx, { evidence: { fileBytes: 64 * KIB } }).c.cleanup(t.card);
    assert.ok(Date.now() - start < 15_000, `took ${Date.now() - start} ms`);
    const it = items(fx, t.cardNode).find((i) => i.source === sparse)!;
    assert.ok(it.truncated === true || it.skipped === true, JSON.stringify(it));
    assert.equal(exists(jobDir(fx, t.cardNode)), false);
  });

  it('over the per-pipeline cap: the rest truncated or skipped and recorded, across tasks; cleanup finishes', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const a = session(fx, t.cardNode, 'a.jsonl', randomBytes(40 * KIB));
    const b = session(fx, t.cardNode, 'b.jsonl', randomBytes(40 * KIB));
    const c = session(fx, t.card, 'c.jsonl', randomBytes(40 * KIB));
    fx.store.pipelines.close(t.card, 'closed');
    const cap = 100 * KIB;
    await rig(fx, { evidence: { fileBytes: 1024 * KIB, pipelineBytes: cap } }).c.cleanup(t.card);
    const its = [...items(fx, t.card), ...items(fx, t.cardNode)].filter((i) => [a, b, c].includes(i.source));
    assert.equal(its.length, 3);
    assert.ok(its.some((i) => (i.truncated === true || i.skipped === true) && typeof i.reason === 'string'), JSON.stringify(its));
    let total = 0;
    for (const task of [t.card, t.cardNode]) {
      for (const f of walk(evDir(fx, task))) if (f.endsWith('.gz')) total += gun(path.join(evDir(fx, task), f)).length;
    }
    assert.ok(total <= cap, `${total} bytes kept`);
    assert.equal(exists(jobDir(fx, t.cardNode)), false);
  });

  it('the walk stops at the entry cap, counting names it would ignore and dirs, and says so', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const projects = path.join(cfgDir(fx, t.cardNode), 'projects');
    for (let i = 0; i < 300; i++) put(path.join(projects, `d${i}`, 'noise.txt'), '');
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx, { evidence: { maxEntries: 50 } }).c.cleanup(t.card);
    const stop = items(fx, t.cardNode).filter((i) => /stopped/.test(i.reason ?? ''));
    assert.equal(stop.length, 1, JSON.stringify(items(fx, t.cardNode)));
    assert.equal(stop[0]!.skipped, true);
    assert.equal(exists(cfgDir(fx, t.cardNode)), false, 'cleanup finished');
  });

  it('past the deadline: no scan, no captures, no diff, all recorded; cleanup finishes', async () => {
    const fx = fixture(s);
    const { card } = await cardOnMovedSpec(fx);
    const src = session(fx, card, 'a.jsonl', '{}\n');
    fx.store.attempts.start({ task: card, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });
    fx.store.pipelines.close(card, 'cancelled');
    await rig(fx, { evidence: { deadlineMs: -1 } }).c.cleanup(card);
    assert.equal(exists(path.join(evDir(fx, card), 'esa/1/1/a.jsonl.gz')), false);
    assert.equal(exists(path.join(evDir(fx, card), 'diff.patch.gz')), false);
    assert.match(diffItem(fx, card).reason ?? '', /out of time/);
    assert.ok(items(fx, card).some((i) => /out of time/.test(i.reason ?? '') && i.source !== 'diff'), `${src}: ${JSON.stringify(items(fx, card))}`);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${card}`), null);
  });

  it('compression does not block the event loop: its worst stall is well under what gzipSync of the same data costs here', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const body = randomBytes(128 * 1024 * KIB);
    const t0 = performance.now();
    zlib.gzipSync(body);
    const syncMs = performance.now() - t0;   // what a sync implementation stalls by, on this machine, now
    session(fx, t.cardNode, 'big.jsonl', body);
    fx.store.pipelines.close(t.card, 'closed');
    let last = performance.now();
    let worst = 0;
    const tick = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }, 10);
    try {
      await rig(fx, { evidence: { fileBytes: 256 * 1024 * KIB, pipelineBytes: 512 * 1024 * KIB } }).c.cleanup(t.card);
    } finally {
      clearInterval(tick);
    }
    assert.ok(exists(path.join(evDir(fx, t.cardNode), 'esa/1/1/big.jsonl.gz')));
    assert.ok(worst < syncMs / 2, `the loop stalled ${Math.round(worst)} ms; gzipSync of the same data takes ${Math.round(syncMs)} ms`);
  });
});

describe('cleanup(root): the diff against the base (10b)', { skip: SKIP, timeout: 120_000 }, () => {
  it('is captured before the branch goes: real content, from the branch cleanup deletes, through git with no external diff or textconv', async () => {
    const fx = fixture(s);
    const { card, cardRec } = await cardOnMovedSpec(fx);
    fx.store.pipelines.close(card, 'cancelled');
    await rig(fx).c.cleanup(card);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${card}`), null, 'the branch is gone');
    assert.equal(exists(cardRec.worktree), false, 'and the worktree');
    assert.match(diffOf(fx, card), /\+the card work/);
    const diffs = fx.fleetGit().map((r) => splitGit(r.argv).args).filter((a) => a.includes('diff'));
    assert.ok(diffs.length > 0, 'through fleetd\'s git');
    for (const a of diffs) {
      assert.ok(a.includes('--no-ext-diff') && a.includes('--no-textconv'), a.join(' '));
    }
  });

  it('a cancelled card: its own work, not what the spec branch gained after it started', async () => {
    const fx = fixture(s);
    const { card } = await cardOnMovedSpec(fx);
    fx.store.pipelines.close(card, 'cancelled');
    await rig(fx).c.cleanup(card);
    ownWorkOnly(diffOf(fx, card));
  });

  it('an integrated card (its head now in the spec branch): still its own work, not empty', async () => {
    const fx = fixture(s);
    const { card, specRec, cardHead } = await cardOnMovedSpec(fx);
    integrateCard(specRec, cardHead);
    fx.store.pipelines.close(card, 'closed');
    await rig(fx).c.cleanup(card);
    ownWorkOnly(diffOf(fx, card));   // merge-base with the spec would be the head itself: an empty diff
  });

  it('a card that took the spec head in and was then integrated: its own work, without the other card\'s', async () => {
    const fx = fixture(s);
    const { card, specRec, cardRec, otherHead } = await cardOnMovedSpec(fx);
    sh(cardRec.worktree, ['merge', '-q', '--no-ff', '--no-edit', otherHead], gitOf(cardRec));
    const head = sh(cardRec.worktree, ['rev-parse', 'HEAD'], gitOf(cardRec));
    integrateCard(specRec, head);
    fx.store.pipelines.close(card, 'closed');
    await rig(fx).c.cleanup(card);
    ownWorkOnly(diffOf(fx, card));
  });

  it('a card cleaned after its spec\'s branch is gone (a startup rerun): still its own work', async () => {
    const fx = fixture(s);
    const { spec, card } = await cardOnMovedSpec(fx);
    fx.store.pipelines.close(card, 'cancelled');
    fx.store.pipelines.close(spec, 'cancelled');
    const r = rig(fx);
    await r.c.cleanup(spec);
    await r.c.cleanup(card);
    ownWorkOnly(diffOf(fx, card));   // the took-the-spec-in case is in integrate-conflict.test.ts, on the real path
  });

  it('a merged spec (the target fast-forwarded to its head): the spec\'s work from where it started, not empty', async () => {
    const fx = fixture(s);
    const start = refOf(fx, BUILD_KEY, 'refs/heads/main')!;
    const sp = await seedSpec(fx, BUILD_KEY);
    assert.equal((await merger(fx).run(sp.merge)).kind, 'merged');
    assert.equal(refOf(fx, BUILD_KEY, 'refs/heads/main'), sp.head, 'the target holds the head');
    fx.store.pipelines.close(sp.root, 'closed');
    await rig(fx).c.cleanup(sp.root);
    assert.match(diffOf(fx, sp.root), /\+three, as the spec has it/, 'merge-base with the target would be empty');
    const it = diffItem(fx, sp.root);
    assert.equal(it.base, start);
    assert.equal(it.head, sp.head);
  });

  it('a merged spec that took a moved target in: from the target it took, so the owner\'s commit is not in it', async () => {
    const fx = fixture(s);
    const sp = await seedSpec(fx, BUILD_KEY);
    const owners = moveTarget(fx, BUILD_KEY, { 'owner.txt': 'the owner moved main\n' });
    const m = merger(fx);
    assert.equal((await m.run(sp.merge)).kind, 'target-taken');
    const head = specHead(fx, sp.root);
    assert.equal((await m.run(sp.merge)).kind, 'merged');
    fx.store.pipelines.close(sp.root, 'closed');
    await rig(fx).c.cleanup(sp.root);
    const d = diffOf(fx, sp.root);
    assert.match(d, /\+three, as the spec has it/);
    assert.doesNotMatch(d, /the owner moved main/);
    const it = diffItem(fx, sp.root);
    assert.equal(it.base, owners);
    assert.equal(it.head, head);
  });

  for (const key of [BUILD_KEY, PR_KEY]) {
    it(`a spec the target entered by another route (the project judge, or a crash before the record), then landed: from the target at landing (${key})`, async () => {
      const fx = fixture(s);
      const sp = await seedSpec(fx, key);
      const owners = moveTarget(fx, key, { 'owner.txt': 'the owner moved main\n' });
      // Not through Merge's take-in, so nothing recorded it: only the record made just before landing can.
      sh(sp.rec.worktree, ['merge', '-q', '--no-ff', '--no-edit', owners], gitOf(sp.rec));
      const head = specHead(fx, sp.root);
      if (key === PR_KEY) {
        sh(fx.clone[key]!, ['push', '-q', fx.forge[key]!, `${head}:refs/heads/fleet/spec/${sp.root}`]);
        forgeFor(fx, key, { prs: [{ number: 3, head: `fleet/spec/${sp.root}`, base: 'main', state: 'OPEN', url: 'https://github.com/acme/widget/pull/3' }] });
      }
      assert.equal((await merger(fx).run(sp.merge)).kind, 'merged');
      fx.store.pipelines.close(sp.root, 'closed');
      await rig(fx).c.cleanup(sp.root);
      const d = diffOf(fx, sp.root);
      assert.match(d, /\+three, as the spec has it/);
      assert.doesNotMatch(d, /the owner moved main/);
      const it = diffItem(fx, sp.root);
      assert.equal(it.base, owners);
      assert.equal(it.head, head);
    });
  }

  it("the base survives #create's crash adoption: a re-ensure with the record lost and the target moved keeps the original start", async () => {
    const fx = fixture(s);
    const start = refOf(fx, BUILD_KEY, 'refs/heads/main')!;
    const sp = await seedSpec(fx, BUILD_KEY, { work: null });
    fx.store.tasks.update(sp.root, { worktree: null, branch: null, git_dir: null });   // as a crash before the record leaves it
    moveTarget(fx, BUILD_KEY, { 'owner.txt': 'the owner moved main\n' });
    const rec = await fx.wt.ensureSpec(sp.root);
    assert.equal(rec.worktree, sp.rec.worktree, 'adopted');
    workCommit(rec, { 'conf.txt': 'one\ntwo\nthree, as the spec has it\n' });
    fx.store.pipelines.close(sp.root, 'closed');
    await rig(fx).c.cleanup(sp.root);
    assert.match(diffOf(fx, sp.root), /\+three, as the spec has it/);
    assert.equal(diffItem(fx, sp.root).base, start);
  });

  it('a cancelled spec with the target moved past its start: the spec\'s work only', async () => {
    const fx = fixture(s);
    const sp = await seedSpec(fx, BUILD_KEY);
    moveTarget(fx, BUILD_KEY, { 'owner.txt': 'the owner moved main\n' });
    fx.store.pipelines.close(sp.root, 'cancelled');
    await rig(fx).c.cleanup(sp.root);
    const d = diffOf(fx, sp.root);
    assert.match(d, /\+three, as the spec has it/);
    assert.doesNotMatch(d, /the owner moved main/);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/spec/${sp.root}`), null);
  });

  it('a branch nothing recorded a start for: still a diff, against its merge-base with the target', async () => {
    const fx = fixture(s);
    const root = seedPipeline(fx.store, { template: 'spec', project: BUILD_KEY });
    const src = fx.src[BUILD_KEY]!;
    sh(src, ['checkout', '-q', '-b', 'side']);
    fs.writeFileSync(path.join(src, 'side.txt'), 'made by hand\n');
    sh(src, ['add', '-A']);
    sh(src, ['commit', '-q', '-m', 'side']);
    sh(src, ['push', '-q', fx.clone[BUILD_KEY]!, `side:refs/heads/fleet/spec/${root}`]);
    sh(src, ['checkout', '-q', 'main']);
    moveTarget(fx, BUILD_KEY, { 'owner.txt': 'the owner moved main\n' });
    fx.store.pipelines.close(root, 'closed');
    await rig(fx).c.cleanup(root);
    const d = diffOf(fx, root);
    assert.match(d, /\+made by hand/);
    assert.doesNotMatch(d, /the owner moved main/);
  });

  it('no branch, or no clone: no diff, a manifest note, cleanup goes on', async () => {
    const fx = fixture(s, { keys: [BUILD_KEY] });
    const noBranch = seedPipeline(fx.store, { project: BUILD_KEY });
    const noClone = seedPipeline(fx.store, { project: PR_KEY });
    const noProject = seedPipeline(fx.store, { project: null });
    const r = rig(fx);
    for (const root of [noBranch, noClone, noProject]) {
      fx.store.pipelines.close(root, 'closed');
      await r.c.cleanup(root);
      assert.equal(exists(path.join(evDir(fx, root), 'diff.patch.gz')), false, `${root}`);
      const it = diffItem(fx, root);
      assert.ok(it.skipped === true && typeof it.reason === 'string' && it.reason !== '', JSON.stringify(it));
    }
  });

  it('an endless diff is cut at the cap, git killed, not collected first', async () => {
    const fx = fixture(s);
    const { card } = await cardOnMovedSpec(fx);
    onNextDiff(s, 'yes 0123456789abcdef | head -c 1073741824\nsleep 30\n');
    fx.store.pipelines.close(card, 'cancelled');
    const start = Date.now();
    await rig(fx, { evidence: { diffBytes: 64 * KIB } }).c.cleanup(card);
    assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms: stopped at the cap, not at the end of the output`);
    const it = diffItem(fx, card);
    assert.ok(it.truncated === true && typeof it.reason === 'string', JSON.stringify(it));
    const got = diffOf(fx, card);
    assert.ok(got.length > 0 && got.length <= 64 * KIB, `${got.length} bytes kept`);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${card}`), null, 'cleanup finished');
  });

  it('a diff that hangs is killed at the limit and recorded; cleanup finishes', async () => {
    const fx = fixture(s);
    const { card } = await cardOnMovedSpec(fx);
    onNextDiff(s, 'sleep 60\n');
    fx.store.pipelines.close(card, 'cancelled');
    const start = Date.now();
    await rig(fx, { evidence: { timeoutMs: 500 } }).c.cleanup(card);
    assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms`);
    const it = diffItem(fx, card);
    assert.ok((it.skipped === true || it.truncated === true) && typeof it.reason === 'string', JSON.stringify(it));
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${card}`), null);
  });

  it('a failed diff leaves no partial diff.patch.gz, is recorded, and cleanup finishes', async () => {
    const fx = fixture(s);
    const { card } = await cardOnMovedSpec(fx);
    onNextDiff(s, 'echo partial\nexit 3\n');
    fx.store.pipelines.close(card, 'cancelled');
    await rig(fx).c.cleanup(card);
    assert.equal(exists(path.join(evDir(fx, card), 'diff.patch.gz')), false);
    assert.equal(diffItem(fx, card).skipped, true);
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${card}`), null);
  });
});

describe('cleanup(root): evidence failure and idempotence (10b)', { skip: SKIP, timeout: 120_000 }, () => {
  it('an unreadable source is recorded and its neighbours kept; evidence/ that cannot be written does not stop cleanup or get followed', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const locked = session(fx, t.cardNode, 'locked.jsonl', '{}\n');
    fs.chmodSync(locked, 0o000);
    session(fx, t.cardNode, 'fine.jsonl', '{}\n');
    put(evDir(fx, t.card), 'in the way');                        // the root's evidence/ is a file
    const elsewhere = path.join(fx.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const other = attempted(fx, t.card, 'evidence-link');
    session(fx, other, 'a.jsonl', '{}\n');
    fs.mkdirSync(path.dirname(evDir(fx, other)), { recursive: true });
    fs.symlinkSync(elsewhere, evDir(fx, other));
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    const it = items(fx, t.cardNode).find((i) => i.source === locked)!;
    assert.ok(it.skipped === true && typeof it.reason === 'string', JSON.stringify(it));
    assert.ok(exists(path.join(evDir(fx, t.cardNode), 'esa/1/1/fine.jsonl.gz')));
    assert.equal(fs.readFileSync(evDir(fx, t.card), 'utf8'), 'in the way');
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'never written through a link');
    assert.equal(exists(t.cardWt), false, 'cleanup finished');
    assert.equal(refOf(fx, BUILD_KEY, `refs/heads/fleet/${t.card}`), null);
    assert.equal(exists(jobDir(fx, t.cardNode)), false);
  });

  it('a write that dies midway leaves no final file, is recorded, and a rerun captures the whole file rather than trusting a partial one', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const body = randomBytes(512 * KIB);
    const src = session(fx, t.cardNode, 'a.jsonl', body);
    const gz = path.join(evDir(fx, t.cardNode), 'esa/1/1/a.jsonl.gz');
    /** Passes its first chunk on, so bytes reach the output, then fails as a full disk would. */
    const dying = (): Transform => {
      let seen = 0;
      return new Transform({ transform(chunk: Buffer, _enc, done): void {
        if (seen++ === 0) done(null, zlib.gzipSync(chunk));
        else done(new Error('ENOSPC: injected'));
      }, flush(done): void {
        done(new Error('ENOSPC: injected'));   // a source read in one chunk reaches here
      } });
    };
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx, { evidence: { compressor: dying } }).c.cleanup(t.card);
    assert.equal(exists(gz), false, 'nothing at the final name');
    const it = items(fx, t.cardNode).find((i) => i.source === src)!;
    assert.ok(it.skipped === true && typeof it.reason === 'string', JSON.stringify(it));
    assert.equal(exists(jobDir(fx, t.cardNode)), false, 'cleanup finished');
    session(fx, t.cardNode, 'a.jsonl', body);
    await rig(fx).c.cleanup(t.card);
    assert.ok(gun(gz).equals(body), 'whole');
    assert.equal(items(fx, t.cardNode).find((i) => i.source === src)?.skipped, undefined);
    for (const f of walk(evDir(fx, t.cardNode))) assert.ok(f.endsWith('.jsonl.gz') || f === 'manifest.json', f);
  });

  it('leaves no temp file: only .gz files and manifest.json', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    session(fx, t.cardNode, 'a.jsonl', '{}\n');
    transcript(fx, t.cardNode, 'p/b.jsonl', '{}\n');
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    for (const task of [t.card, t.cardNode]) {
      for (const f of walk(evDir(fx, task))) assert.ok(f.endsWith('.jsonl.gz') || f === 'manifest.json' || f === 'diff.patch.gz', f);
    }
  });

  it('again, with the sources gone: evidence byte for byte and mtime the same, no item downgraded', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const src = session(fx, t.cardNode, 'a.jsonl', '{"first":1}\n');
    fx.store.pipelines.close(t.card, 'closed');
    const r = rig(fx);
    await r.c.cleanup(t.card);
    const node = snapshot(evDir(fx, t.cardNode));
    const root = snapshot(evDir(fx, t.card));
    await r.c.cleanup(t.card);
    assert.deepEqual(snapshot(evDir(fx, t.cardNode)), node);
    assert.deepEqual(snapshot(evDir(fx, t.card)), root, 'the diff and its item stay with the branch gone');
    assert.equal(items(fx, t.cardNode).find((i) => i.source === src)?.skipped, undefined);
    assert.notEqual(diffItem(fx, t.card).skipped, true);
  });

  it('after a partial run: what was captured stays, even with a source now different; what is missing is filled in; old items stay', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const a = session(fx, t.cardNode, 'a.jsonl', '{"a":"second run"}\n');
    const b = session(fx, t.cardNode, 'b.jsonl', '{"b":1}\n');
    const prior = zlib.gzipSync('{"a":"captured first"}\n');
    const gone = '/nowhere/gone.jsonl';
    put(path.join(evDir(fx, t.cardNode), 'esa/1/1/a.jsonl.gz'), prior);
    put(path.join(evDir(fx, t.cardNode), 'manifest.json'), JSON.stringify({ items: [
      { source: a, path: 'esa/1/1/a.jsonl.gz', bytes: 23 }, { source: gone, path: 'esa/1/1/gone.jsonl.gz', bytes: 5 },
    ] }));
    put(path.join(evDir(fx, t.cardNode), 'esa/1/1/gone.jsonl.gz'), zlib.gzipSync('gone\n'));
    fx.store.pipelines.close(t.card, 'closed');
    await rig(fx).c.cleanup(t.card);
    const d = evDir(fx, t.cardNode);
    assert.ok(fs.readFileSync(path.join(d, 'esa/1/1/a.jsonl.gz')).equals(prior), 'never overwritten');
    assert.equal(gun(path.join(d, 'esa/1/1/b.jsonl.gz')).toString(), '{"b":1}\n', 'filled in');
    assert.equal(gun(path.join(d, 'esa/1/1/gone.jsonl.gz')).toString(), 'gone\n', 'never removed');
    const its = items(fx, t.cardNode);
    assert.equal(its.find((i) => i.source === a)?.bytes, 23, 'its item stays');
    assert.equal(its.find((i) => i.source === gone)?.bytes, 5);
    assert.ok(its.find((i) => i.source === b)?.path === 'esa/1/1/b.jsonl.gz');
    assert.equal(its.filter((i) => i.source === a).length, 1, 'one item a source');
  });

  it('an item skipped earlier is filled in once its source reads, and its item says so', async () => {
    const fx = fixture(s);
    const t = await tree(fx);
    const locked = session(fx, t.cardNode, 'locked.jsonl', '{"now":"readable"}\n');
    fs.chmodSync(locked, 0o000);
    // The job dir survives the first run only by being put back: a crash between capture and removal looks the same.
    fx.store.pipelines.close(t.card, 'closed');
    const r = rig(fx);
    await r.c.cleanup(t.card);
    assert.equal(items(fx, t.cardNode).find((i) => i.source === locked)?.skipped, true);
    session(fx, t.cardNode, 'locked.jsonl', '{"now":"readable"}\n');
    await r.c.cleanup(t.card);
    const it = items(fx, t.cardNode).find((i) => i.source === locked)!;
    assert.equal(it.skipped, undefined, JSON.stringify(it));
    assert.equal(gun(path.join(evDir(fx, t.cardNode), 'esa/1/1/locked.jsonl.gz')).toString(), '{"now":"readable"}\n');
  });

  it('startup(): a pipeline closed with no cleanup gets its evidence first, and a second pass changes nothing', async () => {
    const fx = fixture(s);
    const { card, cardRec } = await cardOnMovedSpec(fx);
    const n = attempted(fx, card, 'implement');
    session(fx, n, 'a.jsonl', '{"startup":1}\n');
    fx.store.pipelines.close(card, 'closed');
    const r = rig(fx);
    assert.deepEqual(await r.c.startup(), [card]);
    assert.equal(exists(cardRec.worktree), false);
    assert.equal(gun(path.join(evDir(fx, n), 'esa/1/1/a.jsonl.gz')).toString(), '{"startup":1}\n');
    assert.match(diffOf(fx, card), /\+the card work/);
    const before = snapshot(evDir(fx, card));
    assert.deepEqual(await r.c.startup(), []);
    assert.deepEqual(snapshot(evDir(fx, card)), before);
  });
});
