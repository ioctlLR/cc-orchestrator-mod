// Task state machine and DAG promotion (STEP-1-PLAN.md §3 4b, §2.3 TaskRepo.setState, §2.4
// TemplateEngine.promote/claim, §7 G20, G29; DESIGN.md §0 attempt and park, §4 States).
//
// Seam (src/templates/states.ts, written by the implementer):
//
//   export const TRANSITIONS: ReadonlyMap<TaskState, ReadonlySet<TaskState>>;
//       -- an entry for every TaskState; done and cancelled map to an empty set
//   export function canTransition(from: TaskState, to: TaskState): boolean;     // TRANSITIONS only
//   export function assertTransition(from: TaskState, to: TaskState,
//       task?: { failed_attempts: number; max_attempts: number }): void;
//       -- throws an Error whose message names both states when !canTransition(from, to);
//          with `task`, also throws for failed → queued when failed_attempts >= max_attempts
//   export function promote(store: Store): TaskId[];
//   export function claim(store: Store, task: TaskId): { attempt: number; replacement: boolean };
//   export function cancel(store: Store, task: TaskId, reason?: string):
//       { changed: true } | { changed: false; reason: string };
//
// promote and claim are plain functions over the Store; 4c's TemplateEngine.promote()/claim()
// delegate to them. `cancel` is added to §2.4's list (implementers may add): it is where
// "cancel of a terminal task is a no-op with a reason" lives, so setState can stay strict.
//
// Wiring (the implementer of src/store/tasks.ts does this): TaskRepo.setState(id, to, reason)
// reads the row and calls assertTransition(row.state, to, row) before writing anything, so a
// refused transition leaves state, state_reason, updated_at and task_events untouched.
// states.ts imports only types from src/store/* (`import type`) and values from domain.ts, so
// tasks.ts → states.ts is not a runtime import cycle.
//
// Pinned (the plan is silent; simplest rule):
// - The table is 4b's bullet exactly. Self-transitions (x → x) are refused. failed is TERMINAL
//   yet has failed → queued (DESIGN §4 States: a failed attempt under max_attempts returns the
//   task to queued); the max_attempts gate needs the row, so canTransition allows it and
//   assertTransition with a task (as setState passes) refuses it at the limit. The engine (4d)
//   bumps failed_attempts before it requeues.
// - setState of a terminal task to cancelled throws like any illegal pair; cancel() is the
//   no-op path: a TERMINAL task returns { changed: false, reason } (reason names its state) and
//   writes nothing; any other state is setState(id, 'cancelled', reason). cancel touches one
//   task only (a pipeline's cascade is 4c's).
// - promote(store), in one store.tx: for each tasks.readyCandidates() row, if any dep is failed
//   or cancelled → dep-failed (G20) with a state_reason naming that dep's id; else (every dep
//   done) → ready. Returns only the ids newly ready (order unspecified; tests sort).
// - claim(store, id), in one store.tx: the task must be ready (else it throws, via the table).
//   If the task has an attempts row still `running` (an outage or a restart requeued it, G29:
//   the attempt was never ended), it returns { attempt: that row's n, replacement: true };
//   otherwise { attempt: 1 + the highest n in attempts (0 if none), replacement: false }. It
//   sets tasks.attempt to that n and moves ready → assigned. claim never writes `attempts`: it
//   has no endpoint, model or account; the runner (step 2) calls attempts.start for a fresh
//   attempt (whose n then equals claim's) and attempts.addSession for a replacement.
// - Nothing in states.ts arms a timer: a parked task has no timeout (DESIGN §4 States, §6).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, sorted } from '../helpers/store.ts';
import { TASK_STATES, TERMINAL } from '../../src/domain.ts';
import type { TaskId, TaskState } from '../../src/domain.ts';
import type { Store } from '../../src/store/store.ts';
import {
  RETRYABLE_STATES, TRANSITIONS, canTransition, assertTransition, promote, claim, cancel,
} from '../../src/templates/states.ts';

// 4b's legal table, written out here (not derived from TRANSITIONS).
const LEGAL: Record<TaskState, readonly TaskState[]> = {
  'queued': ['ready', 'dep-failed', 'cancelled'],
  'ready': ['assigned', 'cancelled'],
  'assigned': ['running', 'queued', 'cancelled'],
  'running': ['done', 'failed', 'needs-input', 'needs-approval', 'escalated', 'cancelled', 'queued'],
  'needs-input': ['running', 'cancelled'],
  'needs-approval': ['running', 'cancelled'],
  'escalated': ['cancelled', 'queued'],
  'dep-failed': ['queued', 'escalated', 'cancelled'],
  'failed': ['queued'],
  'done': [],
  'cancelled': [],
};
const legal = (from: TaskState, to: TaskState): boolean => LEGAL[from].includes(to);

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

/** A node task inserted directly in `state` (tasks.insert takes an initial state). */
function task(root: TaskId, state: TaskState = 'queued', deps?: TaskId[], max_attempts = 2): TaskId {
  return store.tasks.insert({
    template: 'software', node: 'n', fn: 'produce', root, state,
    max_attempts, budget_active_ms: 45 * 60_000, created_by: 'test',
  }, deps);
}

function stateOf(id: TaskId): TaskState | undefined {
  return store.tasks.get(id)?.state;
}

function beginAttempt(id: TaskId): number {
  return store.attempts.start({
    task: id, endpoint: 'llama-router', model: 'flash-next', account: 'owner',
    agent_type_def: { name: 'tester', profile: 'code' }, template_def: { name: 'software' },
  });
}

describe('RETRYABLE_STATES', () => {
  it('is the states a retry requeues: failed, escalated, dep-failed (not assigned or running, which requeue by outage)', () => {
    assert.deepEqual([...RETRYABLE_STATES].sort(), ['dep-failed', 'escalated', 'failed']);
  });
});

describe('TRANSITIONS table (§4 States, 4b)', () => {
  it('has an entry for every state; done and cancelled accept nothing', () => {
    for (const s of TASK_STATES) assert.ok(TRANSITIONS.get(s), `no entry for ${s}`);
    assert.equal(TRANSITIONS.size, TASK_STATES.length);
    assert.equal(TRANSITIONS.get('done')?.size, 0);
    assert.equal(TRANSITIONS.get('cancelled')?.size, 0);
  });

  it('failed, though terminal, has exactly failed → queued (a retry under max_attempts)', () => {
    assert.ok(TERMINAL.has('failed'));
    assert.deepEqual([...(TRANSITIONS.get('failed') ?? [])], ['queued']);
  });

  it('refuses every self-transition', () => {
    for (const s of TASK_STATES) assert.equal(canTransition(s, s), false, `${s} → ${s}`);
  });

  for (const from of TASK_STATES) {
    for (const to of TASK_STATES) {
      const ok = legal(from, to);
      it(`${from} → ${to}: ${ok ? 'allowed' : 'refused'}`, () => {
        assert.equal(canTransition(from, to), ok);
        assert.equal(TRANSITIONS.get(from)?.has(to), ok);
        if (ok) {
          assert.doesNotThrow(() => assertTransition(from, to));
        } else {
          assert.throws(() => assertTransition(from, to), (e: unknown) => {
            assert.ok(e instanceof Error);
            assert.ok(e.message.includes(from), `message names ${from}: ${e.message}`);
            assert.ok(e.message.includes(to), `message names ${to}: ${e.message}`);
            return true;
          });
        }
      });
    }
  }
});

describe('assertTransition with the task: failed → queued only under max_attempts', () => {
  it('allows the retry while failed_attempts < max_attempts and refuses it at the limit', () => {
    assert.doesNotThrow(() => assertTransition('failed', 'queued', { failed_attempts: 1, max_attempts: 2 }));
    assert.throws(() => assertTransition('failed', 'queued', { failed_attempts: 2, max_attempts: 2 }));
    assert.throws(() => assertTransition('failed', 'queued', { failed_attempts: 3, max_attempts: 2 }));
  });

  it('the attempt count does not loosen any other pair', () => {
    assert.throws(() => assertTransition('done', 'queued', { failed_attempts: 0, max_attempts: 2 }));
    assert.doesNotThrow(() => assertTransition('running', 'queued', { failed_attempts: 5, max_attempts: 2 }));
  });
});

describe('TaskRepo.setState uses the table', () => {
  it('every (from, to) pair through the store: legal ones write, illegal ones throw and write nothing', () => {
    const root = seedPipeline(store);
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) {
        const id = task(root, from);
        const before = store.tasks.events(id).length;
        if (legal(from, to)) {
          store.tasks.setState(id, to, 'r');
          assert.equal(stateOf(id), to, `${from} → ${to}`);
          assert.equal(store.tasks.events(id).length, before + 1, `${from} → ${to} event`);
        } else {
          assert.throws(() => store.tasks.setState(id, to, 'r'), `${from} → ${to} should throw`);
          assert.equal(stateOf(id), from, `${from} → ${to} left state`);
          assert.equal(store.tasks.events(id).length, before, `${from} → ${to} wrote an event`);
        }
      }
    }
  });

  it('a refused transition leaves state_reason and updated_at as they were', () => {
    const root = seedPipeline(store);
    const id = task(root, 'running');
    store.tasks.setState(id, 'done', 'handoff done');
    clock.advance(1000);
    assert.throws(() => store.tasks.setState(id, 'running', 'again'), /done/);
    const t = store.tasks.get(id);
    assert.ok(t);
    assert.equal(t.state, 'done');
    assert.equal(t.state_reason, 'handoff done');
    assert.equal(t.updated_at, T0);
  });

  it('failed → queued is refused once failed_attempts reaches max_attempts', () => {
    const root = seedPipeline(store);
    const under = task(root, 'failed', undefined, 2);
    store.tasks.update(under, { failed_attempts: 1 });
    store.tasks.setState(under, 'queued', 'retry');
    assert.equal(stateOf(under), 'queued');

    const at = task(root, 'failed', undefined, 2);
    store.tasks.update(at, { failed_attempts: 2 });
    const before = store.tasks.events(at).length;
    assert.throws(() => store.tasks.setState(at, 'queued', 'retry'));
    assert.equal(stateOf(at), 'failed');
    assert.equal(store.tasks.events(at).length, before);
  });
});

describe('cancel: terminal tasks are never changed, and cancelling one is not an error', () => {
  for (const s of ['done', 'failed', 'cancelled'] as const) {
    it(`cancel of a ${s} task is a no-op with a reason`, () => {
      const root = seedPipeline(store);
      const id = task(root, s);
      clock.advance(1000);
      const before = store.tasks.get(id);
      const events = store.tasks.events(id).length;
      const r = cancel(store, id, '/fleet cancel');
      assert.equal(r.changed, false);
      assert.ok(!r.changed && typeof r.reason === 'string' && r.reason.includes(s), `reason names ${s}`);
      const after = store.tasks.get(id);
      assert.ok(before && after);
      assert.equal(after.state, s);
      assert.equal(after.state_reason, before.state_reason);
      assert.equal(after.updated_at, before.updated_at);
      assert.equal(store.tasks.events(id).length, events);
    });
  }

  for (const s of TASK_STATES.filter((x) => !TERMINAL.has(x))) {
    it(`cancel of a ${s} task cancels it with the reason`, () => {
      const root = seedPipeline(store);
      const id = task(root, s);
      clock.advance(10);
      const r = cancel(store, id, '/fleet cancel');
      assert.equal(r.changed, true);
      assert.equal(stateOf(id), 'cancelled');
      assert.equal(store.tasks.get(id)?.state_reason, '/fleet cancel');
      assert.deepEqual(store.tasks.events(id).at(-1), { at: T0 + 10, from: s, to: 'cancelled', reason: '/fleet cancel' });
    });
  }

  it('setState of a terminal task to cancelled still throws (cancel is the lenient path)', () => {
    const root = seedPipeline(store);
    const id = task(root, 'done');
    assert.throws(() => store.tasks.setState(id, 'cancelled'));
  });
});

describe('promote (§4 States ready / dep-failed, G20)', () => {
  it('a queued task with no deps, and one whose deps are all done, become ready', () => {
    const root = seedPipeline(store);
    const a = task(root, 'done');
    const b = task(root, 'done');
    const c = task(root, 'queued', [a, b]);
    const free = task(root);
    assert.deepEqual(sorted(promote(store)), sorted([c, free]));
    assert.equal(stateOf(c), 'ready');
    assert.equal(stateOf(free), 'ready');
    assert.equal(store.tasks.events(c).at(-1)?.from, 'queued');
  });

  it('a failed dep makes the task dep-failed, with a reason naming the dep, and it is not returned', () => {
    const root = seedPipeline(store);
    const a = task(root, 'done');
    const f = task(root, 'failed');
    const c = task(root, 'queued', [a, f]);
    assert.deepEqual(promote(store), []);
    assert.equal(stateOf(c), 'dep-failed');
    assert.match(store.tasks.get(c)?.state_reason ?? '', new RegExp(`\\b${f}\\b`));
  });

  it('a cancelled dep makes the task dep-failed as well (G20)', () => {
    const root = seedPipeline(store);
    const x = task(root, 'cancelled');
    const c = task(root, 'queued', [x]);
    assert.deepEqual(promote(store), []);
    assert.equal(stateOf(c), 'dep-failed');
    assert.match(store.tasks.get(c)?.state_reason ?? '', new RegExp(`\\b${x}\\b`));
  });

  it('a task with a dep still open is left queued, even when another dep has failed', () => {
    const root = seedPipeline(store);
    const r = task(root, 'running');
    const f = task(root, 'failed');
    const waiting = task(root, 'queued', [r]);
    const mixed = task(root, 'queued', [f, r]);
    const onParked = task(root, 'queued', [task(root, 'needs-input')]);
    const onDepFailed = task(root, 'queued', [task(root, 'dep-failed')]);
    assert.deepEqual(promote(store), []);
    for (const id of [waiting, mixed, onParked, onDepFailed]) assert.equal(stateOf(id), 'queued');
  });

  it('touches only queued tasks, and a second call finds nothing', () => {
    const root = seedPipeline(store);
    const others = (['ready', 'assigned', 'running', 'done', 'failed', 'dep-failed', 'needs-input',
      'needs-approval', 'escalated', 'cancelled'] as const).map((s) => [task(root, s), s] as const);
    const q = task(root);
    assert.deepEqual(promote(store), [q]);
    assert.deepEqual(promote(store), []);
    for (const [id, s] of others) assert.equal(stateOf(id), s);
  });

  it('chains as deps complete: b becomes ready only after a is done', () => {
    const root = seedPipeline(store);
    const a = task(root);
    const b = task(root, 'queued', [a]);
    assert.deepEqual(promote(store), [a]);
    assert.equal(stateOf(b), 'queued');
    store.tasks.setState(a, 'assigned');
    store.tasks.setState(a, 'running');
    store.tasks.setState(a, 'done');
    assert.deepEqual(promote(store), [b]);
  });

  it('leaves the queued tasks of a pipeline waiting for re-approval alone (G21, via readyCandidates)', () => {
    const held = seedPipeline(store, { waiting_reapproval: true });
    const h = task(held);
    const hf = task(held, 'queued', [task(held, 'failed')]);
    assert.deepEqual(promote(store), []);
    assert.equal(stateOf(h), 'queued');
    assert.equal(stateOf(hf), 'queued');
  });
});

describe('claim (§2.4, §6 Replacement, G29)', () => {
  it('a fresh task: attempt 1, not a replacement; ready → assigned; writes no attempts row', () => {
    const root = seedPipeline(store);
    const id = task(root);
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: false });
    assert.equal(stateOf(id), 'assigned');
    assert.equal(store.tasks.get(id)?.attempt, 1);
    assert.equal(store.attempts.byTask(id).length, 0);
  });

  it('refuses a task that is not ready', () => {
    const root = seedPipeline(store);
    for (const s of ['queued', 'assigned', 'running', 'done', 'needs-input'] as const) {
      const id = task(root, s);
      assert.throws(() => claim(store, id), `claim of a ${s} task`);
      assert.equal(stateOf(id), s);
    }
  });

  it('after running → queued by an outage: the same attempt n, replacement true, no second attempts row', () => {
    const root = seedPipeline(store);
    const id = task(root);
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: false });
    const a1 = beginAttempt(id);
    store.attempts.addSession(a1, { esa_job: 'job-1' });
    store.tasks.setState(id, 'running');

    store.tasks.setState(id, 'queued', 'outage');          // no attempt used (§5, G29)
    assert.deepEqual(promote(store), [id]);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: true });
    assert.equal(stateOf(id), 'assigned');
    assert.equal(store.tasks.get(id)?.attempt, 1);
    assert.equal(store.attempts.byTask(id).length, 1);
    assert.equal(store.attempts.get(a1)?.state, 'running');

    // The runner adds a replacement session under the same row; a second outage repeats.
    store.attempts.addSession(a1, { esa_job: 'job-2' });
    store.tasks.setState(id, 'running');
    store.tasks.setState(id, 'queued', 'outage');
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: true });
    assert.equal(store.attempts.byTask(id).length, 1);
    assert.equal(store.attempts.failedCount(id), 0);
  });

  it('after assigned → queued (a restart with the attempt already started): replacement of n', () => {
    const root = seedPipeline(store);
    const id = task(root);
    promote(store);
    claim(store, id);
    beginAttempt(id);
    store.tasks.setState(id, 'queued', 'restart');
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: true });
    assert.equal(store.attempts.byTask(id).length, 1);
  });

  it('after assigned → queued before any attempt started (claim undone): a fresh attempt 1 again', () => {
    const root = seedPipeline(store);
    const id = task(root);
    promote(store);
    claim(store, id);
    store.tasks.setState(id, 'queued', 'claim undone');
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: false });
  });

  it('after failed → queued: attempt n+1, replacement false (G29)', () => {
    const root = seedPipeline(store);
    const id = task(root, 'queued', undefined, 3);
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 1, replacement: false });
    const a1 = beginAttempt(id);
    store.tasks.setState(id, 'running');

    store.attempts.end(a1, { state: 'failed', outcome: 'gave-up' });
    store.tasks.update(id, { failed_attempts: 1 });
    store.tasks.setState(id, 'failed', 'gave-up');
    store.tasks.setState(id, 'queued', 'retry');
    assert.deepEqual(promote(store), [id]);
    assert.deepEqual(claim(store, id), { attempt: 2, replacement: false });
    assert.equal(store.tasks.get(id)?.attempt, 2);
    assert.equal(store.attempts.byTask(id).length, 1);   // claim writes none; the runner starts n=2

    const a2 = beginAttempt(id);
    assert.equal(store.attempts.get(a2)?.n, 2);           // the runner's n agrees with claim's
  });

  it('an outage after a failed retry replaces attempt 2, not 1', () => {
    const root = seedPipeline(store);
    const id = task(root, 'queued', undefined, 3);
    promote(store);
    claim(store, id);
    const a1 = beginAttempt(id);
    store.tasks.setState(id, 'running');
    store.attempts.end(a1, { state: 'failed' });
    store.tasks.update(id, { failed_attempts: 1 });
    store.tasks.setState(id, 'failed');
    store.tasks.setState(id, 'queued');
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 2, replacement: false });
    beginAttempt(id);
    store.tasks.setState(id, 'running');
    store.tasks.setState(id, 'queued', 'outage');
    promote(store);
    assert.deepEqual(claim(store, id), { attempt: 2, replacement: true });
    assert.equal(store.attempts.byTask(id).length, 2);
  });
});

describe('parked tasks have no timeout (§4 States, §6)', () => {
  it('a year on the clock changes nothing for needs-input and needs-approval', () => {
    const root = seedPipeline(store);
    const asked = task(root);
    const held = task(root);
    promote(store);
    for (const [id, park] of [[asked, 'needs-input'], [held, 'needs-approval']] as const) {
      claim(store, id);
      beginAttempt(id);
      store.tasks.setState(id, 'running');
      store.tasks.setState(id, park, 'waiting');
    }
    const dependent = task(root, 'queued', [asked]);
    const before = [asked, held, dependent].map((id) => [store.tasks.get(id), store.tasks.events(id)]);
    assert.equal(clock.pending, 0, 'nothing armed a timer');

    clock.advance(YEAR_MS);
    assert.deepEqual(promote(store), []);

    const after = [asked, held, dependent].map((id) => [store.tasks.get(id), store.tasks.events(id)]);
    assert.deepEqual(after, before);
    assert.equal(stateOf(asked), 'needs-input');
    assert.equal(stateOf(held), 'needs-approval');
    assert.equal(stateOf(dependent), 'queued');
    assert.equal(clock.pending, 0);
  });
});
