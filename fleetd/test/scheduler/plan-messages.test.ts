// 8a planner: wait messages (P12, G58). Seams and pins: ./helpers.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { att, input, LOAD, MIN, norm, off, OWNER, P95, rdy, run, SECOND, T0, view, want } from './helpers.ts';

describe('wait messages (P12, G58)', () => {
  it("urgent swaps in: patient is told when it resumes, urgent that it begins shortly (launched roots only)", () => {
    const n = norm(run(input({ models: [view('flash'), off('qwen', { maxParallel: 1 })], leaseHeldSince: { flash: T0 - 3 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 3, root: 50 })],
      ready: [rdy(1, 'qwen', SECOND, { root: 60 }), rdy(2, 'qwen', SECOND, { root: 61 })] })));
    assert.deepEqual(n.launch, [1]);
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 50, holder: SECOND, kind: 'held', by: T0 + 30 * MIN + P95 + LOAD.flash! },
      { account: SECOND, root: 60, holder: SECOND, kind: 'starting', by: T0 + P95 + LOAD.qwen! },
    ]);
  });
  it("'starting' also goes to an urgent root released rather than launched", () => {
    const n = norm(run(input({ models: [view('flash'), off('qwen')], leaseHeldSince: { flash: T0 - 6 * MIN },
      turn: { cls: 'patient', since: T0 - 6 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 6, root: 50 }), att(102, 'qwen', SECOND, 'held', { ago: 6, root: 60 })] })));
    assert.deepEqual([n.launch, n.hold, n.release, n.turn], [[], [101], [102], { cls: 'urgent', since: T0 }]);
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 50, holder: SECOND, kind: 'held', by: T0 + 30 * MIN + P95 + LOAD.flash! },
      { account: SECOND, root: 60, holder: SECOND, kind: 'starting', by: T0 + P95 + LOAD.qwen! },
    ]);
  });
  it('two accounts in the turn class: holder is its lowest-named account with usable work, for every message', () => {
    const THIRD = 'third';
    const n = norm(run(input({ accounts: { [OWNER]: 'patient', [SECOND]: 'urgent', [THIRD]: 'urgent' },
      models: [view('flash'), off('qwen')], leaseHeldSince: { flash: T0 - 3 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 3, root: 50 })],
      ready: [rdy(1, 'qwen', THIRD, { root: 62 }), rdy(2, 'qwen', SECOND, { root: 60 })] })));
    assert.deepEqual([n.launch, n.hold, n.turn], [[1, 2], [101], { cls: 'urgent', since: T0 }]);
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 50, holder: SECOND, kind: 'held', by: T0 + 30 * MIN + P95 + LOAD.flash! },
      { account: SECOND, root: 60, holder: SECOND, kind: 'starting', by: T0 + P95 + LOAD.qwen! },
      { account: THIRD, root: 62, holder: SECOND, kind: 'starting', by: T0 + P95 + LOAD.qwen! },
    ]);
  });
  it('patient kept waiting: by counts from the urgent turn start; one message per root', () => {
    const n = norm(run(input({ models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 20 * MIN },
      turn: { cls: 'urgent', since: T0 - 20 * MIN }, running: [att(101, 'qwen', SECOND, 'running', { ago: 20 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 40, root: 70 }), rdy(2, 'flash', OWNER, { ago: 30, root: 70 })] })));
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 70, holder: SECOND, kind: 'held', by: T0 - 20 * MIN + 30 * MIN + P95 + LOAD.flash! }]);
  });
  it('the reverse: urgent is told its max wait; patient is told nothing', () => {
    const n = norm(run(input({ models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 31 * MIN },
      turn: { cls: 'urgent', since: T0 - 31 * MIN }, running: [att(101, 'qwen', SECOND, 'running', { ago: 31, root: 80 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 40, root: 90 })] })));
    assert.deepEqual(n.waitMessages, [
      { account: SECOND, root: 80, holder: OWNER, kind: 'held', by: T0 + 5 * MIN + P95 + LOAD.qwen! }]);
  });
  it("only work the turn keeps off: not a root blocked by its own class's limits; no bound on a shared model", () => {
    // qwen: urgent took the third slot, so patient's root 71 is kept off by the turn; it waits for a slot that
    // no hold frees, so its by is null. fast: patient's own running attempt fills it, so root 72 waits on its
    // own limit and gets no message.
    const n = norm(run(input({ models: [view('qwen', { maxParallel: 3 }), view('fast', { maxParallel: 1 })],
      running: [att(201, 'qwen', SECOND, 'running'), att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'running'),
        att(103, 'fast', OWNER, 'running')],
      ready: [rdy(1, 'qwen', OWNER, { root: 71 }), rdy(2, 'fast', OWNER, { root: 72 })] })));
    assert.deepEqual([n.launch, n.hold, n.turn], [[], [], { cls: 'urgent', since: T0 }]);
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 71, holder: SECOND, kind: 'held', by: null }]);
  });
  it('none without contention, and none for a switch within one class', () => {
    const limits = run(input({ models: [view('qwen', { maxParallel: 1 })], running: [att(101, 'qwen', OWNER, 'running')], ready: [rdy(1, 'qwen', OWNER)] }));
    assert.deepEqual(limits.waitMessages, []);
    const quantum = run(input({ models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 20 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 20 })], ready: [rdy(1, 'flash', OWNER, { ago: 10 })] }));
    assert.deepEqual(norm(quantum).hold, [101]);
    assert.deepEqual(quantum.waitMessages, []);
  });
  it("a yield tells every held or kept-off root that 'other' has the GPU, by now, without contention", () => {
    const d = run(input({ models: [view('qwen', { maxParallel: 3 })], wanted: { qwen: [want('pi', 'qwen')] },
      leaseHeldSince: { qwen: T0 - 5 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { root: 51 }), att(102, 'qwen', OWNER, 'held', { root: 52 }), att(103, 'qwen', OWNER, 'parked', { root: 53 })],
      ready: [rdy(1, 'qwen', OWNER, { root: 54 })] }));
    assert.deepEqual(norm(d).waitMessages, [
      { account: OWNER, root: 51, holder: 'other', kind: 'yield', by: T0 },
      { account: OWNER, root: 52, holder: 'other', kind: 'yield', by: T0 },
      { account: OWNER, root: 54, holder: 'other', kind: 'yield', by: T0 },
    ]);
  });
  it("a yield hold is not a turn hold: no 'held' for it and no 'starting' from it (R5)", () => {
    const n = norm(run(input({ models: [view('qwen'), view('fast')], wanted: { qwen: [want('pi', 'qwen')] },
      leaseHeldSince: { qwen: T0 - 5 * MIN },
      running: [att(201, 'fast', SECOND, 'running', { root: 61 }), att(101, 'qwen', OWNER, 'running', { root: 51 })],
      ready: [rdy(1, 'fast', SECOND, { root: 62 })] })));
    assert.deepEqual([n.launch, n.hold, n.turn], [[1], [101], { cls: 'urgent', since: T0 }]);
    assert.deepEqual(n.waitMessages, [{ account: OWNER, root: 51, holder: 'other', kind: 'yield', by: T0 }]);
  });
  it("a turn class that occupies nothing holds nothing: no 'held' (R8)", () => {
    const n = norm(run(input({ models: [view('qwen'), view('fast'), off('flash')], maxTotal: { qwen: 1 },
      turn: { cls: 'urgent', since: T0 - MIN }, running: [att(201, 'qwen', SECOND, 'parked')],
      ready: [rdy(10, 'qwen', SECOND), rdy(2, 'fast', OWNER), rdy(3, 'flash', OWNER)] })));
    assert.deepEqual(n.launch, [2]);
    assert.deepEqual(n.waitMessages, []);
  });
  it("an attempt held on a swapping model with no limit yet is the loser's work for 'held' (R10)", () => {
    const n = norm(run(input({ models: [view('qwen'), off('flash', { state: 'loading', slots: null, maxParallel: null, limitError: 'x' })],
      turn: { cls: 'urgent', since: T0 - MIN }, running: [att(101, 'flash', OWNER, 'waiting', { root: 1 })],
      ready: [rdy(2, 'qwen', SECOND)] })));
    assert.deepEqual([n.launch, n.hold], [[2], [101]]);
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 1, holder: SECOND, kind: 'held', by: T0 + 30 * MIN + P95 + LOAD.flash! },
      { account: SECOND, root: 2, holder: SECOND, kind: 'starting', by: T0 + P95 + LOAD.qwen! },
    ]);
  });
  it("a root that qualifies for both 'held' and 'yield' gets one message: 'held'", () => {
    // qwen yields to another client and urgent swaps to flash: patient's root 51 is held by both.
    const n = norm(run(input({ models: [view('qwen'), off('flash')], wanted: { qwen: [want('pi', 'qwen')] },
      leaseHeldSince: { qwen: T0 - 5 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 5, root: 51 })], ready: [rdy(1, 'flash', SECOND, { root: 61 })] })));
    assert.deepEqual([n.launch, n.hold, n.turn], [[1], [101], { cls: 'urgent', since: T0 }]);
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 51, holder: SECOND, kind: 'held', by: T0 + 30 * MIN + P95 + LOAD.qwen! },
      { account: SECOND, root: 61, holder: SECOND, kind: 'starting', by: T0 + P95 + LOAD.flash! },
    ]);
  });
});
