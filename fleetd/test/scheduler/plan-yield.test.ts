// 8a planner: yield to another client (P10, D-P2). Seams and pins: ./helpers.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SchedInput } from '../../src/scheduler/plan.ts';
import { att, input, MIN, norm, off, OWNER, rdy, run, S, SECOND, T0, table, view, want } from './helpers.ts';

describe('yield to another client (P10, D-P2)', () => {
  const base = (o: Partial<SchedInput>): Partial<SchedInput> => ({
    models: [view('qwen', { maxParallel: 3 })], wanted: { qwen: [want('pi', 'qwen')] }, leaseHeldSince: { qwen: T0 - 120 * S },
    running: [att(101, 'qwen', OWNER, 'running', { ago: 5 }), att(102, 'qwen', OWNER, 'waiting', { ago: 1 }), att(103, 'qwen', OWNER, 'parked')],
    ready: [rdy(1, 'qwen', OWNER)], ...o,
  });
  table([
    { name: 'wanted by another client and held ≥ yield_min_hold: hold every job on it, launch nothing', in: base({}), hold: [101, 102] },
    { name: 'held under yield_min_hold: no yield', in: base({ leaseHeldSince: { qwen: T0 - 119 * S } }), launch: [1] },
    { name: 'a held attempt on a yielding model stays held', in: base({
        running: [att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'held')] }), hold: [101] },
    { name: 'all held and the lease gone: released, to queue behind the other client', in: base({ leaseHeldSince: { qwen: null },
        running: [att(101, 'qwen', OWNER, 'held', { active: 2 }), att(102, 'qwen', OWNER, 'held', { active: 1 })], ready: [] }),
      release: [101, 102] },
    { name: "a want from fleetd's own key name is no yield", in: base({ wanted: { qwen: [want('fleetd', 'qwen')] } }), launch: [1] },
    { name: "a want from fleetd's own job lease (fleetd/<job>) is no yield", in: base({ wanted: { qwen: [want('fleetd/j-0001', 'qwen')] } }), launch: [1] },
    { name: "the want's model is ignored: another client's want on qwen's lease naming flash yields qwen", in: base({ wanted: { qwen: [want('pi', 'flash')] } }), hold: [101, 102] },
    { name: "the want's model is ignored: fleetd's own want on qwen's lease naming flash is no yield", in: base({ wanted: { qwen: [want('fleetd/j-1', 'flash')] } }), launch: [1] },
    { name: "a holder that only starts with 'fleetd' (no slash) is another client", in: base({ wanted: { qwen: [want('fleetdx', 'qwen')] } }), hold: [101, 102] },
    { name: 'a yield on one model leaves another resident model alone', in: base({
        models: [view('qwen', { maxParallel: 3 }), view('flash')],
        running: [att(101, 'qwen', OWNER, 'running'), att(104, 'flash', OWNER, 'running')], ready: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER)] }),
      hold: [101], launch: [2] },
  ]);
  it("the turn class's only work yielding: the loser starts nothing incompatible with it (R4)", () => {
    const n = norm(run(input({ models: [view('qwen'), off('flash')], wanted: { qwen: [want('pi', 'qwen')] },
      leaseHeldSince: { qwen: T0 - 5 * MIN }, running: [att(201, 'qwen', SECOND, 'running', { ago: 5 })], ready: [rdy(1, 'flash', OWNER)] })));
    assert.deepEqual([n.launch, n.hold, n.release, n.turn], [[], [201], [], { cls: 'urgent', since: T0 }]);
    // R7: the GPU goes to the other client, so the loser's kept-off root is told 'yield', not 'held'.
    assert.deepEqual(n.waitMessages, [
      { account: OWNER, root: 1, holder: 'other', kind: 'yield', by: T0 },
      { account: SECOND, root: 201, holder: 'other', kind: 'yield', by: T0 },
    ]);
  });
  it("fleetd's own shared lease (fleetd/shared:<model>) is no yield and gets no 'yield' message", () => {
    const n = norm(run(input({ models: [view('flash', { maxParallel: 3 })], wanted: { flash: [want('fleetd/shared:flash', 'flash')] },
      leaseHeldSince: { flash: T0 - 5 * MIN }, running: [att(101, 'flash', OWNER, 'running', { ago: 5 })], ready: [rdy(1, 'flash', OWNER)] })));
    assert.deepEqual([n.launch, n.hold, n.release, n.waitMessages], [[1], [], [], []]);
  });
});
