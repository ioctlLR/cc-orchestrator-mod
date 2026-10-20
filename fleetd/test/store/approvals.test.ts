// ApprovalRepo (STEP-1-PLAN.md §2.3; DESIGN §6 Approval scope, Replacement; G29). Used by the
// policy gate (5c, test/policy/gate.test.ts); type-scope approvals are grants (grants.test.ts).
//
// Pinned (the plan is silent):
// - addTask / addReplacement insert one row of kind 'task' / 'replacement', consumed_at null,
//   created_at = clock.now(); they return the id.
// - hasTask(task, tool, scope_key) is true for a task approval with exactly that key; it ignores
//   input_key, attempt and replacement rows.
// - takeReplacement(task, attempt, tool, input_key) consumes the oldest unconsumed replacement
//   with exactly that key (consumed_at = now) and returns true; false when none is left. Another
//   task or another attempt (an n+1 retry) never matches; a task approval is never consumed.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { NewApproval } from '../../src/store/approvals.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

const a = (o: Partial<NewApproval> = {}): NewApproval & { attempt: number } =>
  ({ ask: 1, task: 10, attempt: 100, tool: 'bash', scope_key: 'npm publish', input_key: '{"command":"npm publish"}', ...o }) as
    NewApproval & { attempt: number };

const raw = (id: number) =>
  store.db.prepare('SELECT kind, task, attempt, consumed_at, created_at FROM approvals WHERE id = ?').get(id) as
    { kind: string; task: number; attempt: number | null; consumed_at: number | null; created_at: number };

describe('task approvals', () => {
  it('addTask records a task row; hasTask matches (task, tool, scope_key) exactly', () => {
    clock.advance(3);
    const id = store.approvals.addTask(a());
    assert.deepEqual({ ...raw(id) }, { kind: 'task', task: 10, attempt: 100, consumed_at: null, created_at: T0 + 3 });
    assert.equal(store.approvals.hasTask(10, 'bash', 'npm publish'), true);
    assert.equal(store.approvals.hasTask(11, 'bash', 'npm publish'), false, 'another task');
    assert.equal(store.approvals.hasTask(10, 'Bash', 'npm publish'), false, 'another tool');
    assert.equal(store.approvals.hasTask(10, 'bash', 'npm test'), false, 'another scope key');
  });

  it('a replacement row is not a task approval, and a task approval is never consumed as a replacement', () => {
    store.approvals.addReplacement(a());
    assert.equal(store.approvals.hasTask(10, 'bash', 'npm publish'), false);
    const t = store.approvals.addTask(a({ input_key: 'k' }));
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', 'k'), false);
    assert.equal(raw(t).consumed_at, null);
  });
});

describe('replacement approvals', () => {
  it('takeReplacement consumes exactly once, then false', () => {
    const id = store.approvals.addReplacement(a());
    clock.advance(7);
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm publish"}'), true);
    assert.equal(raw(id).consumed_at, T0 + 7);
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm publish"}'), false);
  });

  it('two matching rows are consumed oldest first', () => {
    const first = store.approvals.addReplacement(a({ ask: 1 }));
    const second = store.approvals.addReplacement(a({ ask: 2 }));
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm publish"}'), true);
    assert.notEqual(raw(first).consumed_at, null);
    assert.equal(raw(second).consumed_at, null);
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm publish"}'), true);
    assert.notEqual(raw(second).consumed_at, null);
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm publish"}'), false);
  });

  it('keyed by (task, attempt, tool, input_key): another task, attempt, tool or input never matches', () => {
    const id = store.approvals.addReplacement(a());
    assert.equal(store.approvals.takeReplacement(11, 100, 'bash', '{"command":"npm publish"}'), false, 'another task');
    assert.equal(store.approvals.takeReplacement(10, 101, 'bash', '{"command":"npm publish"}'), false, 'an n+1 retry');
    assert.equal(store.approvals.takeReplacement(10, 100, 'write', '{"command":"npm publish"}'), false, 'another tool');
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm test"}'), false, 'another input');
    assert.equal(raw(id).consumed_at, null);
    assert.equal(store.approvals.takeReplacement(10, 100, 'bash', '{"command":"npm publish"}'), true);
  });
});
