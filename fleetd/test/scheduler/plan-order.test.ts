// 8a planner: ordering within one model (P6). Seams and pins: ./helpers.ts.
import { describe } from 'node:test';
import { att, OWNER, rdy, table, view } from './helpers.ts';

describe('ordering within a model (P6)', () => table([
  { name: 'priority desc, then age', in: { models: [view('qwen')],
      ready: [rdy(1, 'qwen', OWNER, { ago: 30 }), rdy(2, 'qwen', OWNER, { priority: 5, ago: 1 }),
        rdy(3, 'qwen', OWNER, { priority: 5, ago: 2 }), rdy(4, 'qwen', OWNER, { priority: 1, ago: 40 })] },
    launch: [2, 3], turn: null },
  { name: 'same priority and age: lowest task id', in: { models: [view('qwen')],
      ready: [rdy(5, 'qwen', OWNER, { ago: 1 }), rdy(8, 'qwen', OWNER, { ago: 3 }), rdy(6, 'qwen', OWNER, { ago: 3 }),
        rdy(7, 'qwen', OWNER, { ago: 3 })] },
    launch: [6, 7] },
  { name: 'held attempts are released before new launches, most recently active first', in: { models: [view('qwen')],
      running: [att(101, 'qwen', OWNER, 'held', { active: 10 }), att(102, 'qwen', OWNER, 'held', { active: 1 }),
        att(103, 'qwen', OWNER, 'held', { active: 5 })],
      ready: [rdy(1, 'qwen', OWNER, { priority: 9, ago: 60 })] },
    release: [102, 103] },
  { name: 'a release counts toward max_parallel; launches fill the rest', in: { models: [view('qwen')],
      running: [att(101, 'qwen', OWNER, 'held')], ready: [rdy(1, 'qwen', OWNER, { ago: 2 }), rdy(2, 'qwen', OWNER, { ago: 1 })] },
    release: [101], launch: [1] },
]));
