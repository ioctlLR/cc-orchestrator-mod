// 8a planner: pause and outage (P11). Seams and pins: ./helpers.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SchedInput } from '../../src/scheduler/plan.ts';
import { att, input, MIN, norm, off, OWNER, rdy, run, SECOND, T0, view } from './helpers.ts';

describe('pause and outage (P11)', () => {
  const busy = (o: Partial<SchedInput>): SchedInput => input({
    models: [view('qwen'), off('flash')], turn: { cls: 'urgent', since: T0 - MIN },
    running: [att(101, 'qwen', OWNER, 'running'), att(102, 'flash', SECOND, 'waiting'), att(103, 'qwen', OWNER, 'parked'), att(104, 'qwen', SECOND, 'held')],
    ready: [rdy(1, 'qwen', SECOND)], ...o,
  });
  it('paused: every running and waiting job held without its lease; nothing launched or released', () => {
    const n = norm(run(busy({ paused: true })));
    assert.deepEqual([n.launch, n.hold, n.release, n.waitMessages], [[], [101, 102], [], []]);
    assert.deepEqual(n.turn, { cls: 'urgent', since: T0 - MIN });
  });
  it('llama-router down: nothing launched, released or held', () => {
    const n = norm(run(busy({ down: new Set(['llama-router']) })));
    assert.deepEqual([n.launch, n.hold, n.release, n.waitMessages], [[], [], [], []]);
    assert.deepEqual(n.turn, { cls: 'urgent', since: T0 - MIN });
  });
  it('another endpoint down changes nothing locally', () => {
    const d = { models: [view('qwen')], ready: [rdy(1, 'qwen', OWNER)] };
    assert.deepEqual(norm(run(input({ ...d, down: new Set(['anthropic/owner']) }))), norm(run(input(d))));
  });
});
