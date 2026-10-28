// Regression rows for the 7b/7c implementation review (try 1): the wiring's fixes beyond loops-wiring.test.ts.
// The rig is test/esa/backend-rig.ts with a FakeTree (as in loops-wiring.test.ts).
//
//   R1 A worker that answers the trip with fleet_handoff keeps its note: when the stop returns no handoff, the attempt
//      failure's handoff is { summary, citations: the gate's pinned }, whether or not its ending was seen first.
//      (fleet_escalate is denied while stopping, so only fleet_handoff can answer a trip.)
//   R2 The tree at launch is taken once for the pipeline root and seeded as seen: a no-op edit back at it is no
//      progress (the no-progress backstop is not reset by it).
//   R3 A tree hash that never settles is dropped after TREE_HASH_TIMEOUT_MS (L6: no observation, so the tree reads
//      as unchanged); a call waiting for it is decided then, and one whose signal aborts while it waits is withdrawn (denied, not decided).
//   R4 A router error ending while stopping still reaches the monitor; the outcome is still the one loop failure.
//   R5 A replacement launch of the same attempts row starts its own no-progress backstop (P3; ruled 2026-10-28).

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { JobEvent } from 'external-subagents/core';
import { esaJobDir } from '../../src/esa/handoff-file.ts';
import { TREE_HASH_TIMEOUT_MS } from '../../src/esa/backend.ts';
import { replacementFor } from '../../src/esa/replace.ts';
import type { LaunchSpec } from '../../src/backends/types.ts';
import type { TreeHashFn } from '../../src/watch/loops.ts';
import type { TaskId } from '../../src/domain.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { run } from '../templates/harness-4d.ts';
import { FILE, group, launchTests, plain, rig, settle, type Launched, type Rig } from './backend-rig.ts';

class FakeTree {
  hash = 'H0';
  readonly calls: TaskId[] = [];
  held: Promise<void> | undefined;
  readonly fn: TreeHashFn = async (root: TaskId) => {
    this.calls.push(root);
    if (this.held !== undefined) await this.held;
    return this.hash;
  };
}

async function loopRig(): Promise<{ r: Rig; tree: FakeTree; l: Launched }> {
  const tree = new FakeTree();
  const r = rig({ treeHash: tree.fn });
  const l = await launchTests(r);
  fs.mkdirSync(path.join(esaJobDir(r.p.esaState, l.job), 'sessions', '1'), { recursive: true });
  await settle();
  return { r, tree, l };
}

function holdStop(r: Rig, handoff: string | undefined): { release: () => Promise<void> } {
  let open!: () => void;
  const gate = new Promise<void>((res) => { open = res; });
  r.esa.stop = async (id: string, opts?: { handoff?: 'model' | 'file' }) => {
    r.esa.calls.push({ m: 'stop', id, opts });
    await gate;
    return { job: id, ...(handoff !== undefined ? { handoff } : {}), snapshot: r.esa.snap(id, 'stopped') };
  };
  return { release: async () => { open(); await settle(); } };
}

const failures = (r: Rig, task: TaskId): EngineEvent[] =>
  r.handled.filter((e) => e.kind === 'attempt-failed' && e.task === task).map((e) => plain(e));
const stops = (r: Rig) => r.esa.calls.filter((c) => c.m === 'stop');
const noop = (r: Rig) => ({ path: path.join(r.dirs.worktree, FILE), oldText: 'two', newText: 'two' });
const reasonOf = (v: unknown): string =>
  (typeof v === 'object' && v !== null && (v as { deny?: unknown }).deny === true ? String((v as { reason?: unknown }).reason) : '');

async function tripBySequence(r: Rig, l: Launched): Promise<void> {
  for (let i = 0; i < 3; i++) assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
  await settle();
}

const pinnedOf = (r: Rig, tool: string): unknown => {
  const c = r.gate.checks.filter((x) => x.call.tool === tool).at(-1);
  assert.ok(c?.result?.allow === true, `harness: ${tool} was allowed`);
  return plain((c.result as { pinned?: unknown }).pinned ?? []);
};

describe('review regressions: the wiring', () => {
  it('R1: a fleet_handoff made while stopping is the failure\'s handoff when the stop returns none', async () => {
    const { r, l } = await loopRig();
    const stop = holdStop(r, undefined);
    await tripBySequence(r, l);
    const args = { outcome: 'done', summary: 'The edit changes nothing; stop retrying it.', citations: [group('the edit')] };
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', args), 'allow');
    r.esa.end(l.job, 'done', { ended_by: 'result', result_tool: 'fleet_handoff', result: args });
    await settle();
    await stop.release();
    assert.deepEqual(failures(r, l.task.id), [{ kind: 'attempt-failed', task: l.task.id, failure: 'loop',
      handoff: { summary: args.summary, citations: pinnedOf(r, 'fleet_handoff') } }]);
    assert.deepEqual(plain(r.h.store.attempts.get(l.attemptId)?.handoff), { summary: args.summary, citations: pinnedOf(r, 'fleet_handoff') });
  });

  it('R1: also when the stop returns before the ending is seen', async () => {
    const { r, l } = await loopRig();
    const stop = holdStop(r, undefined);
    await tripBySequence(r, l);
    const args = { outcome: 'gave-up', summary: 'The card asks for a test of a function that does not exist.', citations: [group('the card')] };
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', args), 'allow');
    assert.match(reasonOf(await r.esa.run(l.job, 'fleet_escalate', { reason: 'r', citations: [group('g')] })), /only fleet_handoff/);
    await stop.release();
    assert.deepEqual(failures(r, l.task.id), [{ kind: 'attempt-failed', task: l.task.id, failure: 'loop',
      handoff: { summary: args.summary, citations: pinnedOf(r, 'fleet_handoff') } }]);
  });

  it('R1: the stop\'s own handoff wins when it has one', async () => {
    const { r, l } = await loopRig();
    const stop = holdStop(r, 'the stop note');
    await tripBySequence(r, l);
    assert.equal(await r.esa.run(l.job, 'fleet_handoff', { outcome: 'done', summary: 's', citations: [group('g')] }), 'allow');
    await stop.release();
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { handoff?: unknown }).handoff), ['the stop note']);
  });

  it('R2: the tree at launch is taken for the root and seen: a no-op edit back at it is no progress', async () => {
    const { r, tree, l } = await loopRig();
    assert.deepEqual(tree.calls, [l.task.root], 'one hash at launch');
    const np = r.h.cfg.loops.no_progress_ms;
    const t0 = Date.parse('2026-10-28T11:00:00.000Z');
    const request = (ms: number, k: number) => r.esa.event(l.job, { type: 'model_request', purpose: 'worker', path: '/v1/chat/completions',
      status: 200, started_at: new Date(t0 + k * 1_000_000).toISOString(), duration_ms: ms, ttfb_ms: null });
    request(np / 2, 0);
    assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');   // the tree is still H0: seen at launch
    request(np / 2, 1);
    await settle();
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['loop'], 'past np with no progress');
  });

  it('R3: a hash that never settles is no observation after TREE_HASH_TIMEOUT_MS; the waiting call is decided then', async () => {
    const { r, tree, l } = await loopRig();
    const stop = holdStop(r, 'h');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      for (let i = 0; i < 2; i++) assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
      await settle();
      tree.held = new Promise<void>(() => {});   // git hangs
      assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
      const c = r.esa.call(l.job, 'read', { path: FILE });
      let decided = false;
      void c.verdict.then(() => { decided = true; });
      await settle();
      assert.equal(decided, false, 'waits for the hash');
      mock.timers.tick(TREE_HASH_TIMEOUT_MS);
      await settle();
      assert.match(reasonOf(await c.verdict), /only fleet_handoff/, 'L6: no observation, so the third edit tripped');
      assert.equal(stops(r).length, 1);
    } finally {
      mock.timers.reset();
    }
    await stop.release();
  });

  it('R3: a call whose signal aborts while it waits for the queue is withdrawn', async () => {
    const { r, tree, l } = await loopRig();
    let open!: () => void;
    tree.held = new Promise<void>((res) => { open = res; });
    assert.equal(await r.esa.run(l.job, 'edit', noop(r)), 'allow');
    const c = r.esa.call(l.job, 'read', { path: FILE });
    await settle();
    c.abort.abort();
    assert.match(reasonOf(await c.verdict), /withdrawn/);
    assert.equal(r.gate.checks.filter((x) => x.call.tool === 'read').length, 0, 'never decided by the gate');
    open();
    await settle();
  });

  it('R4: a router error ending while stopping reaches the monitor; one loop failure', async () => {
    const { r, l } = await loopRig();
    const stop = holdStop(r, 'h');
    await tripBySequence(r, l);
    r.esa.end(l.job, 'failed', { ended_by: 'error', error: { class: 'router', message: 'router unreachable' }, handoff: 'h-outage' });
    await settle();
    assert.deepEqual(r.monitor.reports, [{ class: 'router', message: 'router unreachable' }]);
    await stop.release();
    assert.deepEqual(failures(r, l.task.id).map((e) => (e as { failure: string }).failure), ['loop']);
  });

  it('R5: a replacement launch starts its own no-progress backstop', async () => {
    const { r, l } = await loopRig();
    const np = r.h.cfg.loops.no_progress_ms;
    const T = Date.parse('2026-10-28T13:00:00.000Z');
    const request = (job: string, start: number, ms: number) => r.esa.emit('event', { job, session: 1, at: new Date(start + ms).toISOString(),
      type: 'model_request', purpose: 'worker', path: '/v1/chat/completions', status: 200, started_at: new Date(start).toISOString(),
      duration_ms: ms, ttfb_ms: null } as JobEvent);
    request(l.job, T, np - 100);
    await settle();
    r.esa.end(l.job, 'failed', { ended_by: 'error', error: { class: 'router', message: 'router unreachable' }, handoff: 'h-outage' });
    await settle();
    assert.deepEqual(await run(r.h, l.task.id), { attempt: l.spec.attemptN, replacement: true }, 'harness: a replacement claim');
    const f = replacementFor(r.h.store, l.task.id);
    const spec: LaunchSpec = { ...l.spec, task: r.h.store.tasks.get(l.task.id)!, attemptId: f.attemptId, attemptN: f.attemptN,
      replacement: true, ...(f.handoff !== undefined ? { handoff: f.handoff } : {}) };
    const before = r.esa.delegated.length;
    await r.backend.launch(spec);
    const job = r.esa.delegated[before]!.job;
    await settle();
    request(job, T + 1_000_000, 200);
    await settle();
    assert.deepEqual(stops(r), [], '200 since the launch, though np + 100 since the first launch\'s last progress');
    assert.deepEqual(failures(r, l.task.id), []);
    request(job, T + 2_000_000, np - 199);
    await settle();
    assert.deepEqual(stops(r).map((c) => c.id), [job], 'np + 1 since the replacement\'s launch');
  });
});
