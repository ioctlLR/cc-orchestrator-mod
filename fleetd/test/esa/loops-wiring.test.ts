// Sub-item 7b: the loop detector's wiring in EsaBackend, and the stop a trip makes (STEP-2-PLAN §3 7b; DESIGN §4 Loop
// detection and stopping, §4 Escalation; §2a X2, X9; §6; G53, G204, G290). The detector's own rules are pinned in
// test/watch/loops.test.ts; the rig is test/esa/backend-rig.ts (real store, engine and PolicyGate, fake ESA).
//
// Seam: EsaBackendDeps gains a required `treeHash: TreeHashFn` (src/watch/loops.ts exports `TreeHashFn = (root:
// TaskId) => Promise<string>`; main.ts passes 2c's GitSnapshots.treeHash, so tsc covers G328). Every rig passes
// test/helpers/tree-hash.ts's stub (a fresh hash per call, G329); this file passes rig({ treeHash }) a FakeTree. One
// LoopDetector per launch, from config().loops, the spec's artifactDir and the attempt's active time at launch; each
// request and result is fed with activeMsOf(the attempt's ledger rows) (7c's one measure, G325).
//
// Rules pinned here:
//   L1 After each tool_result of write, edit or bash, the backend takes treeHash(<the task's pipeline root>) and
//      feeds the result with it, in event order; no other tool's result takes one (G53). Every WorkerEvent the
//      backend emits is fed (calls, results, text, thinking, requests, spills).
//   L2 A trip sets the attempt's stopping: every later call is denied with the evaluator's stop reason ("only
//      fleet_handoff is allowed"), except fleet_handoff and a write or edit of the job's own handoff.md (G204's
//      allow comes before the evaluator: G290 confirmed). The call whose result tripped was already allowed.
//   L3 The trip stops the job once with esa.stop(job, { handoff: 'model' }); while that stop is pending the
//      attempts row stays running and the engine has no attempt failure. When it returns the engine gets exactly
//      one { kind: 'attempt-failed', failure: 'loop', handoff: <the stop's handoff> }, so the retry starts from the
//      worker's note (DESIGN §4: "a stop always asks for the handoff first").
//   L4 Exactly one attempt failure per trip: the denies stopping makes do not also trip the gate's error streak
//      into a second 'loop', and a fleet_handoff ending that arrives while stopping is not the attempt's outcome
//      (no 'handoff' event reaches the engine).
//   L5 The error streak stays the gate's (backend.test.ts E3): N failing calls with distinct inputs end in the
//      gate's one { attempt-failed, failure: 'loop' }, and the wiring adds none.
//   L6 A treeHash that rejects is no observation (logged); the call is not denied for it.
//   L7 No slip (G323): a call's policy hook decides only after every earlier event has been fed, the hash of a
//      pending write, edit or bash result included; so the call after a tripping result is denied however slow git is.
//   L8 No progress is measured in 7c's union: overlapping tool runs count once.
//
// Left open: the stop's failure (esa.stop rejects: fail the attempt with no handoff, say); an
// outage ending while stopping; a trip on an Anthropic agent (item 4); whether the streak's own trip should take
// L3's path so its handoff is kept (today it ends the row at once and the stale path stops with 'file').

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { esaJobDir } from '../../src/esa/handoff-file.ts';
import type { TreeHashFn } from '../../src/watch/loops.ts';
import type { JobEvent } from 'external-subagents/core';
import type { TaskId } from '../../src/domain.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { FILE, group, launchTests, plain, rig, settle, type Launched, type Rig } from './backend-rig.ts';

const STOP = /only fleet_handoff is allowed/;
const handoffArgs = { outcome: 'done', summary: 'Tests written.', citations: [group('the tests written')] };
const reasonOf = (v: unknown): string | undefined =>
  (typeof v === 'object' && v !== null && (v as { deny?: unknown }).deny === true ? String((v as { reason?: unknown }).reason) : undefined);

class FakeTree {
  hash = 'H0';
  fail = false;
  readonly calls: TaskId[] = [];
  #held: Promise<void> | undefined;
  readonly fn: TreeHashFn = async (root: TaskId) => {
    this.calls.push(root);
    const held = this.#held;
    if (held !== undefined) await held;
    if (this.fail) throw new Error('git write-tree failed');
    return this.hash;
  };

  /** The next hashes wait (git is slow) until release(hash). */
  hold(): { release: (hash: string) => Promise<void> } {
    let open!: () => void;
    this.#held = new Promise<void>((res) => { open = res; });
    return { release: async (hash: string) => { this.hash = hash; this.#held = undefined; open(); await settle(); } };
  }
}

interface LoopRig { r: Rig; tree: FakeTree; l: Launched }

async function loopRig(): Promise<LoopRig> {
  const tree = new FakeTree();
  const r = rig({ treeHash: tree.fn });
  const l = await launchTests(r);
  fs.mkdirSync(path.join(esaJobDir(r.p.esaState, l.job), 'sessions', '1'), { recursive: true });
  await settle();
  tree.calls.splice(0);
  return { r, tree, l };
}

/** esa.stop held until release(); records the call as the fake does. */
function holdStop(r: Rig, handoff = 'the loop handoff'): { release: () => Promise<void> } {
  let open!: () => void;
  const gate = new Promise<void>((res) => { open = res; });
  r.esa.stop = async (id: string, opts?: { handoff?: 'model' | 'file' }) => {
    r.esa.calls.push({ m: 'stop', id, opts });
    await gate;
    return { job: id, handoff, snapshot: r.esa.snap(id, 'stopped') };
  };
  return { release: async () => { open(); await settle(); } };
}

const failures = (r: Rig, task: TaskId): EngineEvent[] =>
  r.handled.filter((e) => e.kind === 'attempt-failed' && e.task === task).map((e) => plain(e));
const stops = (r: Rig) => r.esa.calls.filter((c) => c.m === 'stop');
const noop = (r: Rig) => ({ path: path.join(r.dirs.worktree, FILE), oldText: 'two', newText: 'two' });

/** Three no-op edits with the tree unchanged: the sequence rule trips at the third's result. */
async function tripBySequence(x: LoopRig): Promise<void> {
  for (let i = 0; i < 3; i++) assert.equal(await x.r.esa.run(x.l.job, 'edit', noop(x.r)), 'allow', 'L2: the tripping call itself was allowed');
  await settle();
}

describe('7b wiring: the tree hash (L1)', () => {
  it('L1: taken after write, edit and bash results, for the task\'s pipeline root; not after other tools', async () => {
    const x = await loopRig();
    const { r, l } = x;
    assert.equal(await r.esa.run(l.job, 'read', { path: FILE }), 'allow');
    assert.equal(await r.esa.run(l.job, 'grep', { pattern: 'two', path: 'src' }), 'allow');
    assert.equal(x.tree.calls.length, 0, 'no hash after read or grep');
    assert.equal(await r.esa.run(l.job, 'write', { path: path.join(r.dirs.worktree, 'src/b.ts'), content: 'b\n' }), 'allow');
    assert.equal(await r.esa.run(l.job, 'edit', { path: path.join(r.dirs.worktree, FILE), oldText: 'two', newText: '2' }), 'allow');
    assert.equal(await r.esa.run(l.job, 'bash', { command: 'npm test' }), 'allow');
    await settle();
    assert.deepEqual(x.tree.calls, [l.task.root, l.task.root, l.task.root]);
    assert.notEqual(l.task.root, l.task.id, 'harness: the root is the card pipeline\'s, not the node\'s');
  });

  it('re-running tests after a real edit is no loop: the hash changes between the same calls', async () => {
    const x = await loopRig();
    const { r, l } = x;
    for (const h of ['H1', 'H2', 'H3']) {
      await r.esa.run(l.job, 'bash', { command: 'npm test' }, { failed: true });
      x.tree.hash = h;
      assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
      await settle();
    }
    assert.equal(await r.esa.run(l.job, 'bash', { command: 'npm test' }), 'allow');
    await settle();
    assert.equal(x.tree.calls.length, 7, 'L1: a hash after each of the 4 bash and 3 edit results');
    assert.equal(stops(r).length, 0);
    assert.deepEqual(failures(r, l.task.id), []);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'running');
  });

  it('L6: a rejected hash is no observation and denies nothing', async () => {
    const x = await loopRig();
    const { r, l } = x;
    assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
    await settle();
    x.tree.fail = true;
    assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow', 'not denied for the failure');
    await settle();
    assert.equal(stops(r).length, 0);
    assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
    await settle();
    assert.equal(stops(r).length, 1, 'the failed hash was not a change: the third edit tripped');
  });
});

describe('7b wiring: the stop a trip makes (L2–L4)', () => {
  it('L2, L3: stopping denies all but fleet_handoff and the own handoff.md; the stop is "model"; the attempt fails loop with its handoff', async () => {
    const x = await loopRig();
    const { r, l } = x;
    const stop = holdStop(r);
    await tripBySequence(x);
    assert.deepEqual(stops(r), [{ m: 'stop', id: l.job, opts: { handoff: 'model' } }]);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'running', 'L3: running while the stop is pending');
    assert.deepEqual(failures(r, l.task.id), []);

    assert.match(reasonOf(await r.esa.run(l.job, 'read', { path: FILE })) ?? '', STOP);
    assert.match(reasonOf(await r.esa.run(l.job, 'edit', { path: path.join(r.dirs.worktree, FILE), oldText: 'one', newText: '1' })) ?? '', STOP);
    assert.match(reasonOf(await r.esa.run(l.job, 'write', { path: path.join(r.dirs.artifacts, 'notes.md'), content: 'n' })) ?? '', STOP);
    const own = path.join(esaJobDir(r.p.esaState, l.job), 'handoff.md');
    assert.equal(await r.esa.run(l.job, 'write', { path: own, content: '# Handoff\nThe edit to src/a.ts changes nothing.\n' }), 'allow', 'G290');
    fs.writeFileSync(own, '# Handoff\nThe edit to src/a.ts changes nothing.\n');
    assert.equal(await r.esa.run(l.job, 'edit', { path: own, oldText: 'nothing', newText: 'nothing; stop retrying it' }), 'allow', 'G290');
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', handoffArgs), 'allow');

    await stop.release();
    assert.deepEqual(failures(r, l.task.id), [{ kind: 'attempt-failed', task: l.task.id, failure: 'loop', handoff: 'the loop handoff' }]);
    const row = r.h.store.attempts.get(l.attemptId);
    assert.equal(row?.state, 'failed');
    assert.equal(row?.failure, 'loop');
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'queued', 'retried under max_attempts');
    r.esa.end(l.job, 'stopped', { ended_by: 'stop', handoff: 'the loop handoff' });
    await settle();
    assert.equal(failures(r, l.task.id).length, 1, 'the stop\'s own ending adds nothing');
    assert.equal(stops(r).length, 1, 'stopped once');
  });

  it('L4: the denies made while stopping never trip the gate\'s streak into a second failure', async () => {
    const x = await loopRig();
    const { r, l } = x;
    const stop = holdStop(r);
    await tripBySequence(x);
    const streak = r.h.cfg.loops.error_streak;
    for (let i = 0; i < streak + 2; i++) {
      assert.match(reasonOf(await r.esa.run(l.job, 'read', { path: `src/f${i}.ts` })) ?? '', STOP);
    }
    await settle();
    assert.deepEqual(failures(r, l.task.id), [], 'nothing before the stop returns');
    await stop.release();
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['loop']);
  });

  it('L4: a fleet_handoff ending that arrives while stopping is not the outcome: one attempt failure, no handoff event', async () => {
    const x = await loopRig();
    const { r, l } = x;
    const stop = holdStop(r);
    await tripBySequence(x);
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', handoffArgs), 'allow');
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_handoff', result: handoffArgs });
    await settle();
    await stop.release();
    await settle();
    assert.deepEqual(r.handled.filter((e) => e.kind === 'handoff').map((e) => plain(e)), []);
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['loop']);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.failure, 'loop');
  });

  for (const type of ['thinking', 'text'] as const) {
    it(`an n-gram trip mid-generation (${type}) takes the same stop`, async () => {
      const x = await loopRig();
      const { r, l } = x;
      const para = Array.from({ length: 8000 }, (_, i) => `p${i % 50}`).join(' ');
      r.esa.event(l.job, { type, delta: para });
      await settle();
      assert.equal(stops(r).length, 0, 'under min_output_tokens');
      r.esa.event(l.job, { type, delta: ` ${para}` });
      await settle();
      assert.deepEqual(stops(r), [{ m: 'stop', id: l.job, opts: { handoff: 'model' } }]);
      assert.deepEqual(failures(r, l.task.id), [{ kind: 'attempt-failed', task: l.task.id, failure: 'loop', handoff: 'the stop handoff' }]);
    });
  }

  it('L7: a call made while the last result\'s hash is pending is decided after it: no slip', async () => {
    for (const [hash, denied] of [['H0', true], ['H1', false]] as const) {
      const x = await loopRig();
      const { r, l } = x;
      const stop = holdStop(r);   // so the deny is stopping's, not a row already ended
      for (let i = 0; i < 2; i++) assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
      await settle();
      const git = x.tree.hold();
      assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
      const c = r.esa.call(l.job, 'read', { path: FILE });
      let decided = false;
      void c.verdict.then(() => { decided = true; });
      await settle();
      assert.equal(decided, false, 'the hook waits for the third edit\'s hash');
      await git.release(hash);
      const v = await c.verdict;
      if (denied) assert.match(reasonOf(v) ?? '', STOP, 'H0: unchanged, the third edit tripped');
      else assert.equal(v, 'allow', 'H1: the third edit changed the tree');
      assert.equal(stops(r).length, denied ? 1 : 0);
      await stop.release();
    }
  });

  it('no new diff or artifact over no_progress_ms of active time trips; an artifact resets it, a spill does not (G53, G216)', async () => {
    const t0 = Date.parse('2026-10-28T11:00:00.000Z');
    const request = (x: LoopRig, ms: number, k: number) => x.r.esa.event(x.l.job, {
      type: 'model_request', purpose: 'worker', path: '/v1/chat/completions', status: 200,
      started_at: new Date(t0 + k * 1_000_000).toISOString(), duration_ms: ms, ttfb_ms: null,
    });
    const np = (x: LoopRig) => x.r.h.cfg.loops.no_progress_ms;

    const idle = await loopRig();
    request(idle, np(idle) / 2, 0);
    idle.r.esa.event(idle.l.job, { type: 'spilled', call_id: 'c-s', path: path.join(idle.r.dirs.artifacts, 'spill-1.txt'), lines: 9000, tokens: 90000 });
    request(idle, np(idle) / 2 + 1, 1);
    await settle();
    assert.deepEqual(failures(idle.r, idle.l.task.id).map((e) => (e as { failure: string }).failure), ['loop'], 'G216: a spill is no artifact');

    const busy = await loopRig();
    assert.equal(await busy.r.esa.run(busy.l.job, 'edit', noop(busy.r)), 'allow', 'harness: H0 seen, so the write\'s hash is no news');
    request(busy, np(busy) / 2, 0);
    assert.equal(await busy.r.esa.run(busy.l.job, 'write', { path: path.join(busy.r.dirs.artifacts, 'notes.md'), content: 'n' }), 'allow');
    request(busy, np(busy) / 2 + 1, 1);
    await settle();
    assert.equal(stops(busy.r).length, 0, 'the artifact was progress');
    assert.deepEqual(failures(busy.r, busy.l.task.id), []);
  });

  it('L8: two overlapping tool runs count once toward no_progress_ms; a further span past it trips', async () => {
    const x = await loopRig();
    const { r, l } = x;
    const np = r.h.cfg.loops.no_progress_ms;
    const T = Date.parse('2026-10-28T14:00:00.000Z');
    const at = (ms: number, body: Record<string, unknown> & { type: string }) =>
      r.esa.emit('event', { job: l.job, session: 1, at: new Date(ms).toISOString(), ...body } as JobEvent);
    const a = r.esa.call(l.job, 'read', { path: 'src/p.ts' }, 'c-p');
    const b = r.esa.call(l.job, 'read', { path: 'src/q.ts' }, 'c-q');
    assert.equal(await a.verdict, 'allow');
    assert.equal(await b.verdict, 'allow');
    const run = (np * 2) / 3;   // each run 2/3 of the backstop: summed they are past it, merged they are not
    at(T, { type: 'tool_result', tool: 'read', call_id: 'c-p', result: { content: [] }, is_error: false, duration_ms: run });
    at(T + 1, { type: 'tool_result', tool: 'read', call_id: 'c-q', result: { content: [] }, is_error: false, duration_ms: run });
    await settle();
    assert.equal(stops(r).length, 0, `${run + 1} ms by the union, not ${2 * run}`);
    const rest = np - run;   // the union reaches np + 1
    at(T + 10 + rest, { type: 'model_request', purpose: 'worker', path: '/v1/chat/completions', status: 200,
      started_at: new Date(T + 10).toISOString(), duration_ms: rest, ttfb_ms: null });
    await settle();
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['loop']);
  });

  it('L5: the same tool erring N times is still the gate\'s streak: its one failure, none from the wiring', async () => {
    const x = await loopRig();
    const { r, l } = x;
    for (let i = 0; i < r.h.cfg.loops.error_streak; i++) {
      await r.esa.run(l.job, 'bash', { command: `npm test -- --n ${i}` }, { failed: true });
    }
    await settle();
    assert.deepEqual(failures(r, l.task.id), [{ kind: 'attempt-failed', task: l.task.id, failure: 'loop' }]);
  });
});
