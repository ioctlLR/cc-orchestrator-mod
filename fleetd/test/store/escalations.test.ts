// EscalationRepo (STEP-1-PLAN.md §2.3 `escalations` columns, named only; DESIGN §4 Escalation
// ladder, G19).
//
// Methods chosen:
//   create(e: { task, trigger: unknown, rung: Rung }): number   -- state 'open', created_at now
//   get(id): EscalationRow | undefined     -- trigger and resolution parsed
//   open(task?): EscalationRow[]           -- open escalations, all or of one task, by id
//   setRung(id, rung): void                -- climbs the ladder; throws unless open
//   resolve(id, resolution: unknown): void -- state 'resolved', resolved_at now; throws unless open
// escalations.task has no FK, so task ids here are plain numbers.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

describe('escalations', () => {
  it('create then get', () => {
    clock.advance(2);
    const id = store.escalations.create({ task: 5, trigger: { kind: 'rounds', round: 'test' }, rung: 'fleetd' });
    const e = store.escalations.get(id);
    assert.ok(e);
    assert.equal(e.task, 5);
    assert.deepEqual(e.trigger, { kind: 'rounds', round: 'test' });
    assert.equal(e.rung, 'fleetd');
    assert.equal(e.state, 'open');
    assert.equal(e.created_at, T0 + 2);
    assert.equal(e.resolution, null);
    assert.equal(e.resolved_at, null);
    assert.equal(store.escalations.get(999), undefined);
  });

  it('setRung climbs the ladder', () => {
    const id = store.escalations.create({ task: 5, trigger: { kind: 'blocked' }, rung: 'fleetd' });
    store.escalations.setRung(id, 'judge');
    store.escalations.setRung(id, 'fable');
    assert.equal(store.escalations.get(id)?.rung, 'fable');
  });

  it('resolve once; resolving again or climbing after throws', () => {
    const id = store.escalations.create({ task: 5, trigger: { kind: 'attempts' }, rung: 'judge' });
    clock.advance(30);
    store.escalations.resolve(id, { decision: 'send-back', target: 'facts' });
    const e = store.escalations.get(id);
    assert.equal(e?.state, 'resolved');
    assert.deepEqual(e?.resolution, { decision: 'send-back', target: 'facts' });
    assert.equal(e?.resolved_at, T0 + 30);
    assert.throws(() => store.escalations.resolve(id, {}));
    assert.throws(() => store.escalations.setRung(id, 'user'));
    assert.throws(() => store.escalations.setRung(id + 100, 'user'), /unknown escalation/);
    assert.throws(() => store.escalations.setRung(id, 'user'), /not open/);
  });

  it('open lists open escalations, all or of one task', () => {
    const a = store.escalations.create({ task: 5, trigger: {}, rung: 'fleetd' });
    const b = store.escalations.create({ task: 6, trigger: {}, rung: 'fleetd' });
    const c = store.escalations.create({ task: 5, trigger: {}, rung: 'fleetd' });
    store.escalations.resolve(c, {});
    assert.deepEqual(store.escalations.open().map((r: { id: number }) => r.id), [a, b]);
    assert.deepEqual(store.escalations.open(5).map((r: { id: number }) => r.id), [a]);
  });
});
