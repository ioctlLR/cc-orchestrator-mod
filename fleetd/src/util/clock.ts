// Clock seam: the timer/time interface every time-dependent module takes, and realClock, the Date.now + global timers implementation (FakeClock in test/helpers/clock.ts implements the same interface).

export type TimerHandle = object;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(h: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(h: TimerHandle): void;
}

// Arrow functions so the methods work detached: `const { now } = realClock`.
export const realClock: Clock = {
  now: (): number => Date.now(),
  setTimeout: (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
  clearTimeout: (h: TimerHandle): void => { clearTimeout(h as NodeJS.Timeout); },
  setInterval: (fn: () => void, ms: number): TimerHandle => setInterval(fn, ms),
  clearInterval: (h: TimerHandle): void => { clearInterval(h as NodeJS.Timeout); },
};
