// src/util/clock.ts: the Clock seam and realClock.
//
//   export type TimerHandle = object;
//   export interface Clock {
//     now(): number;                                        // epoch ms, as Date.now()
//     setTimeout(fn: () => void, ms: number): TimerHandle;
//     clearTimeout(h: TimerHandle): void;
//     setInterval(fn: () => void, ms: number): TimerHandle;
//     clearInterval(h: TimerHandle): void;
//   }
//   export const realClock: Clock;                          // Date.now and the global timers
//
// The waits below are a few real milliseconds; every assertion holds whatever the
// scheduler's jitter.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { realClock, type Clock } from '../../src/util/clock.ts';

describe('realClock', () => {
  it('is a Clock whose now() is Date.now()', () => {
    const clock: Clock = realClock;
    const before = Date.now();
    const t = clock.now();
    const after = Date.now();
    assert.ok(t >= before && t <= after, `${t} within [${before}, ${after}]`);
  });

  it('fires a timeout once', async () => {
    let n = 0;
    realClock.setTimeout(() => n++, 1);
    await sleep(30);
    assert.equal(n, 1);
  });

  it('never fires a cleared timeout', async () => {
    let n = 0;
    const h = realClock.setTimeout(() => n++, 5);
    realClock.clearTimeout(h);
    await sleep(30);
    assert.equal(n, 0);
  });

  it('repeats an interval until cleared', { timeout: 5_000 }, async () => {
    let n = 0;
    const h = realClock.setInterval(() => n++, 2);
    while (n < 3) await sleep(5);
    realClock.clearInterval(h);
    const stopped = n;
    await sleep(30);
    assert.equal(n, stopped);
  });
});
