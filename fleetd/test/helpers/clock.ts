// FakeClock: a deterministic Clock for every time-dependent module (liveness sweeper,
// monitors, aged-ask issues).
//
// Seam it implements (src/util/clock.ts, written by the implementer):
//
//   export type TimerHandle = object;            // NodeJS.Timeout is an object; so is a fake handle
//   export interface Clock {
//     now(): number;                             // epoch milliseconds
//     setTimeout(fn: () => void, ms: number): TimerHandle;
//     clearTimeout(h: TimerHandle): void;
//     setInterval(fn: () => void, ms: number): TimerHandle;
//     clearInterval(h: TimerHandle): void;
//   }
//   export const realClock: Clock;               // Date.now and the global timers
//
// Semantics (test/util/fake-clock.test.ts asserts them):
// - Time moves only through advance(ms). advance(ms) with ms < 0 throws a RangeError.
// - Timers fire in deadline order; timers with the same deadline fire in the order they
//   were scheduled.
// - Inside a callback, now() is that timer's deadline. After advance(ms), now() is the
//   start time plus ms.
// - A timer scheduled from a callback whose deadline falls inside the current advance
//   window fires during that same advance.
// - A timeout with ms <= 0 fires on the next advance (even advance(0)). An interval re-arms
//   from its deadline (deadline + ms), and an interval's ms is clamped to at least 1.
// - Clearing a timer (from outside or from any callback, its own included) means it never
//   fires again. Clearing an unknown, already-fired or foreign handle is a no-op.
// - A callback that throws stops the advance: the error propagates out of advance (or
//   rejects advanceAsync), now() stays at the throwing timer's deadline, a timeout that threw
//   is gone, an interval that threw is already re-armed, and the timers not yet fired stay
//   pending, so a later advance picks up from there.
// - advanceAsync(ms) is advance(ms) for callbacks that await: after each firing it waits for
//   one macrotask turn (setImmediate, so every queued microtask runs first), then looks for
//   the next due timer, so a callback that awaits a settled promise and then re-arms within
//   the window fires again in the same call. It does not await a callback's returned promise
//   (real timers don't), and fake time never moves while a callback is waiting on real I/O.

import type { Clock, TimerHandle } from '../../src/util/clock.ts';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Timer {
  handle: TimerHandle;
  fn: () => void;
  due: number;
  seq: number;
  every: number | null;
}

export class FakeClock implements Clock {
  #now: number;
  #seq = 0;
  #timers = new Map<TimerHandle, Timer>();

  constructor(start = 0) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    return this.#add(fn, Math.max(0, ms), null);
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    const every = Math.max(1, ms);
    return this.#add(fn, every, every);
  }

  clearTimeout(h: TimerHandle): void {
    this.#timers.delete(h);
  }

  clearInterval(h: TimerHandle): void {
    this.#timers.delete(h);
  }

  /** Timers still scheduled. */
  get pending(): number {
    return this.#timers.size;
  }

  /** Move time forward by ms, firing every timer that falls due on the way. */
  advance(ms: number): void {
    const end = this.#end(ms);
    for (let next = this.#nextDue(end); next; next = this.#nextDue(end)) this.#fire(next);
    this.#now = end;
  }

  /** advance(ms), with one macrotask turn after each firing (see the header). */
  async advanceAsync(ms: number): Promise<void> {
    const end = this.#end(ms);
    await flush();
    for (let next = this.#nextDue(end); next; next = this.#nextDue(end)) {
      this.#fire(next);
      await flush();
    }
    this.#now = end;
  }

  #end(ms: number): number {
    if (!(ms >= 0)) throw new RangeError(`FakeClock.advance: ms must be >= 0, got ${ms}`);
    return this.#now + ms;
  }

  #fire(t: Timer): void {
    this.#now = t.due;
    if (t.every === null) {
      this.#timers.delete(t.handle);
    } else {
      t.due += t.every;
      t.seq = this.#seq++;
    }
    t.fn();
  }

  #add(fn: () => void, delay: number, every: number | null): TimerHandle {
    const handle: TimerHandle = Object.freeze({ fakeTimer: this.#seq });
    this.#timers.set(handle, { handle, fn, due: this.#now + delay, seq: this.#seq++, every });
    return handle;
  }

  #nextDue(end: number): Timer | undefined {
    let best: Timer | undefined;
    for (const t of this.#timers.values()) {
      if (t.due > end) continue;
      if (!best || t.due < best.due || (t.due === best.due && t.seq < best.seq)) best = t;
    }
    return best;
  }
}
