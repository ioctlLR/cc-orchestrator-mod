// 8a planner: wait classes (P5 own-blocked, P6, P9). Seams and pins: ./helpers.ts.
import { describe } from 'node:test';
import { att, MIN, off, OWNER, rdy, SECOND, T0, table, view } from './helpers.ts';

describe('wait classes (P6, P9)', () => table([
  { name: 'urgent work on another model holds the patient jobs at once', in: {
      models: [view('flash'), off('qwen')], leaseHeldSince: { flash: T0 - 3 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 3 })], ready: [rdy(1, 'qwen', SECOND)] },
    hold: [101], launch: [1], turn: { cls: 'urgent', since: T0 } },
  { name: 'both models resident: side by side, no hold', in: {
      models: [view('flash'), view('qwen')], leaseHeldSince: { flash: T0 - 3 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 3 })], ready: [rdy(1, 'qwen', SECOND)] },
    launch: [1], turn: { cls: 'urgent', since: T0 } },
  { name: 'same model: urgent first, patient gets the rest', in: { models: [view('qwen', { maxParallel: 3 })],
      running: [att(101, 'qwen', OWNER, 'running')],
      ready: [rdy(1, 'qwen', OWNER, { ago: 10, priority: 9 }), rdy(2, 'qwen', OWNER, { ago: 9, priority: 9 }), rdy(3, 'qwen', SECOND)] },
    launch: [1, 3], turn: { cls: 'urgent', since: T0 } },
  { name: 'same model: patient capped at max_parallel minus urgent running', in: { models: [view('qwen', { maxParallel: 3 })],
      running: [att(101, 'qwen', SECOND, 'running'), att(102, 'qwen', SECOND, 'running')],
      ready: [rdy(1, 'qwen', OWNER, { ago: 3 }), rdy(2, 'qwen', OWNER, { ago: 2 }), rdy(3, 'qwen', OWNER, { ago: 1 })] },
    launch: [1] },
  { name: 'same model: urgent never preempts running patient work', in: { models: [view('qwen')],
      running: [att(101, 'qwen', OWNER, 'running'), att(102, 'qwen', OWNER, 'running')], ready: [rdy(1, 'qwen', SECOND)] },
    turn: { cls: 'urgent', since: T0 } },
  { name: "same model, patient's turn: patient fills the slots first, running urgent work kept", in: {
      models: [view('qwen', { maxParallel: 3 })], leaseHeldSince: { qwen: T0 - MIN }, turn: { cls: 'patient', since: T0 - MIN },
      running: [att(201, 'qwen', SECOND, 'running', { ago: 1 })],
      ready: [rdy(4, 'qwen', SECOND, { ago: 1, priority: 9 }), rdy(1, 'qwen', OWNER, { ago: 40 }), rdy(2, 'qwen', OWNER, { ago: 40 })] },
    launch: [1, 2], turn: { cls: 'patient', since: T0 - MIN } },
  { name: "urgent's turn on a resident model: patient work on another resident model still launches", in: {
      models: [view('qwen'), view('flash')], leaseHeldSince: { qwen: T0 - MIN }, turn: { cls: 'urgent', since: T0 - MIN },
      running: [att(101, 'qwen', SECOND, 'running', { ago: 1 })], ready: [rdy(1, 'flash', OWNER, { ago: 5 })] },
    launch: [1], turn: { cls: 'urgent', since: T0 - MIN } },
  { name: "same model: the turn class goes before the other class's held attempts (turn first, then held first)", in: {
      models: [view('qwen')], leaseHeldSince: { qwen: T0 - MIN }, turn: { cls: 'patient', since: T0 - MIN },
      running: [att(201, 'qwen', SECOND, 'running', { ago: 1 }), att(202, 'qwen', SECOND, 'held', { active: 0 })],
      ready: [rdy(1, 'qwen', OWNER, { ago: 40 })] },
    launch: [1], turn: { cls: 'patient', since: T0 - MIN } },
  { name: 'patient past its max wait takes the GPU (the reverse)', in: {
      models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 31 * MIN }, turn: { cls: 'urgent', since: T0 - 31 * MIN },
      running: [att(101, 'qwen', SECOND, 'running', { ago: 31 })], ready: [rdy(1, 'flash', OWNER, { ago: 40 })] },
    hold: [101], launch: [1], turn: { cls: 'patient', since: T0 } },
  { name: 'only work a class can start wins the turn: patient work blocked by its own limits keeps waiting', in: {
      models: [view('qwen'), off('flash')], maxTotal: { flash: 1 }, leaseHeldSince: { qwen: T0 - 31 * MIN },
      turn: { cls: 'urgent', since: T0 - 31 * MIN },
      running: [att(101, 'qwen', SECOND, 'running', { ago: 31 }), att(102, 'flash', OWNER, 'parked', { ago: 40 })],
      ready: [rdy(1, 'flash', OWNER, { ago: 40 })] },
    turn: { cls: 'urgent', since: T0 - 31 * MIN } },
  { name: 'patient under its max wait, counted from the urgent turn start, keeps waiting', in: {
      models: [view('qwen'), off('flash')], leaseHeldSince: { qwen: T0 - 20 * MIN }, turn: { cls: 'urgent', since: T0 - 20 * MIN },
      running: [att(101, 'qwen', SECOND, 'running', { ago: 20 })], ready: [rdy(1, 'flash', OWNER, { ago: 40 })] },
    turn: { cls: 'urgent', since: T0 - 20 * MIN } },
  { name: 'the reverse ends when urgent work reaches its max wait', in: {
      models: [view('flash'), off('qwen')], leaseHeldSince: { flash: T0 - 6 * MIN }, turn: { cls: 'patient', since: T0 - 6 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 6 }), att(102, 'qwen', SECOND, 'held', { ago: 6 })] },
    hold: [101], release: [102], turn: { cls: 'urgent', since: T0 } },
  { name: 'the reverse holds while urgent is under its max wait', in: {
      models: [view('flash'), off('qwen')], leaseHeldSince: { flash: T0 - 4 * MIN }, turn: { cls: 'patient', since: T0 - 4 * MIN },
      running: [att(101, 'flash', OWNER, 'running', { ago: 4 }), att(102, 'qwen', SECOND, 'held', { ago: 4 })] },
    turn: { cls: 'patient', since: T0 - 4 * MIN } },
  { name: 'the reverse ends when patient work drains', in: {
      models: [view('flash'), off('qwen')], turn: { cls: 'patient', since: T0 - MIN },
      running: [att(102, 'qwen', SECOND, 'held', { ago: 1 })] },
    release: [102], turn: null },
  { name: 'no contention: turn null', in: { models: [view('qwen')], turn: { cls: 'urgent', since: T0 - MIN }, ready: [rdy(1, 'qwen', OWNER)] },
    launch: [1], turn: null },
  { name: 'an account missing from accounts is patient', in: {
      models: [view('flash'), off('qwen')], leaseHeldSince: { flash: T0 - MIN },
      running: [att(101, 'flash', SECOND, 'running', { ago: 1 })], ready: [rdy(1, 'qwen', 'guest')] },
    turn: { cls: 'urgent', since: T0 } },
  { name: "the loser's in-flight attempt on a non-resident model with no limit is held (R2)", in: {
      models: [view('qwen'), off('flash', { slots: null, maxParallel: null, limitError: 'x' })],
      running: [att(201, 'qwen', SECOND, 'running'), att(101, 'flash', OWNER, 'running')], ready: [rdy(1, 'qwen', OWNER)] },
    hold: [101], launch: [1], turn: { cls: 'urgent', since: T0 } },
  { name: "the turn class waiting on a loading model with no limit: the loser starts nothing incompatible (R2)", in: {
      models: [view('qwen'), off('flash', { state: 'loading', slots: null, maxParallel: null, limitError: 'x' })],
      running: [att(201, 'flash', SECOND, 'waiting')], ready: [rdy(1, 'qwen', OWNER)] },
    turn: { cls: 'urgent', since: T0 } },
  { name: "the turn class waiting on a resident model still loading with no limit: it still counts; the loser waits (R6)", in: {
      models: [off('qwen'), view('flash', { state: 'loading', slots: null, maxParallel: null, limitError: 'x' })],
      leaseHeldSince: { flash: T0 - MIN }, turn: { cls: 'urgent', since: T0 - MIN },
      running: [att(201, 'flash', SECOND, 'waiting', { ago: 1 }), att(101, 'qwen', OWNER, 'held', { ago: 1 })] },
    turn: { cls: 'urgent', since: T0 - MIN } },
  { name: 'in-flight work on a model the router does not list makes no contention and blocks nothing (R2)', in: {
      models: [view('qwen')], running: [att(201, 'ghost', SECOND, 'waiting')], ready: [rdy(1, 'qwen', OWNER)] },
    launch: [1], turn: null },
]));
