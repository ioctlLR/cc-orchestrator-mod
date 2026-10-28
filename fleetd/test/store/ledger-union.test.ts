// Regression rows for the 7c implementation review (try 1, G360): LedgerRepo.activeMs is a running union kept per
// store and attempt, updated by add and close, and always equal to activeMsOf over the attempt's rows; a write inside
// an outer transaction that rolls back leaves no trace in it. AttemptRepo.end recomputes from the rows and counts a
// request or tool span still open at the end up to the end.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LedgerRepo, type LedgerKind } from '../../src/store/ledger.ts';
import { activeMsOf } from '../../src/watch/active-time.ts';
import { rig } from '../esa/backend-rig.ts';
import { testsSpec } from '../esa/backend-rig.ts';

async function world() {
  const r = rig();
  const { spec } = await testsSpec(r);
  return { r, store: r.h.store, attempt: spec.attemptId };
}

describe('review regressions: the running union (G360)', () => {
  it('equals activeMsOf over the rows through adds, closes and reads from two repos', async () => {
    const { store, attempt } = await world();
    const a = new LedgerRepo(store);
    const b = new LedgerRepo(store);
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const kinds: LedgerKind[] = ['request', 'tool', 'hold', 'park', 'lease-wait'];
    const open: number[] = [];
    assert.equal(a.activeMs(attempt), 0);
    for (let i = 0; i < 300; i++) {
      const kind = kinds[rnd(kinds.length)]!;
      const s = rnd(10_000);
      if (rnd(4) === 0) open.push(a.add({ attempt, kind, started_at: s }));
      else b.add({ attempt, kind, started_at: s, ended_at: s + rnd(300) - 20 });
      if (open.length > 0 && rnd(3) === 0) b.close(open.shift()!, s + rnd(500));
      if (i % 25 === 0) {
        const want = activeMsOf(a.forAttempt(attempt));
        assert.equal(a.activeMs(attempt), want, `step ${i}`);
        assert.equal(b.activeMs(attempt), want, `step ${i}, the other repo`);
      }
    }
    assert.equal(new LedgerRepo(store).activeMs(attempt), activeMsOf(a.forAttempt(attempt)));
  });

  it('a write in an outer transaction that rolls back is not counted', async () => {
    const { store, attempt } = await world();
    const l = new LedgerRepo(store);
    l.add({ attempt, kind: 'request', started_at: 0, ended_at: 100 });
    assert.equal(l.activeMs(attempt), 100);
    assert.throws(() => store.tx(() => {
      l.add({ attempt, kind: 'tool', started_at: 200, ended_at: 500 });
      throw new Error('roll back');
    }));
    assert.equal(l.activeMs(attempt), 100);
    l.add({ attempt, kind: 'tool', started_at: 100, ended_at: 150 });
    assert.equal(l.activeMs(attempt), 150);
  });

  it('AttemptRepo.end counts a span still open at the end up to the end', async () => {
    const { r, store, attempt } = await world();
    const l = new LedgerRepo(store);
    const now = r.h.clock.now();
    l.add({ attempt, kind: 'request', started_at: now - 100, ended_at: now - 60 });
    l.add({ attempt, kind: 'tool', started_at: now - 50 });
    l.add({ attempt, kind: 'hold', started_at: now - 1000 });
    store.attempts.end(attempt, { state: 'cancelled', ended_by: 'cancel' });
    assert.equal(store.attempts.get(attempt)?.active_ms, 40 + 50);
  });
});
