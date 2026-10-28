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
//
// Left open: the record columns (tasks.worktree/branch/git_dir) after cleanup; the snapshots and artifacts
// index rows; a locked worktree (`--force` once does not remove one); ESA's own job record beside the job
// dir; package caches unused for retention_days (§8; no item names their pass); the issue's kind and text
// beyond the root; staleGraceMs's default; a question parked at the judge rung (stale or not); whether
// retention also removes reports and exchange dirs earlier, at close; the G148 method (git prune
// --expire=1.hour.ago or removing the dirs).
//
// Until src/runners/cleanup.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Cleanup, GC_PRUNE_DAYS, type CleanupDeps } from '../../src/runners/cleanup.ts';
import { realClock, type Clock } from '../../src/util/clock.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskId } from '../../src/domain.ts';
import { seedPipeline, seedTask } from '../helpers/store.ts';
import { sh } from '../helpers/git-repo.ts';
import { BUILD_KEY, DAY_MS, PR_KEY, SKIP, fixture, refOf, shims, type Fx } from './fixture-6d.ts';

const s = shims();
const GRACE = 2 * DAY_MS;
const STALE = 14 * DAY_MS;      // the basic policy's stale_days
const RETAIN = 30 * DAY_MS;     // and retention_days

interface Rig { c: Cleanup; events: EngineEvent[]; open: Set<string>; busy: Set<string> }
function rig(fx: Fx, o: { clock?: Clock } = {}): Rig {
  const events: EngineEvent[] = [];
  const open = new Set<string>();
  const busy = new Set<string>();
  const deps: CleanupDeps = {
    paths: fx.p, store: fx.store, config: () => fx.cfg, clock: o.clock ?? fx.clock, issues: fx.issues,
    events: { handle: async (ev: EngineEvent): Promise<void> => { events.push(ev); } },
    streamOpen: (clone: string): boolean => open.has(fs.realpathSync(clone)), staleGraceMs: GRACE,
    gitBusy: (clone: string): boolean => busy.has(fs.realpathSync(clone)),
  };
  return { c: new Cleanup(deps), events, open, busy };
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
