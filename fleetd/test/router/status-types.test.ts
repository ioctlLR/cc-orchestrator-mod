// Sub-item 7b: validating the router's untyped GET /status body (STEP-1-PLAN §0 "The real /status shape",
// "engine.router surface (R9)": serverStatus() returns Record<string, unknown>; §2.7; §3 7b "status-types").
//
// Contract this file relies on, from ../../src/router/status-types.ts:
//   export interface StatusModel {
//     state: string; gpus: number[]; inflight: number; slots: number | null; queued: number;
//     leases: unknown[]; recent: { decode_tok_s: number; prefill_tok_s: number; [k: string]: unknown } | null;
//     [k: string]: unknown;
//   }
//   export interface ServerStatus {
//     gpu_status: Record<string, string>; models: Record<string, StatusModel>; replicas: unknown[] | null;
//     [k: string]: unknown;
//   }
//   export type ParsedStatus = { ok: true; value: ServerStatus } | { ok: false; message: string };
//   export function parseStatus(json: unknown): ParsedStatus;
//
// Rules pinned here that the plan leaves implicit:
//   - parseStatus never throws, a cyclic body included (so a message never JSON.stringifies the body); a
//     rejected body is { ok: false, message } (the monitor maps it to `down bad_response`,
//     test/router/monitor.test.ts), with a non-empty message.
//   - Rejected: a body that is not a plain object (null, string, number, array); a body with no `models`, or
//     `models` not a plain object (null, array, string); any model entry that is not a plain object.
//   - Rejected: a model whose `slots` is neither null nor a non-negative integer (a string "4", 2.5, -1),
//     since the per-model limit (§5) is computed from it.
//   - Accepted as it comes: `models` {} (no models), `replicas` null (?stats=0), `recent` null, a replica's
//     `stats` null, extra fields at any level (kept, not stripped). `slots` null is kept as null.
//   - The value keeps the body's own values (no defaults are invented for fields the body carries).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseStatus } from '../../src/router/status-types.ts';

const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'router');
function fixture(name: string): any {
  return JSON.parse(readFileSync(path.join(FIX, name), 'utf8'));
}

const FLASH = 'Qwen3.8-Flash-Next';
const Q27 = 'Qwen3.8-27B';

function ok(json: unknown) {
  const r = parseStatus(json);
  if (!r.ok) assert.fail(`parseStatus rejected a valid body: ${r.message}`);
  return r.value;
}

function rejected(json: unknown): void {
  const r = parseStatus(json);
  assert.equal(r.ok, false, `parseStatus accepted ${JSON.stringify(json)?.slice(0, 120)}`);
  if (!r.ok) {
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
  }
}

describe('parseStatus: the hand-written fixtures', () => {
  it('status-basic: per-model fields as the body gives them', () => {
    const v = ok(fixture('status-basic.json'));
    assert.deepEqual(Object.keys(v.models).sort(), [Q27, FLASH].sort());
    const f = v.models[FLASH]!;
    assert.equal(f.state, 'ready');
    assert.deepEqual(f.gpus, [0]);
    assert.equal(f.inflight, 1);
    assert.equal(f.slots, 4);
    assert.equal(f.queued, 0);
    assert.deepEqual(f.leases, [{ holder: 'esa', id: 'l-1' }]);
    assert.equal(f.recent?.decode_tok_s, 42.5);
    assert.equal(f.recent?.prefill_tok_s, 810.3);
    assert.equal(v.models[Q27]!.state, 'unloaded');
    assert.equal(v.models[Q27]!.recent, null);
    assert.deepEqual(v.gpu_status, { '0': 'ready' });
    assert.ok(Array.isArray(v.replicas));
  });

  it('status-null-slots: slots null is kept as null', () => {
    const v = ok(fixture('status-null-slots.json'));
    assert.equal(v.models[FLASH]!.slots, null);
    assert.equal(v.models[Q27]!.slots, 2);
  });

  it('status-loading: a GPU loading, a model loading, a replica with stats null', () => {
    const v = ok(fixture('status-loading.json'));
    assert.deepEqual(v.gpu_status, { '0': 'loading' });
    assert.equal(v.models[Q27]!.state, 'loading');
    assert.equal(v.models[FLASH]!.state, 'unloaded');
  });

  it('status-stats0: replicas null (?stats=0) is accepted', () => {
    const v = ok(fixture('status-stats0.json'));
    assert.equal(v.replicas, null);
    assert.equal(v.models[FLASH]!.slots, 4);
  });

  it('extra fields are kept, models {} is accepted', () => {
    const body = fixture('status-basic.json');
    body.new_top_level = { x: 1 };
    body.models[FLASH].new_field = 'kept';
    const v = ok(body);
    assert.deepEqual(v.new_top_level, { x: 1 });
    assert.equal(v.models[FLASH]!.new_field, 'kept');
    const empty = fixture('status-basic.json');
    empty.models = {};
    assert.deepEqual(ok(empty).models, {});
  });
});

describe('parseStatus: bad_response bodies', () => {
  it('a body that is not a plain object', () => {
    for (const b of [null, undefined, 'ok', 42, true, [], [fixture('status-basic.json')]]) rejected(b);
  });

  it('a body missing models, or with models not an object', () => {
    const base = fixture('status-basic.json');
    const { models: _drop, ...noModels } = base;
    rejected(noModels);
    for (const m of [null, [], 'models', 3]) rejected({ ...base, models: m });
  });

  it('ESA FakeRouter\'s own /status body (not the router\'s shape) is rejected', () => {
    // §0: test/fake-router.ts answers { slots: {...}, queue_depth } with no `models`.
    rejected({ slots: { 'local-a': { busy: 0, total: 1 } }, queue_depth: 0 });
  });

  it('a model entry that is not an object', () => {
    for (const bad of [null, 'ready', 4, [], true]) {
      const body = fixture('status-basic.json');
      body.models[FLASH] = bad;
      rejected(body);
    }
  });

  it('a model whose slots is neither null nor a non-negative integer', () => {
    for (const bad of ['4', 2.5, -1, {}, true]) {
      const body = fixture('status-basic.json');
      body.models[FLASH].slots = bad;
      rejected(body);
    }
  });

  it('never throws, whatever the input', () => {
    const cyclic: any = { models: {} };
    cyclic.models.self = cyclic;
    for (const b of [Symbol('x'), () => 1, cyclic, Object.create(null)]) {
      assert.doesNotThrow(() => parseStatus(b));
    }
  });
});
