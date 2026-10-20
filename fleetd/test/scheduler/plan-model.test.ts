// 8a planner: which model, inside one class (P3, P7, P8). Seams and pins: ./helpers.ts.
import { describe } from 'node:test';
import { att, MIN, off, OWNER, rdy, S, T0, table, view } from './helpers.ts';

describe('model choice (P3, P7)', () => table([
  { name: 'most waiting work goes first; two non-resident models never start together',
    in: { models: [off('qwen', { maxParallel: 3 }), off('flash', { maxParallel: 3 })],
      ready: [rdy(1, 'qwen', OWNER), rdy(2, 'qwen', OWNER), rdy(3, 'flash', OWNER), rdy(4, 'flash', OWNER), rdy(5, 'flash', OWNER)] },
    launch: [3, 4, 5], turn: null },
  { name: 'held attempts count as waiting work', in: { models: [off('qwen', { maxParallel: 3 }), off('flash', { maxParallel: 3 })],
      running: [att(101, 'qwen', OWNER, 'held'), att(102, 'qwen', OWNER, 'held')],
      ready: [rdy(1, 'qwen', OWNER), rdy(6, 'qwen', OWNER), rdy(3, 'flash', OWNER), rdy(4, 'flash', OWNER), rdy(5, 'flash', OWNER)] },
    release: [101, 102], launch: [1] },
  { name: 'equal counts: the highest priority', in: { models: [off('qwen'), off('flash')],
      ready: [rdy(1, 'qwen', OWNER), rdy(2, 'qwen', OWNER, { priority: 3 }), rdy(3, 'flash', OWNER, { priority: 1 }), rdy(4, 'flash', OWNER, { priority: 1 })] },
    launch: [1, 2] },
  { name: 'equal counts and priority: the oldest', in: { models: [off('qwen'), off('flash')],
      ready: [rdy(1, 'qwen', OWNER, { ago: 1 }), rdy(2, 'qwen', OWNER, { ago: 2 }), rdy(3, 'flash', OWNER, { ago: 5 }), rdy(4, 'flash', OWNER, { ago: 1 })] },
    launch: [3, 4] },
  { name: 'equal counts, priority and age: the lower load time', in: { models: [off('qwen'), off('flash')],
      ready: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER)] },
    launch: [1] },
  { name: 'a full tie: model id ascending', in: { models: [off('qwen'), off('flash')], loadMs: { qwen: 5 * S, flash: 5 * S },
      ready: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER)] },
    launch: [2] },
  { name: 'resident models run side by side', in: { models: [view('qwen'), view('flash')],
      ready: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER)] },
    launch: [1, 2] },
  { name: 'a model whose limits block its work is neither current nor chosen', in: {
      models: [view('qwen'), off('flash')], maxTotal: { qwen: 1 }, running: [att(101, 'qwen', OWNER, 'parked')],
      ready: [rdy(1, 'qwen', OWNER, { ago: 5 }), rdy(2, 'qwen', OWNER, { ago: 5 }), rdy(3, 'flash', OWNER)] },
    launch: [3] },
]));

describe('switching models (P8)', () => table([
  { name: 'stay on the current model while it has in-flight work', in: {
      models: [view('qwen'), off('flash', { maxParallel: 3 })], leaseHeldSince: { qwen: T0 - 20 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 20 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 9 }), rdy(2, 'flash', OWNER, { ago: 9 }), rdy(3, 'flash', OWNER, { ago: 9 })] } },
  { name: 'the current model keeps launching its own ready work', in: {
      models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 20 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 20 })], ready: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER, { ago: 1 })] },
    launch: [1] },
  { name: 'a resident model with ready work and nothing in flight is current: no swap away', in: {
      models: [view('qwen'), off('flash')],
      ready: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER, { ago: 20 }), rdy(3, 'flash', OWNER, { ago: 20 })] },
    launch: [1] },
  { name: 'another model waited swap_quantum: hold the current, start it', in: {
      models: [view('qwen'), off('flash', { maxParallel: 3 })], leaseHeldSince: { qwen: T0 - 20 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 20 }), att(102, 'qwen', OWNER, 'waiting', { ago: 1 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 10 }), rdy(2, 'flash', OWNER, { ago: 2 })] },
    hold: [101, 102], launch: [1, 2] },
  { name: 'the quantum counts from the current lease grant, not from readiness', in: {
      models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 5 * MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 5 })], ready: [rdy(1, 'flash', OWNER, { ago: 60 })] } },
  { name: 'no lease granted yet on the current model: no quantum accrues', in: {
      models: [off('qwen'), off('flash')], leaseHeldSince: { qwen: null },
      running: [att(101, 'qwen', OWNER, 'waiting', { ago: 30 })], ready: [rdy(1, 'flash', OWNER, { ago: 60 })] } },
  { name: 'held work keeps a resident model current: released, no swap away', in: {
      models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: null },
      running: [att(101, 'qwen', OWNER, 'held', { ago: 30, active: 2 }), att(102, 'qwen', OWNER, 'held', { ago: 30, active: 1 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 60 })] },
    release: [101, 102] },
  { name: 'the current model drained: switch at once', in: {
      models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - MIN },
      running: [att(101, 'qwen', OWNER, 'parked')], ready: [rdy(1, 'flash', OWNER)] },
    launch: [1] },
  { name: 'every current model resident: another resident model with startable work runs beside them (R1)', in: {
      models: [view('qwen'), view('flash')], leaseHeldSince: { qwen: T0 - MIN },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 1 })], ready: [rdy(1, 'flash', OWNER)] },
    launch: [1] },
  { name: 'a current model with no lease yet: the quantum counts from the granted one (R3)', in: {
      models: [view('qwen'), view('fast'), off('flash')], leaseHeldSince: { qwen: T0 - 20 * MIN, fast: null },
      running: [att(101, 'qwen', OWNER, 'running', { ago: 20 }), att(102, 'fast', OWNER, 'waiting', { ago: 1 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 10 })] },
    hold: [101, 102], launch: [1] },
  { name: 'mid-swap: a waiting attempt on a loading model with no limit yet keeps it current; held work stays held (R2)', in: {
      models: [view('qwen'), off('flash', { state: 'loading', slots: null, maxParallel: null, limitError: 'x' })],
      leaseHeldSince: { qwen: null, flash: null },
      running: [att(101, 'qwen', OWNER, 'held', { ago: 1 }), att(201, 'flash', OWNER, 'waiting', { ago: 1 })] } },
  { name: 'mid-swap: the target listed resident but still loading, no limit yet, stays current (R6)', in: {
      models: [off('qwen'), view('flash', { state: 'loading', slots: null, maxParallel: null, limitError: 'x' })],
      leaseHeldSince: { flash: T0 - MIN },
      running: [att(101, 'qwen', OWNER, 'held', { ago: 1 }), att(201, 'flash', OWNER, 'waiting', { ago: 1 })] } },
  { name: 'no quantum accrues on a current model still being swapped in (R9)', in: {
      models: [view('fast'), off('flash', { state: 'loading', slots: null, maxParallel: null, limitError: 'x' })],
      leaseHeldSince: { flash: T0 - 11 * MIN },
      running: [att(101, 'flash', OWNER, 'waiting', { ago: 11 })], ready: [rdy(1, 'fast', OWNER, { ago: 11 })] } },
  { name: 'in-flight work on a model the router does not list keeps nothing current (R2)', in: {
      models: [view('qwen')],
      running: [att(101, 'qwen', OWNER, 'held', { ago: 1 }), att(201, 'ghost', OWNER, 'waiting', { ago: 1 })] },
    release: [101] },
]));
