// Sub-item 7b: per-model limits (DESIGN §5 "Per-model limits", ruled 2026-10-19; STEP-1-PLAN §2.7, §3 7b
// "limits", §7 G24).
//
// Contract this file relies on, from ../../src/router/limits.ts:
//   export function maxParallel(model: string, slots: number | null, cfg?: LocalModelConfig):
//     { value: number } | { error: string };
//
// Rules pinned here that DESIGN.md and the plan leave implicit:
//   - An endpoints.json `max_parallel` for the model always wins, whatever `slots` says (it is the owner's
//     choice, even above slots − 1). A LocalModelConfig without `max_parallel` (only max_total, say) is no
//     override.
//   - With no override: slots ≥ 2 → slots − 1. slots null, 1 or 0 → the error (G24 treats 0 like null).
//   - The error text contains exactly "set max_parallel in endpoints.json for <model>" (the band shows it).
//   - Through the views (test/router/discovery.test.ts): an error becomes ModelView.maxParallel null with
//     ModelView.limitError the error text; a value becomes maxParallel with no limitError.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { maxParallel } from '../../src/router/limits.ts';

const M = 'Qwen3.6-35B-A3B';
const ERR = `set max_parallel in endpoints.json for ${M}`;

function value(r: { value: number } | { error: string }): number {
  assert.ok('value' in r, `expected a value, got ${JSON.stringify(r)}`);
  assert.equal('error' in r, false);
  return r.value;
}

function error(r: { value: number } | { error: string }): string {
  assert.ok('error' in r, `expected an error, got ${JSON.stringify(r)}`);
  assert.equal('value' in r, false);
  return r.error;
}

describe('maxParallel', () => {
  it('slots 4, no override → 3 (one slot stays free)', () => {
    assert.equal(value(maxParallel(M, 4)), 3);
    assert.equal(value(maxParallel(M, 4, {})), 3);
  });

  it('slots 2 → 1', () => {
    assert.equal(value(maxParallel(M, 2)), 1);
  });

  it('override 2 → 2, whatever slots says', () => {
    assert.equal(value(maxParallel(M, 4, { max_parallel: 2 })), 2);
    assert.equal(value(maxParallel(M, 8, { max_parallel: 2 })), 2);
    assert.equal(value(maxParallel(M, 2, { max_parallel: 5 })), 5);
  });

  it('slots null and no override → the config error naming the model', () => {
    assert.ok(error(maxParallel(M, null)).includes(ERR));
    assert.ok(error(maxParallel(M, null, {})).includes(ERR));
  });

  it('slots null with an override → the override', () => {
    assert.equal(value(maxParallel(M, null, { max_parallel: 3 })), 3);
    assert.equal(value(maxParallel(M, null, { max_parallel: 1 })), 1);
  });

  it('slots 1 and no override → as null (G24)', () => {
    assert.ok(error(maxParallel(M, 1)).includes(ERR));
  });

  it('slots 0 and no override → as null', () => {
    assert.ok(error(maxParallel(M, 0)).includes(ERR));
  });

  it('slots 1 with an override → the override', () => {
    assert.equal(value(maxParallel(M, 1, { max_parallel: 1 })), 1);
  });

  it('a config with other fields but no max_parallel is no override', () => {
    assert.equal(value(maxParallel(M, 4, { max_total: 6, speed_class: 'fastest' })), 3);
    assert.ok(error(maxParallel(M, null, { max_total: 6 })).includes(ERR));
  });

  it('the error names the model it is about', () => {
    const e = error(maxParallel('other-model', null));
    assert.ok(e.includes('set max_parallel in endpoints.json for other-model'));
    assert.equal(e.includes(M), false);
  });
});
