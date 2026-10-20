// Item 1a smoke test: the vendored ESA package resolves, and src/domain.ts carries the
// shared vocabulary of STEP-1-PLAN.md §2.1 (DESIGN.md §4 States, §0 park).
//
// src/domain.ts is imported dynamically inside its own tests so the ESA tests run (and
// pass) before the implementer has written it. `tsc -p .` is `npm run check`, not a test.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, RouterClient, RouterError, RouterAuthError, loadConfig, DEFAULT_CONFIG } from 'external-subagents/core';

const isClass = (f: unknown): boolean =>
  typeof f === 'function' && /^class[\s{]/.test(Function.prototype.toString.call(f));

describe('external-subagents/core import', () => {
  it('resolves Engine, RouterClient and loadConfig', () => {
    assert.equal(typeof Engine, 'function');
    assert.equal(typeof RouterClient, 'function');
    assert.equal(typeof loadConfig, 'function');
    assert.equal(typeof DEFAULT_CONFIG, 'object');
  });

  it('Engine and RouterClient are classes', () => {
    assert.ok(isClass(Engine), 'Engine is a class');
    assert.ok(isClass(RouterClient), 'RouterClient is a class');
  });

  it('RouterAuthError is a RouterError', () => {
    assert.ok(new RouterAuthError('x', 401) instanceof RouterError);
  });
});

describe('domain (STEP-1-PLAN §2.1)', () => {
  const expectedStates = [
    'queued', 'ready', 'assigned', 'running', 'done', 'failed', 'dep-failed',
    'needs-input', 'needs-approval', 'escalated', 'cancelled',
  ];

  it('TASK_STATES has the 11 task states, in order, without duplicates', async () => {
    const { TASK_STATES } = await import('./../src/domain.ts');
    assert.deepEqual([...TASK_STATES], expectedStates);
    assert.equal(new Set(TASK_STATES).size, 11);
  });

  it('TERMINAL is exactly done, failed, cancelled', async () => {
    const { TERMINAL } = await import('./../src/domain.ts');
    assert.deepEqual([...TERMINAL].sort(), ['cancelled', 'done', 'failed']);
  });

  it('PARKED is exactly needs-input, needs-approval', async () => {
    const { PARKED } = await import('./../src/domain.ts');
    assert.deepEqual([...PARKED].sort(), ['needs-approval', 'needs-input']);
  });

  it('TERMINAL and PARKED are disjoint subsets of TASK_STATES; dep-failed and escalated are neither', async () => {
    const { TASK_STATES, TERMINAL, PARKED } = await import('./../src/domain.ts');
    const all = new Set<string>(TASK_STATES);
    for (const s of TERMINAL) assert.ok(all.has(s), `${s} is a task state`);
    for (const s of PARKED) {
      assert.ok(all.has(s), `${s} is a task state`);
      assert.ok(!TERMINAL.has(s), `${s} is not terminal`);
    }
    for (const s of ['dep-failed', 'escalated'] as const) {
      assert.ok(!TERMINAL.has(s) && !PARKED.has(s), `${s} is neither terminal nor parked`);
    }
  });
});
