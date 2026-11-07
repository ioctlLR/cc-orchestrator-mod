// PipelineRepo (STEP-1-PLAN.md §2.3: "create, get, bumpRound, setLastGate, close,
// setWaitingReapproval"; columns of `pipelines`; DESIGN §4 Record, G21).
//
// Methods chosen (the plan names them only):
//   create(p: { root, template, template_def, account, parent_task?, round_limits,
//               implicit_parent? }): void      -- the root task must exist (FK); state 'open',
//                                                 rounds {test:0,review:0,qa:0}, created_at now
//   get(root): PipelineRow | undefined          -- JSON columns parsed; implicit_parent and
//                                                 waiting_reapproval as booleans
//   bumpRound(root, name: RoundName): number    -- the new count for that round
//   setLastGate(root, commit: string): void
//   setWaitingReapproval(root, on: boolean): void
//   close(root, state: 'closed' | 'cancelled'): void   -- sets closed_at; throws unless open
//   open(account?): PipelineRow[]               -- open pipelines, by root ascending
// Pinned: closing a pipeline that is not open throws (a pipeline closes once).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedRootTask } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

const LIMITS = { test: 3, review: 3, qa: 2 };

function makePipeline(account = 'owner', extra: { parent_task?: TaskId; implicit_parent?: boolean } = {}): TaskId {
  const root = seedRootTask(store);
  store.pipelines.create({
    root, template: 'software', template_def: { name: 'software', nodes: [] }, account,
    round_limits: LIMITS, ...extra,
  });
  return root;
}

describe('pipelines', () => {
  it('create then get round-trips the row with defaults', () => {
    clock.advance(10);
    const parent = seedRootTask(store);
    const root = makePipeline('second', { parent_task: parent, implicit_parent: true });
    const p = store.pipelines.get(root);
    assert.ok(p);
    assert.equal(p.root, root);
    assert.equal(p.template, 'software');
    assert.deepEqual(p.template_def, { name: 'software', nodes: [] });
    assert.equal(p.account, 'second');
    assert.equal(p.parent_task, parent);
    assert.equal(p.state, 'open');
    assert.deepEqual(p.rounds, { test: 0, review: 0, qa: 0 });
    assert.deepEqual(p.round_limits, LIMITS);
    assert.equal(p.last_gate_commit, null);
    assert.equal(p.implicit_parent, true);
    assert.equal(p.waiting_reapproval, false);
    assert.equal(p.created_at, T0 + 10);
    assert.equal(p.closed_at, null);
    assert.equal(store.pipelines.get(9999), undefined);
  });

  it('4b: created_session is stored as given, and a child pipeline with none takes its parent pipeline\'s', () => {
    const createdSession = (root: TaskId): unknown =>
      (store.db.prepare('SELECT created_session AS s FROM pipelines WHERE root = ?').get(root) as { s: unknown }).s;
    const top = seedRootTask(store);
    store.pipelines.create({ root: top, template: 'spec', template_def: {}, account: 'owner', round_limits: LIMITS, created_session: 'sess-A' });
    const child = makePipeline('owner', { parent_task: top });
    const plain = makePipeline();
    assert.equal(createdSession(top), 'sess-A');
    assert.equal(createdSession(child), 'sess-A');
    assert.equal(createdSession(plain), null);
    assert.equal(createdSession(makePipeline('owner', { parent_task: plain })), null);
  });

  it('create and its root task can be written in one transaction (root is its own root)', () => {
    const root = store.tx(() => {
      const r = seedRootTask(store, { template: 'spec' });
      store.pipelines.create({ root: r, template: 'spec', template_def: {}, account: 'owner', round_limits: LIMITS });
      return r;
    });
    assert.equal(store.pipelines.get(root)?.state, 'open');
  });

  it('bumpRound counts one round at a time and returns the new count', () => {
    const root = makePipeline();
    assert.equal(store.pipelines.bumpRound(root, 'test'), 1);
    assert.equal(store.pipelines.bumpRound(root, 'test'), 2);
    assert.equal(store.pipelines.bumpRound(root, 'qa'), 1);
    assert.deepEqual(store.pipelines.get(root)?.rounds, { test: 2, review: 0, qa: 1 });
  });

  it('resetRounds sets every counter back to 0 and keeps the limits; unknown pipeline throws', () => {
    const root = makePipeline();
    store.pipelines.bumpRound(root, 'test');
    store.pipelines.bumpRound(root, 'review');
    store.pipelines.resetRounds(root);
    assert.deepEqual(store.pipelines.get(root)?.rounds, { test: 0, review: 0, qa: 0 });
    assert.deepEqual(store.pipelines.get(root)?.round_limits, LIMITS);
    assert.throws(() => store.pipelines.resetRounds(4242));
  });

  it('setLastGate records the gate commit', () => {
    const root = makePipeline();
    store.pipelines.setLastGate(root, 'abc123');
    assert.equal(store.pipelines.get(root)?.last_gate_commit, 'abc123');
  });

  it('setWaitingReapproval sets and clears the flag (G21)', () => {
    const root = makePipeline();
    store.pipelines.setWaitingReapproval(root, true);
    assert.equal(store.pipelines.get(root)?.waiting_reapproval, true);
    store.pipelines.setWaitingReapproval(root, false);
    assert.equal(store.pipelines.get(root)?.waiting_reapproval, false);
  });

  it('close sets the state and closed_at once; closing again throws', () => {
    const a = makePipeline();
    const b = makePipeline();
    clock.advance(500);
    store.pipelines.close(a, 'closed');
    store.pipelines.close(b, 'cancelled');
    assert.equal(store.pipelines.get(a)?.state, 'closed');
    assert.equal(store.pipelines.get(a)?.closed_at, T0 + 500);
    assert.equal(store.pipelines.get(b)?.state, 'cancelled');
    assert.throws(() => store.pipelines.close(a, 'cancelled'));
    assert.equal(store.pipelines.get(a)?.state, 'closed');
  });

  it('setLastGate and setWaitingReapproval throw on an unknown pipeline', () => {
    assert.throws(() => store.pipelines.setLastGate(999, 'abc'), /unknown pipeline/);
    assert.throws(() => store.pipelines.setWaitingReapproval(999, true), /unknown pipeline/);
  });

  it('open lists open pipelines, optionally for one account', () => {
    const a = makePipeline('owner');
    const b = makePipeline('second');
    const c = makePipeline('owner');
    store.pipelines.close(c, 'closed');
    assert.deepEqual(store.pipelines.open().map((p: { root: TaskId }) => p.root), [a, b]);
    assert.deepEqual(store.pipelines.open('owner').map((p: { root: TaskId }) => p.root), [a]);
  });
});

describe('pipelines.byParentTask', () => {
  it('lists the pipelines spawned from one task, by root', () => {
    const spawn = seedRootTask(store);
    const a = makePipeline('owner', { parent_task: spawn });
    const b = makePipeline('second', { parent_task: spawn });
    makePipeline('owner', { parent_task: seedRootTask(store) });
    makePipeline();
    store.pipelines.close(a, 'cancelled');
    assert.deepEqual(store.pipelines.byParentTask(spawn).map((p) => [p.root, p.state]), [[a, 'cancelled'], [b, 'open']]);
    assert.deepEqual(store.pipelines.byParentTask(9999), []);
  });
});
