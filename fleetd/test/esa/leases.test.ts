// Sub-item 1d: LeasePool, fleetd's one shared lease per model (STEP-2-PLAN §2.2, §3 "1d"; DESIGN §2a X4,
// §5 "Leases arbitrate the GPU"; ESA R5). A fake engine and fake SharedLease (test/helpers/fake-shared-lease.ts)
// stand in for ESA: the router's facts arrive as LeaseEvents fired on the handle, as ESA's SharedLease emits
// them (dist/lease.d.ts), so no router, fake or real, is involved.
//
// Seam, ../../src/esa/leases.ts (the sketch of §2.2 plus the members marked "+", which §2.2 should gain):
//
//   import { EventEmitter } from 'node:events';
//   import type { Engine, LeaseEvent, LeaseSummary, SharedLease, Wanted } from 'external-subagents/core';
//   import type { Clock } from '../util/clock.ts';
//
//   export interface LeaseWaiting { position?: number; ahead?: LeaseSummary[] }      // +
//   export interface LeaseFacts {                                                    // + SchedInput's two fields
//     wanted: Record<string, Wanted[]>; leaseHeldSince: Record<string, number | null>;
//   }
//   export class LeasePool extends EventEmitter<{
//     wanted: [string, Wanted[]]; waiting: [string, LeaseEvent]; lost: [string];
//     granted: [string]; released: [string];                                         // + 8b ticks on them (P8, P10)
//   }> {
//     constructor(d: { esa: Engine; clock: Clock });                                 // + (only esa.sharedLease is used)
//     for(model: string): SharedLease;          // the engine's handle; 1c passes it as delegate({ lease })
//     heldSince(model: string): number | null;
//     wanted(model: string): Wanted[];          // +
//     waiting(model: string): LeaseWaiting | null;                                   // +
//     facts(): LeaseFacts;                      // +
//     close(): Promise<void>;
//   }
//
// Rules pinned here:
//   L1  for(m) returns esa.sharedLease(m)'s handle, the same one on every call, and listens to it once: one
//       router fact is re-emitted once however often for(m) was called. It never asks for a pinned lease
//       (`pin: true`) and never calls pin(): the lease must go when every job is idle, which the yield of
//       DESIGN §5 (D-P2) relies on.
//   L2  heldSince(m): clock.now() at the first `granted` (LeaseEvent has no time); a further `granted` with no
//       `lost`/`released` between keeps it; `lost` and `released` make it null; a model never asked for: null.
//   L3  `wanted`: the event's wanted_by, unfiltered (fleetd's own `fleetd`/`fleetd/...` holders included: the
//       planner filters them, 8a P10), replaces wanted(m) and is re-emitted as ('wanted', m, list). It is [] at
//       first and after `lost` or `released`.
//   L4  `waiting`: re-emitted as ('waiting', m, ev) with the event unchanged; waiting(m) is its position and
//       ahead until `granted`, `lost` or `released` (then null).
//   L5  `granted`, `lost`, `released` are re-emitted as (type, m).
//   L6  The pool never acts on a lease by itself (R5): no router fact makes it call need, idle, pin, unpin or
//       close. Holding jobs, and so yielding, is the scheduler's (8b).
//   L7  facts(): an entry for every model for() was asked for, built from L2/L3; a copy, so changing it leaves
//       the pool unchanged.
//   L8  close(): close() on every handle once, resolving when all have settled (a rejection included, which
//       it swallows); a fact after close is not re-emitted; for() after close throws an Error whose message
//       contains "closed". close() clears the facts (heldSince null, wanted [], waiting null), since ESA's
//       SharedLease.close() emits no `released`.
//
// G94: fleetd requires a router with leases. On a router without them ESA's SharedLease runs advisory and
// emits no `granted`, so heldSince stays null and no yield (P10) ever fires; that case is not tested here.
//
// Not pinned here: the holder label `fleetd/shared:<model>` (ESA builds it from the engine's
// `requester: 'fleetd'`, set by step 1's makeEngine; 1c's integration test covers it); whether an unchanged repeated `wanted` list is re-emitted (ESA repeats it on
// every renew; re-emitting costs 8b a tick, nothing more).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LeaseEvent, Wanted } from 'external-subagents/core';
import { LeasePool } from '../../src/esa/leases.ts';
import { FakeClock } from '../helpers/clock.ts';
import { FakeEsa, granted, lost, released, waiting, wanted, type FakeSharedLease } from '../helpers/fake-shared-lease.ts';

const T0 = 1_800_000_000_000;
const OWNER_PI = { holder: 'pi:owner', model: 'flash' };
const FLEETD_JOB = { holder: 'fleetd/job-7', model: 'qwen' };

type Seen = [string, string, unknown?];
function setup() {
  const clock = new FakeClock(T0);
  const esa = new FakeEsa();
  const pool = new LeasePool({ esa: esa.asEngine(), clock });
  const seen: Seen[] = [];
  pool.on('wanted', (m: string, w: Wanted[]) => seen.push(['wanted', m, w]));
  pool.on('waiting', (m: string, ev: LeaseEvent) => seen.push(['waiting', m, ev]));
  pool.on('granted', (m: string) => seen.push(['granted', m]));
  pool.on('lost', (m: string) => seen.push(['lost', m]));
  pool.on('released', (m: string) => seen.push(['released', m]));
  return { clock, esa, pool, seen };
}
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
async function fire(l: FakeSharedLease, ev: LeaseEvent): Promise<void> {
  l.fire(ev);
  await flush();
}

describe('LeasePool (1d)', () => {
  it('L1: for() hands out the engine handle, the same one each time, listened to once', async () => {
    const { esa, pool, seen } = setup();
    const a = pool.for('qwen');
    const b = pool.for('qwen');
    pool.for('qwen');
    assert.equal(a, b);
    const l = esa.lease('qwen');
    assert.equal(a as unknown, l);
    await fire(l, granted('qwen'));
    assert.deepEqual(seen, [['granted', 'qwen']], 'one fact, one re-emission');
    assert.notEqual(pool.for('flash'), a, 'one handle per model');
  });

  it('L1: never a pinned lease', () => {
    const { esa, pool } = setup();
    pool.for('qwen');
    pool.for('qwen');
    pool.for('flash');
    assert.ok(esa.sharedLeaseCalls.length > 0);
    for (const c of esa.sharedLeaseCalls) assert.notEqual(c.opts?.pin, true, `pinned ${c.model}`);
    assert.equal(esa.lease('qwen').count('pin') + esa.lease('flash').count('pin'), 0);
  });

  it('L2: heldSince is the clock at the grant, null before it and for an unknown model', async () => {
    const { clock, esa, pool } = setup();
    assert.equal(pool.heldSince('qwen'), null, 'never asked for');
    pool.for('qwen');
    assert.equal(pool.heldSince('qwen'), null, 'asked for, not granted');
    clock.advance(42_000);
    await fire(esa.lease('qwen'), granted('qwen'));
    assert.equal(pool.heldSince('qwen'), T0 + 42_000);
  });

  it('L2: a repeated grant keeps the first time; after a loss the next grant starts it again', async () => {
    const { clock, esa, pool } = setup();
    pool.for('qwen');
    const l = esa.lease('qwen');
    await fire(l, granted('qwen', 'L1'));
    clock.advance(5_000);
    await fire(l, granted('qwen', 'L1'));
    assert.equal(pool.heldSince('qwen'), T0, 'no loss between: still the first grant');
    clock.advance(5_000);
    await fire(l, lost('qwen'));
    assert.equal(pool.heldSince('qwen'), null);
    clock.advance(30_000);
    await fire(l, waiting('qwen', 1, [OWNER_PI]));
    assert.equal(pool.heldSince('qwen'), null, 'queued again is not held');
    await fire(l, granted('qwen', 'L2'));
    assert.equal(pool.heldSince('qwen'), T0 + 40_000);
    clock.advance(1_000);
    await fire(l, released('qwen'));
    assert.equal(pool.heldSince('qwen'), null);
  });

  it('L3/L6: wanted passes wanted_by through unfiltered, replaces it, and the pool does nothing to the lease', async () => {
    const { clock, esa, pool, seen } = setup();
    pool.for('qwen');
    const l = esa.lease('qwen');
    assert.deepEqual(pool.wanted('qwen'), []);
    await fire(l, granted('qwen'));
    clock.advance(600_000); // past yield_min_hold: still not the pool's call
    await fire(l, wanted('qwen', OWNER_PI, FLEETD_JOB));
    assert.deepEqual(pool.wanted('qwen'), [OWNER_PI, FLEETD_JOB]);
    await fire(l, wanted('qwen', FLEETD_JOB));
    assert.deepEqual(pool.wanted('qwen'), [FLEETD_JOB], 'the latest list, not a union');
    assert.deepEqual(seen.filter((s) => s[0] === 'wanted'), [
      ['wanted', 'qwen', [OWNER_PI, FLEETD_JOB]],
      ['wanted', 'qwen', [FLEETD_JOB]],
    ]);
    const acts = l.calls.filter((c) => c.m !== 'id');
    assert.deepEqual(acts, [], 'no need/idle/pin/unpin/close on a router fact (R5)');
    assert.equal(pool.heldSince('qwen'), T0, 'a wanted fact does not touch the hold time');
  });

  it('L4: waiting is re-emitted unchanged and readable until the grant', async () => {
    const { esa, pool, seen } = setup();
    pool.for('flash');
    const l = esa.lease('flash');
    assert.equal(pool.waiting('flash'), null);
    const ev = waiting('flash', 2, [OWNER_PI, { holder: 'esa:other', model: 'flash' }]);
    await fire(l, ev);
    assert.deepEqual(seen, [['waiting', 'flash', ev]]);
    const w = pool.waiting('flash');
    assert.equal(w?.position, 2);
    assert.deepEqual(w?.ahead, [OWNER_PI, { holder: 'esa:other', model: 'flash' }]);
    await fire(l, waiting('flash', 1, [OWNER_PI]));
    assert.equal(pool.waiting('flash')?.position, 1);
    await fire(l, granted('flash'));
    assert.equal(pool.waiting('flash'), null);
  });

  it('L3/L4/L5: lost and released clear the facts and are re-emitted', async () => {
    const { esa, pool, seen } = setup();
    pool.for('qwen');
    const l = esa.lease('qwen');
    await fire(l, granted('qwen'));
    await fire(l, wanted('qwen', OWNER_PI));
    await fire(l, lost('qwen'));
    assert.deepEqual([pool.heldSince('qwen'), pool.wanted('qwen'), pool.waiting('qwen')], [null, [], null]);
    await fire(l, waiting('qwen', 1, [OWNER_PI]));
    await fire(l, released('qwen'));
    assert.deepEqual([pool.heldSince('qwen'), pool.wanted('qwen'), pool.waiting('qwen')], [null, [], null]);
    await fire(l, granted('qwen'));
    await fire(l, wanted('qwen', OWNER_PI));
    await fire(l, released('qwen'));
    assert.deepEqual(pool.wanted('qwen'), [], 'released while wanted');
    assert.deepEqual(seen.map((s) => s[0]), ['granted', 'wanted', 'lost', 'waiting', 'released', 'granted', 'wanted', 'released']);
    assert.ok(seen.every((s) => s[1] === 'qwen'));
    assert.deepEqual(l.calls.filter((c) => c.m !== 'id'), [], 'no need() on a loss: SharedLease re-queues itself');
  });

  it('models are independent', async () => {
    const { clock, esa, pool } = setup();
    pool.for('qwen');
    pool.for('flash');
    await fire(esa.lease('qwen'), granted('qwen'));
    await fire(esa.lease('qwen'), wanted('qwen', OWNER_PI));
    clock.advance(1_000);
    await fire(esa.lease('flash'), waiting('flash', 3));
    assert.deepEqual([pool.heldSince('flash'), pool.wanted('flash')], [null, []]);
    assert.equal(pool.waiting('qwen'), null);
    await fire(esa.lease('flash'), lost('flash'));
    assert.equal(pool.heldSince('qwen'), T0);
    assert.deepEqual(pool.wanted('qwen'), [OWNER_PI]);
  });

  it('L7: facts() covers every model asked for, as a copy', async () => {
    const { clock, esa, pool } = setup();
    assert.deepEqual(pool.facts(), { wanted: {}, leaseHeldSince: {} });
    pool.for('qwen');
    pool.for('flash');
    clock.advance(7_000);
    await fire(esa.lease('qwen'), granted('qwen'));
    await fire(esa.lease('qwen'), wanted('qwen', OWNER_PI));
    const f: { wanted: Record<string, Wanted[]>; leaseHeldSince: Record<string, number | null> } = pool.facts();
    assert.deepEqual({ ...f }, { wanted: { qwen: [OWNER_PI], flash: [] }, leaseHeldSince: { qwen: T0 + 7_000, flash: null } });
    f.wanted.qwen!.push({ holder: 'x', model: 'y' } as Wanted);
    f.leaseHeldSince.qwen = 0;
    f.wanted.flash = [OWNER_PI];
    assert.deepEqual(pool.facts(), { wanted: { qwen: [OWNER_PI], flash: [] }, leaseHeldSince: { qwen: T0 + 7_000, flash: null } });
    assert.deepEqual(pool.wanted('qwen'), [OWNER_PI]);
  });

  it('L8: close() closes every handle once and waits for them; nothing after it', async () => {
    const { esa, pool, seen } = setup();
    pool.for('qwen');
    pool.for('flash');
    let finish!: () => void;
    esa.lease('qwen').closeResult = new Promise<void>((r) => { finish = r; });
    esa.lease('flash').closeResult = Promise.reject(new Error('router gone'));
    esa.lease('flash').closeResult.catch(() => {});
    let done = false;
    const closing = pool.close().then(() => { done = true; });
    await flush();
    assert.equal(done, false, 'waits for the slow handle');
    finish();
    await closing;
    assert.equal(esa.lease('qwen').count('close'), 1);
    assert.equal(esa.lease('flash').count('close'), 1);
    await fire(esa.lease('qwen'), granted('qwen'));
    await fire(esa.lease('flash'), wanted('flash', OWNER_PI));
    assert.deepEqual(seen, [], 'facts after close are not re-emitted');
    assert.throws(() => pool.for('qwen'), /closed/);
  });

  it('L8: close() clears the facts (SharedLease.close() emits no `released`)', async () => {
    const { esa, pool } = setup();
    pool.for('qwen');
    pool.for('flash');
    await fire(esa.lease('qwen'), granted('qwen'));
    await fire(esa.lease('qwen'), wanted('qwen', OWNER_PI));
    await fire(esa.lease('flash'), waiting('flash', 2, [OWNER_PI]));
    await pool.close();
    assert.deepEqual([pool.heldSince('qwen'), pool.wanted('qwen'), pool.waiting('qwen')], [null, [], null]);
    assert.deepEqual([pool.heldSince('flash'), pool.wanted('flash'), pool.waiting('flash')], [null, [], null]);
    const f: { wanted: Record<string, Wanted[]>; leaseHeldSince: Record<string, number | null> } = pool.facts();
    assert.ok(Object.values(f.leaseHeldSince).every((v) => v === null), 'no model held after close');
    assert.ok(Object.values(f.wanted).every((w) => w.length === 0), 'no wanted after close');
  });
});
