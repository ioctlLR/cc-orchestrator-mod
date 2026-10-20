// 8a planner over time with a FakeClock (P3, P7, P8, P9 together). Seams and pins: ./helpers.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReadyItem, RunningItem, SchedInput } from '../../src/scheduler/plan.ts';
import type { WaitClass } from '../../src/domain.ts';
import { FakeClock } from '../helpers/clock.ts';
import { input, MIN, OWNER, rdy, run, SECOND, T0, view } from './helpers.ts';

// A one-GPU world: a model is resident while it has running attempts; leaseHeldSince is when that began.
// Every launched task is refilled by a fresh ready task of the same model and account, so contention never ends.
function simulate(o: { ticks: number; maxParallel: number; seeds: ReadyItem[]; accounts?: Record<string, WaitClass> }) {
  const clock = new FakeClock(T0);
  let ready = o.seeds.map((r) => ({ ...r }));
  let running: RunningItem[] = [];
  let resident = new Set<string>();
  const leaseSince: Record<string, number | null> = {};
  let turn: SchedInput['turn'] = null;
  let nextAttempt = 500;
  let nextTask = 9000;
  const ids = [...new Set(o.seeds.map((r) => r.model))];
  const timeline: string[] = [];
  for (let t = 0; t < o.ticks; t++) {
    const now = clock.now();
    const d = run(input({ now, ready, running, turn, accounts: o.accounts ?? { [OWNER]: 'patient', [SECOND]: 'urgent' },
      models: ids.map((id) => view(id, { resident: resident.has(id), maxParallel: o.maxParallel })),
      leaseHeldSince: Object.fromEntries(ids.map((id) => [id, leaseSince[id] ?? null])) }));
    const held = new Set(d.hold.map((h) => h.attempt));
    const released = new Set(d.release);
    running = running.map((r) => held.has(r.attempt) ? { ...r, state: 'held' as const, since: now }
      : released.has(r.attempt) ? { ...r, state: 'running' as const, since: now, lastActive: now } : r);
    for (const task of d.launch) {
      const r = ready.find((x) => x.task === task);
      assert.ok(r, `launched an unknown task ${task}`);
      ready = ready.filter((x) => x.task !== task);
      running.push({ attempt: nextAttempt++, task, root: r.root, model: r.model, account: r.account, priority: r.priority, state: 'running', since: now, lastActive: now });
      const fresh = nextTask++;
      ready.push({ ...r, task: fresh, root: fresh, since: now });
    }
    const live = new Set(running.filter((r) => r.state === 'running').map((r) => r.model));
    assert.ok(live.size <= 1, `tick ${t}: two models running on one GPU: ${[...live].join(', ')}`);
    for (const id of ids) leaseSince[id] = live.has(id) ? (leaseSince[id] ?? now) : null;
    if (live.size) resident = live;
    turn = d.turn;
    const who = running.filter((r) => r.state === 'running');
    timeline.push(who.length ? `${who[0]!.model}/${who[0]!.account}` : '-');
    clock.advance(MIN);
  }
  return timeline;
}
function stretches(timeline: string[]): [string, number][] {
  const out: [string, number][] = [];
  for (const x of timeline) {
    const last = out.at(-1);
    if (last && last[0] === x) last[1]++;
    else out.push([x, 1]);
  }
  return out;
}

describe('over time (FakeClock)', () => {
  it('steady contention alternates 30 min of urgent work with 5 min of patient work', () => {
    const tl = simulate({ ticks: 140, maxParallel: 1, seeds: [rdy(1, 'qwen', SECOND), rdy(2, 'flash', OWNER)] });
    assert.deepEqual(stretches(tl).slice(0, 7), [
      ['qwen/second', 30], ['flash/owner', 5], ['qwen/second', 30], ['flash/owner', 5],
      ['qwen/second', 30], ['flash/owner', 5], ['qwen/second', 30],
    ]);
  });
  it('one class on two models alternates every swap_quantum, with no flip-flop between', () => {
    // Equal work, priority and age: qwen starts, on its lower load time (P7).
    const tl = simulate({ ticks: 45, maxParallel: 1, seeds: [rdy(1, 'qwen', OWNER), rdy(2, 'flash', OWNER)] });
    assert.deepEqual(stretches(tl).slice(0, 4), [['qwen/owner', 10], ['flash/owner', 10], ['qwen/owner', 10], ['flash/owner', 10]]);
  });
});
