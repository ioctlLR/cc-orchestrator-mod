// The FakeClock test helper (test/helpers/clock.ts), whose header states the semantics.
// It needs nothing from src/ at runtime (the Clock import there is type-only).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Clock } from '../../src/util/clock.ts';
import { FakeClock } from '../helpers/clock.ts';

describe('FakeClock', () => {
  it('is a Clock and starts at the given time', () => {
    const clock: Clock = new FakeClock(1_000);
    assert.equal(clock.now(), 1_000);
    assert.equal(new FakeClock().now(), 0);
  });

  it('fires nothing until advance, then fires due timers in deadline order', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    c.setTimeout(() => seen.push('30'), 30);
    c.setTimeout(() => seen.push('10'), 10);
    c.setTimeout(() => seen.push('20'), 20);
    assert.deepEqual(seen, []);
    c.advance(25);
    assert.deepEqual(seen, ['10', '20']);
    assert.equal(c.now(), 25);
    c.advance(5);
    assert.deepEqual(seen, ['10', '20', '30']);
    assert.equal(c.pending, 0);
  });

  it('fires timers with the same deadline in scheduling order', () => {
    const c = new FakeClock();
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) c.setTimeout(() => seen.push(i), 10);
    c.advance(10);
    assert.deepEqual(seen, [0, 1, 2, 3, 4]);
  });

  it('reports the deadline as now() inside a callback, and start + ms after advance', () => {
    const c = new FakeClock(100);
    const at: number[] = [];
    c.setTimeout(() => at.push(c.now()), 7);
    c.setTimeout(() => at.push(c.now()), 40);
    c.advance(50);
    assert.deepEqual(at, [107, 140]);
    assert.equal(c.now(), 150);
  });

  it('fires a timer scheduled from a callback when it falls inside the same advance', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    c.setTimeout(() => {
      seen.push(`outer@${c.now()}`);
      c.setTimeout(() => seen.push(`inner@${c.now()}`), 5);
      c.setTimeout(() => seen.push(`late@${c.now()}`), 50);
    }, 10);
    c.advance(20);
    assert.deepEqual(seen, ['outer@10', 'inner@15']);
    c.advance(40);
    assert.deepEqual(seen, ['outer@10', 'inner@15', 'late@60']);
  });

  it('fires a zero or negative timeout on the next advance, even advance(0)', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    c.setTimeout(() => seen.push('zero'), 0);
    c.setTimeout(() => seen.push('neg'), -5);
    assert.deepEqual(seen, []);
    c.advance(0);
    assert.deepEqual(seen, ['zero', 'neg']);
  });

  it('repeats an interval from its deadline until cleared', () => {
    const c = new FakeClock();
    const at: number[] = [];
    const h = c.setInterval(() => at.push(c.now()), 10);
    c.advance(35);
    assert.deepEqual(at, [10, 20, 30]);
    c.advance(5);
    assert.deepEqual(at, [10, 20, 30, 40]);
    c.clearInterval(h);
    c.advance(100);
    assert.deepEqual(at, [10, 20, 30, 40]);
    assert.equal(c.pending, 0);
  });

  it('interleaves intervals and timeouts by deadline', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    c.setInterval(() => seen.push(`i@${c.now()}`), 10);
    c.setTimeout(() => seen.push(`t@${c.now()}`), 15);
    c.advance(30);
    assert.deepEqual(seen, ['i@10', 't@15', 'i@20', 'i@30']);
  });

  it('clamps an interval of 0 to 1 ms instead of looping', () => {
    const c = new FakeClock();
    let n = 0;
    c.setInterval(() => n++, 0);
    c.advance(5);
    assert.equal(n, 5);
  });

  it('never fires a cleared timeout', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    const a = c.setTimeout(() => seen.push('a'), 10);
    c.setTimeout(() => seen.push('b'), 10);
    c.clearTimeout(a);
    c.advance(20);
    assert.deepEqual(seen, ['b']);
  });

  it('honours a clear made from inside another callback in the same advance', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    const later = c.setTimeout(() => seen.push('later'), 20);
    c.setTimeout(() => {
      seen.push('first');
      c.clearTimeout(later);
    }, 10);
    c.advance(30);
    assert.deepEqual(seen, ['first']);
  });

  it('stops an interval that clears itself from its own callback', () => {
    const c = new FakeClock();
    let n = 0;
    const h = c.setInterval(() => {
      n++;
      if (n === 2) c.clearInterval(h);
    }, 10);
    c.advance(100);
    assert.equal(n, 2);
  });

  it('treats clearing an unknown, fired or foreign handle as a no-op', () => {
    const c = new FakeClock();
    const other = new FakeClock();
    const fired = c.setTimeout(() => {}, 1);
    c.advance(1);
    const live = c.setTimeout(() => {}, 10);
    c.clearTimeout(fired);
    c.clearTimeout({});
    c.clearInterval(other.setTimeout(() => {}, 1));
    assert.equal(c.pending, 1);
    c.clearTimeout(live);
    assert.equal(c.pending, 0);
  });

  it('gives each timer a distinct handle', () => {
    const c = new FakeClock();
    const a = c.setTimeout(() => {}, 1);
    const b = c.setTimeout(() => {}, 1);
    assert.notEqual(a, b);
  });

  it('rejects a negative advance', async () => {
    const c = new FakeClock();
    assert.throws(() => c.advance(-1), RangeError);
    await assert.rejects(c.advanceAsync(-1), RangeError);
    assert.equal(c.now(), 0);
  });

  it('stops at the deadline of a throwing callback and resumes on the next advance', () => {
    const c = new FakeClock();
    const seen: string[] = [];
    let ticks = 0;
    c.setInterval(() => ticks++, 10);
    c.setTimeout(() => {
      throw new Error('boom');
    }, 15);
    c.setTimeout(() => seen.push(`after@${c.now()}`), 25);

    assert.throws(() => c.advance(100), /boom/);
    assert.equal(c.now(), 15, 'now() is the throwing timer\'s deadline');
    assert.equal(ticks, 1);
    assert.equal(c.pending, 2, 'the interval and the later timeout are still pending');

    c.advance(15);
    assert.deepEqual(seen, ['after@25']);
    assert.equal(ticks, 3);
    assert.equal(c.now(), 30);
  });
});

describe('FakeClock.advanceAsync', () => {
  it('lets a callback await, then re-arm within the window, and fires the re-armed timer', async () => {
    const c = new FakeClock();
    const at: number[] = [];
    const tick = async (): Promise<void> => {
      at.push(c.now());
      await Promise.resolve();
      await Promise.resolve('settled');
      c.setTimeout(() => void tick(), 10);
    };
    c.setTimeout(() => void tick(), 10);

    await c.advanceAsync(35);
    assert.deepEqual(at, [10, 20, 30]);
    assert.equal(c.now(), 35);
    assert.equal(c.pending, 1);
  });

  it('plain advance does not see a timer re-armed after an await (why advanceAsync exists)', () => {
    const c = new FakeClock();
    const at: number[] = [];
    const tick = async (): Promise<void> => {
      at.push(c.now());
      await Promise.resolve();
      c.setTimeout(() => void tick(), 10);
    };
    c.setTimeout(() => void tick(), 10);
    c.advance(35);
    assert.deepEqual(at, [10]);
  });

  it('fires in deadline order, and now() is each deadline inside its callback', async () => {
    const c = new FakeClock(1_000);
    const seen: string[] = [];
    c.setTimeout(() => seen.push(`b@${c.now()}`), 20);
    c.setTimeout(() => seen.push(`a@${c.now()}`), 5);
    c.setInterval(() => seen.push(`i@${c.now()}`), 15);
    await c.advanceAsync(30);
    assert.deepEqual(seen, ['a@1005', 'i@1015', 'b@1020', 'i@1030']);
    assert.equal(c.now(), 1_030);
  });

  it('rejects on a throwing callback, leaving now() at its deadline', async () => {
    const c = new FakeClock();
    c.setTimeout(() => {
      throw new Error('boom');
    }, 7);
    c.setTimeout(() => {}, 9);
    await assert.rejects(c.advanceAsync(50), /boom/);
    assert.equal(c.now(), 7);
    assert.equal(c.pending, 1);
  });
});
