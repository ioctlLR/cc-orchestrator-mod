// 8a planner: determinism and purity (P2). Every plan-*.test.ts calls plan() through run(), which makes
// Date.now and Math.random throw while it runs. Seams and pins: ./helpers.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SchedInput } from '../../src/scheduler/plan.ts';
import { att, input, MIN, norm, off, OWNER, rdy, run, SECOND, T0, view, want } from './helpers.ts';

describe('determinism and purity (P2)', () => {
  const mk = (): SchedInput => input({
    models: [view('qwen'), off('flash'), view('fast', { maxParallel: 1 })], leaseHeldSince: { qwen: T0 - 31 * MIN, fast: T0 - MIN },
    turn: { cls: 'urgent', since: T0 - 31 * MIN }, wanted: { fast: [want('pi', 'fast')] }, maxTotal: { qwen: 4 },
    running: [att(101, 'qwen', SECOND, 'running', { ago: 31 }), att(102, 'qwen', SECOND, 'held', { ago: 2 }), att(103, 'fast', OWNER, 'running'),
      att(104, 'flash', OWNER, 'parked')],
    ready: [rdy(1, 'flash', OWNER, { ago: 40 }), rdy(2, 'qwen', SECOND, { ago: 3 }), rdy(3, 'fast', OWNER, { ago: 9 }), rdy(4, 'flash', OWNER, { ago: 2 })],
  });
  it('the same input gives a deepEqual decision, with no clock or randomness read', () => assert.deepEqual(run(mk()), run(mk())));
  it('the input is not mutated', () => {
    const i = mk();
    const snapshot = structuredClone(i);
    run(i);
    assert.deepEqual(i, snapshot);
  });
  it('reordering the input lists changes nothing but list order', () => {
    const a = mk();
    const b = { ...mk() };
    b.ready = [...b.ready].reverse(); b.running = [...b.running].reverse(); b.models = [...b.models].reverse();
    assert.deepEqual(norm(run(b)), norm(run(a)));
  });
});
