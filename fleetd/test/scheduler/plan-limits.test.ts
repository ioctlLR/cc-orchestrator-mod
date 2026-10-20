// 8a planner: per-model limits (P1, P5). Seams and pins: ./helpers.ts.
import { describe } from 'node:test';
import { att, off, OWNER, rdy, SECOND, table, view } from './helpers.ts';

describe('per-model limits (P1, P5)', () => table([
  { name: 'parked attempts do not count toward max_parallel', in: { models: [view('qwen')],
      running: [att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'parked')], ready: [rdy(1, 'qwen', OWNER, { ago: 1 }), rdy(2, 'qwen', OWNER)] },
    launch: [1] },
  { name: 'waiting (lease queued) counts like running', in: { models: [view('qwen')],
      running: [att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'waiting')], ready: [rdy(1, 'qwen', OWNER)] } },
  { name: 'max_total counts parked attempts', in: { models: [view('qwen', { maxParallel: 3 })], maxTotal: { qwen: 3 },
      running: [att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'parked')], ready: [rdy(1, 'qwen', OWNER, { ago: 1 }), rdy(2, 'qwen', OWNER)] },
    launch: [1] },
  { name: 'max_total counts held attempts; releasing one uses no new total', in: { models: [view('qwen')], maxTotal: { qwen: 2 },
      running: [att(101, 'qwen', OWNER, 'held'), att(102, 'qwen', OWNER, 'parked')], ready: [rdy(1, 'qwen', OWNER)] },
    release: [101] },
  { name: 'maxParallel null (slots null, no override): no launch, no release, running left alone', in: {
      models: [view('qwen', { slots: null, maxParallel: null, limitError: 'set max_parallel in endpoints.json for qwen' })],
      running: [att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'held')], ready: [rdy(1, 'qwen', OWNER)] } },
  { name: 'a model with no limit: a swap elsewhere still holds its running work (P3)', in: {
      models: [view('qwen', { slots: null, maxParallel: null, limitError: 'x' }), off('flash')],
      running: [att(101, 'qwen', OWNER, 'running')], ready: [rdy(1, 'flash', OWNER)] },
    hold: [101], launch: [1] },
  { name: 'a model with no limit is never a swap target and makes no contention', in: {
      models: [view('flash'), off('qwen', { slots: null, maxParallel: null, limitError: 'x' })],
      running: [att(101, 'flash', OWNER, 'running')], ready: [rdy(1, 'qwen', SECOND)] },
    turn: null },
  { name: 'a model the router does not list is not launched', in: { models: [view('qwen')], ready: [rdy(1, 'ghost', OWNER)] } },
]));
