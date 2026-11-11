// TaskRepo (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §4 Record and States, §5 ordering).
//
// Not tested here: setState refusing an illegal transition. The transition table lives in
// src/templates/states.ts (sub-item 4b); 4b's tests cover the refusal. Fixtures therefore set
// non-queued states through insert's `state`, never through a chain of setState calls.
//
// Pinned (the plan is silent; simplest rule):
// - insert appends a first task_events row (from null → the initial state, reason null), so
//   events() shows a task's whole history; `from: TaskState | null` in §2.3 is that row.
// - setState sets state, state_reason (= reason, or null) and updated_at (clock.now()), and
//   appends one task_events row at clock.now(). On an unknown id it throws.
// - update sets updated_at too, and refuses a patch that carries `state` (setState is the only
//   way to change state, so every change has an event).
// - NewTask requires max_attempts (no store default; the engine fills it from policy.json, plan §3
//   4c) and budget_active_ms, which is null unless fleet_assign or create_task gave active_ms (G326);
//   insert stores what it is given.
// - readyCandidates: a `queued` task is a candidate when no dep is still open, i.e. every dep is
//   in TERMINAL (done, failed, cancelled; G20 makes a cancelled dep dep-failed like a failed
//   one), and the pipeline of its own root does not have waiting_reapproval. So deps [failed,
//   running] is not yet a candidate: it waits for the running dep. The engine (4b) tells done
//   from failed deps via deps(); the row carries no marker. A dep in any other state (running,
//   dep-failed, escalated, parked, ...) keeps it out. A task whose root has no pipelines row is
//   not held. Only the task's own pipeline's flag counts (G21: the engine sets the flag on each
//   unintegrated card pipeline; an ancestor's flag does not cascade). Order unspecified.
// - ready(): state ready, priority DESC, created_at ASC, then id ASC.
// - byRoot(root) includes the root container itself; ordered by seq, then id.
// - deps(), dependents(), children() return ids ascending. addDeps of an existing edge is a
//   no-op; a refused addDeps (cycle) writes nothing. insert(t, deps) records the deps.
// - children(root): the roots of pipelines whose parent_task is a task of root's pipeline.
// - countByState(account, finishedSince?): per state, the node tasks (never an '@root' container,
//   nor a spawn or join step, 2026-11-11) of the account's pipelines; with finishedSince, only those of an open pipeline or updated at or
//   after it. States with no task are absent.
// - changesSince(account, since): task_events with at > since (strict) of tasks whose root's
//   pipeline belongs to that account, ordered by at, then event id; insert events included.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, seedTask, sorted } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

const ids = (rows: { id: TaskId }[]): TaskId[] => rows.map((r) => r.id);

describe('tasks.insert and get', () => {
  it('round-trips a task: fn from the function column, JSON columns parsed, booleans, times from the clock', () => {
    const root = seedPipeline(store);
    clock.advance(1000);
    const id = store.tasks.insert({
      template: 'software', node: 'tests', fn: 'produce', root, seq: 2, priority: 5,
      performer: { kind: 'agent', type: 'tester' }, agent_type: 'tester', max_attempts: 3,
      budget_active_ms: 1_200_000, in_artifacts: ['card', 'facts'], trigger: { kind: 'forward', from: 'facts' },
      carry_snapshot: true, created_by: 'fleetd',
    });
    const t = store.tasks.get(id);
    assert.ok(t);
    assert.equal(t.id, id);
    assert.equal(t.root, root);
    assert.equal(t.template, 'software');
    assert.equal(t.node, 'tests');
    assert.equal(t.fn, 'produce');
    assert.equal(t.seq, 2);
    assert.equal(t.priority, 5);
    assert.deepEqual(t.performer, { kind: 'agent', type: 'tester' });
    assert.equal(t.agent_type, 'tester');
    assert.equal(t.state, 'queued');
    assert.equal(t.state_reason, null);
    assert.deepEqual(t.trigger, { kind: 'forward', from: 'facts' });
    assert.equal(t.attempt, 0);
    assert.equal(t.failed_attempts, 0);
    assert.equal(t.max_attempts, 3);
    assert.equal(t.budget_active_ms, 1_200_000);
    assert.deepEqual(t.in_artifacts, ['card', 'facts']);
    assert.deepEqual(t.out_artifacts, []);
    assert.equal(t.carry_snapshot, true);
    assert.equal(t.created_by, 'fleetd');
    assert.equal(t.created_at, T0 + 1000);
    assert.equal(t.updated_at, T0 + 1000);
  });

  it('defaults: state queued, seq and priority 0, nulls, empty artifact lists, carry_snapshot false', () => {
    const root = seedPipeline(store);
    const id = store.tasks.insert({ template: 'software', node: 'n', root, created_by: 'test',
      max_attempts: 2, budget_active_ms: 2_700_000 });
    const t = store.tasks.get(id);
    assert.ok(t);
    assert.equal(t.state, 'queued');
    assert.equal(t.seq, 0);
    assert.equal(t.priority, 0);
    assert.equal(t.fn, null);
    assert.equal(t.performer, null);
    assert.equal(t.parent, null);
    assert.deepEqual(t.in_artifacts, []);
    assert.deepEqual(t.out_artifacts, []);
    assert.equal(t.carry_snapshot, false);
  });

  it('a task inserted without root is its own root (the @root container, G5)', () => {
    const id = store.tasks.insert({ template: 'spec', node: '@root', state: 'running', created_by: 'test',
      max_attempts: 2, budget_active_ms: 2_700_000 });
    const t = store.tasks.get(id);
    assert.ok(t);
    assert.equal(t.root, id);
    assert.equal(t.state, 'running');
  });

  it('get of an unknown id is undefined', () => {
    assert.equal(store.tasks.get(999), undefined);
  });
});

describe('tasks.setState and events', () => {
  it('setState appends a task_events row with from, to and reason, and updates updated_at', () => {
    const root = seedPipeline(store);
    const id = seedTask(store, root);
    clock.advance(500);
    store.tasks.setState(id, 'ready', 'deps done');
    clock.advance(500);
    store.tasks.setState(id, 'assigned');

    const t = store.tasks.get(id);
    assert.ok(t);
    assert.equal(t.state, 'assigned');
    assert.equal(t.state_reason, null);
    assert.equal(t.updated_at, T0 + 1000);
    assert.equal(t.created_at, T0);

    assert.deepEqual(store.tasks.events(id), [
      { at: T0, from: null, to: 'queued', reason: null },
      { at: T0 + 500, from: 'queued', to: 'ready', reason: 'deps done' },
      { at: T0 + 1000, from: 'ready', to: 'assigned', reason: null },
    ]);
  });

  it('setState keeps the reason on the row', () => {
    const root = seedPipeline(store);
    const id = seedTask(store, root, { state: 'running' });
    store.tasks.setState(id, 'needs-input', 'question 3');
    assert.equal(store.tasks.get(id)?.state_reason, 'question 3');
  });

  it('setState on an unknown task throws', () => {
    assert.throws(() => store.tasks.setState(999, 'ready'));
  });

  // Illegal transitions (e.g. done → running) are refused by 4b's table (src/templates/states.ts);
  // that refusal is tested in 4b, not here.
});

describe('tasks.update', () => {
  it('patches fields and moves updated_at', () => {
    const root = seedPipeline(store);
    const id = seedTask(store, root);
    clock.advance(2000);
    store.tasks.update(id, { worktree: '/w/1', branch: 'fleet/1', out_artifacts: ['tests'], handoff: { note: 'x' }, attempt: 1 });
    const t = store.tasks.get(id);
    assert.ok(t);
    assert.equal(t.worktree, '/w/1');
    assert.equal(t.branch, 'fleet/1');
    assert.deepEqual(t.out_artifacts, ['tests']);
    assert.deepEqual(t.handoff, { note: 'x' });
    assert.equal(t.attempt, 1);
    assert.equal(t.updated_at, T0 + 2000);
    assert.equal(t.state, 'queued');
  });

  it('refuses a patch that changes state (setState is the only way)', () => {
    const root = seedPipeline(store);
    const id = seedTask(store, root);
    assert.throws(() => store.tasks.update(id, { state: 'done' }));
    assert.equal(store.tasks.get(id)?.state, 'queued');
  });
});

describe('tasks deps (DAG, §4 Record)', () => {
  it('insert with deps records them; deps and dependents read both ways', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root, { state: 'done' });
    const b = seedTask(store, root, { state: 'done' });
    const c = seedTask(store, root, { deps: [b, a] });
    assert.deepEqual(store.tasks.deps(c), sorted([a, b]));
    assert.deepEqual(store.tasks.dependents(a), [c]);
    assert.deepEqual(store.tasks.deps(a), []);
  });

  it('addDeps adds edges; an existing edge is a no-op', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root);
    const b = seedTask(store, root);
    const c = seedTask(store, root);
    store.tasks.addDeps(c, [a]);
    store.tasks.addDeps(c, [a, b]);
    assert.deepEqual(store.tasks.deps(c), sorted([a, b]));
  });

  it('addDeps refuses a self-dependency', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root);
    assert.throws(() => store.tasks.addDeps(a, [a]), /cycle/i);
    assert.deepEqual(store.tasks.deps(a), []);
  });

  it('addDeps refuses a direct cycle', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root);
    const b = seedTask(store, root, { deps: [a] });
    assert.throws(() => store.tasks.addDeps(a, [b]), /cycle/i);
    assert.deepEqual(store.tasks.deps(a), []);
  });

  it('addDeps refuses a transitive cycle and writes none of the batch', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root);
    const b = seedTask(store, root, { deps: [a] });
    const c = seedTask(store, root, { deps: [b] });
    const d = seedTask(store, root);
    // a → d is fine on its own, a → c closes a → c → b → a; the whole call is refused.
    assert.throws(() => store.tasks.addDeps(a, [d, c]), /cycle/i);
    assert.deepEqual(store.tasks.deps(a), []);
    assert.deepEqual(store.tasks.dependents(d), []);
  });
});

describe('tasks.readyCandidates', () => {
  it('returns a queued task whose deps are all done, and one with no deps', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root, { state: 'done' });
    const b = seedTask(store, root, { state: 'done' });
    const c = seedTask(store, root, { deps: [a, b] });
    const free = seedTask(store, root);
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), sorted([c, free]));
  });

  it('does not return a queued task with a dep still running', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root, { state: 'done' });
    const b = seedTask(store, root, { state: 'running' });
    seedTask(store, root, { deps: [a, b] });
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), []);
  });

  it('does not return a queued task whose dep is not terminal (dep-failed, parked, escalated, queued)', () => {
    const root = seedPipeline(store);
    for (const s of ['dep-failed', 'needs-input', 'needs-approval', 'escalated', 'ready', 'assigned'] as const) {
      const dep = seedTask(store, root, { state: s });
      seedTask(store, root, { deps: [dep] });
    }
    const q = seedTask(store, root);           // itself a candidate (no deps)
    seedTask(store, root, { deps: [q] });      // depends on a queued task: not a candidate
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), [q]);
  });

  it('returns a queued task with a failed dep, for the engine to make dep-failed (4b decides)', () => {
    const root = seedPipeline(store);
    const a = seedTask(store, root, { state: 'done' });
    const f = seedTask(store, root, { state: 'failed' });
    const c = seedTask(store, root, { deps: [a, f] });
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), [c]);
  });

  it('does not yet return a queued task with one dep failed and another still running', () => {
    const root = seedPipeline(store);
    const f = seedTask(store, root, { state: 'failed' });
    const r = seedTask(store, root, { state: 'running' });
    seedTask(store, root, { deps: [f, r] });
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), []);
  });

  it('returns a queued task with a cancelled dep (G20)', () => {
    const root = seedPipeline(store);
    const x = seedTask(store, root, { state: 'cancelled' });
    const c = seedTask(store, root, { deps: [x] });
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), [c]);
  });

  it('returns only queued tasks', () => {
    const root = seedPipeline(store);
    for (const s of ['ready', 'assigned', 'running', 'done', 'failed', 'dep-failed', 'needs-input',
      'needs-approval', 'escalated', 'cancelled'] as const) seedTask(store, root, { state: s });
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), []);
  });

  it('holds the queued tasks of a pipeline waiting for re-approval (G21), and releases them when cleared', () => {
    const held = seedPipeline(store, { waiting_reapproval: true });
    const free = seedPipeline(store);
    const h = seedTask(store, held);
    const f = seedTask(store, free);
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), [f]);

    store.db.prepare('UPDATE pipelines SET waiting_reapproval = 0 WHERE root = ?').run(held);
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), sorted([h, f]));
  });

  it('only the task\'s own pipeline\'s flag counts: a child pipeline of a waiting pipeline is not held', () => {
    const spec = seedPipeline(store, { template: 'spec', waiting_reapproval: true });
    const spawn = seedTask(store, spec, { fn: 'spawn', state: 'running' });
    const card = seedPipeline(store, { parent_task: spawn });
    const t = seedTask(store, card);
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), [t]);
  });

  it('a task whose root has no pipelines row is not held', () => {
    const root = store.tasks.insert({ template: 'software', node: '@root', state: 'running', created_by: 'test',
      max_attempts: 2, budget_active_ms: 2_700_000 });
    const t = seedTask(store, root);
    assert.deepEqual(sorted(ids(store.tasks.readyCandidates())), [t]);
  });
});

describe('tasks.ready (§5 priority then age; G30)', () => {
  it('orders ready tasks by priority DESC, then created_at ASC, then id', () => {
    const root = seedPipeline(store);
    const lowOld = seedTask(store, root, { state: 'ready', priority: 0 });
    clock.advance(10);
    const highNew = seedTask(store, root, { state: 'ready', priority: 2 });
    clock.advance(10);
    const lowNew = seedTask(store, root, { state: 'ready', priority: 0 });
    const lowNewTwin = seedTask(store, root, { state: 'ready', priority: 0 });   // same created_at
    clock.advance(10);
    const highNewer = seedTask(store, root, { state: 'ready', priority: 2 });
    const negative = seedTask(store, root, { state: 'ready', priority: -1 });
    seedTask(store, root, { state: 'queued', priority: 9 });
    seedTask(store, root, { state: 'running', priority: 9 });

    assert.deepEqual(ids(store.tasks.ready()), [highNew, highNewer, lowOld, lowNew, lowNewTwin, negative]);
  });

  it('within a priority, age wins over id: a later id with an earlier created_at comes first', () => {
    const root = seedPipeline(store);
    clock.advance(100);
    const first = seedTask(store, root, { state: 'ready', priority: 1 });
    const second = seedTask(store, root, { state: 'ready', priority: 1 });
    store.db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(T0, second);   // older than first
    assert.ok(second > first);
    assert.deepEqual(ids(store.tasks.ready()), [second, first]);
  });
});

describe('tasks.byRoot, children', () => {
  it('byRoot returns the pipeline\'s tasks, root container included, ordered by seq then id', () => {
    const root = seedPipeline(store);
    const other = seedPipeline(store);
    const s2 = seedTask(store, root, { seq: 2 });
    const s1 = seedTask(store, root, { seq: 1 });
    const s2b = seedTask(store, root, { seq: 2 });
    seedTask(store, other, { seq: 1 });
    assert.deepEqual(ids(store.tasks.byRoot(root)), [root, s1, s2, s2b]);
  });

  it('children returns the roots of pipelines spawned from a task of this pipeline', () => {
    const spec = seedPipeline(store, { template: 'spec' });
    const spawn = seedTask(store, spec, { fn: 'spawn', state: 'running' });
    const card1 = seedPipeline(store, { parent_task: spawn });
    const card2 = seedPipeline(store, { parent_task: spawn });
    const elsewhere = seedPipeline(store);
    seedPipeline(store, { parent_task: seedTask(store, elsewhere, { fn: 'spawn' }) });
    assert.deepEqual(store.tasks.children(spec), sorted([card1, card2]));
    assert.deepEqual(store.tasks.children(card1), []);
  });
});

describe('tasks.changesSince (digests)', () => {
  it('returns the account\'s state changes after `since`, in time order', () => {
    const mine = seedPipeline(store, { account: 'owner' });
    const theirs = seedPipeline(store, { account: 'second' });
    const a = seedTask(store, mine);
    const b = seedTask(store, mine, { state: 'running' });
    const x = seedTask(store, theirs);
    clock.advance(100);
    const since = clock.now();
    store.tasks.setState(a, 'ready');          // at since: not after it
    clock.advance(1);
    store.tasks.setState(b, 'done');
    store.tasks.setState(x, 'ready');
    clock.advance(1);
    store.tasks.setState(a, 'assigned');

    assert.deepEqual(store.tasks.changesSince('owner', since), [
      { task: b, to: 'done', at: since + 1 },
      { task: a, to: 'assigned', at: since + 2 },
    ]);
    assert.deepEqual(store.tasks.changesSince('second', since), [{ task: x, to: 'ready', at: since + 1 }]);
    assert.deepEqual(store.tasks.changesSince('nobody', 0), []);
  });

  it('includes the insert event of a task created after `since`', () => {
    const mine = seedPipeline(store, { account: 'owner' });
    const since = clock.now();
    clock.advance(5);
    const t = seedTask(store, mine);
    clock.advance(5);
    store.tasks.setState(t, 'ready');
    assert.deepEqual(store.tasks.changesSince('owner', since), [
      { task: t, to: 'queued', at: since + 5 },
      { task: t, to: 'ready', at: since + 10 },
    ]);
  });
});

describe('tasks.nextSeq, inState, insert reason', () => {
  it('nextSeq is 1 + the highest seq in the pipeline (1 with only the root)', () => {
    const root = seedPipeline(store);
    const other = seedPipeline(store);
    assert.equal(store.tasks.nextSeq(root), 1);
    seedTask(store, root, { seq: 4 });
    seedTask(store, root, { seq: 2 });
    seedTask(store, other, { seq: 9 });
    assert.equal(store.tasks.nextSeq(root), 5);
  });

  it('inState lists tasks in a state, optionally of one function, by id', () => {
    const root = seedPipeline(store);
    const j1 = seedTask(store, root, { fn: 'join', state: 'running' });
    const p = seedTask(store, root, { fn: 'produce', state: 'running' });
    seedTask(store, root, { fn: 'join', state: 'queued' });
    const j2 = seedTask(store, root, { fn: 'join', state: 'running' });
    assert.deepEqual(ids(store.tasks.inState('running', 'join')), [j1, j2]);
    assert.deepEqual(ids(store.tasks.inState('running')), sorted([root, j1, p, j2]));
  });

  it('insert\'s reason is the state_reason and the first event\'s reason', () => {
    const root = seedPipeline(store);
    const id = store.tasks.insert({
      template: 'software', node: 'n', root, state: 'done', reason: 'created done', max_attempts: 2,
      budget_active_ms: 1, created_by: 'test',
    });
    assert.equal(store.tasks.get(id)?.state_reason, 'created done');
    assert.deepEqual(store.tasks.events(id), [{ at: T0, from: null, to: 'done', reason: 'created done' }]);
  });
});

describe('tasks.countByState', () => {
  it("counts the account's node tasks per state, never an @root container nor a spawn or join step", () => {
    const mine = seedPipeline(store, { account: 'owner' });
    const theirs = seedPipeline(store, { account: 'second' });
    seedTask(store, mine, { state: 'running' });
    seedTask(store, mine, { state: 'running' });
    seedTask(store, mine, { state: 'queued' });
    seedTask(store, theirs, { state: 'running' });
    seedTask(store, mine, { state: 'running', fn: 'join' });
    seedTask(store, mine, { state: 'done', fn: 'spawn' });
    assert.deepEqual(store.tasks.countByState('owner'), { running: 2, queued: 1 });
    assert.deepEqual(store.tasks.countByState('second'), { running: 1 });
    assert.deepEqual(store.tasks.countByState('nobody'), {});
  });

  it('with finishedSince, a closed pipeline keeps only tasks updated at or after it; an open one keeps all', () => {
    const open = seedPipeline(store, { account: 'owner' });
    const closed = seedPipeline(store, { account: 'owner' });
    seedTask(store, open, { state: 'done' });
    const old = seedTask(store, closed, { state: 'done' });
    clock.advance(100);
    const since = clock.now();
    const fresh = seedTask(store, closed, { state: 'running' });
    store.tasks.setState(fresh, 'done');
    store.pipelines.close(closed, 'closed');
    assert.ok(store.tasks.get(old)!.updated_at < since);
    assert.deepEqual(store.tasks.countByState('owner'), { done: 3 });
    assert.deepEqual(store.tasks.countByState('owner', since), { done: 2 });
  });
});
