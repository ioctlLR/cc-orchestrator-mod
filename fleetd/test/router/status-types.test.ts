// Sub-item 7b: validating the router's untyped GET /status body (STEP-1-PLAN §0 "The real /status shape",
// "engine.router surface (R9)": serverStatus() returns Record<string, unknown>; §2.7; §3 7b "status-types").
//
// Contract this file relies on, from ../../src/router/status-types.ts:
//   export interface StatusModel {
//     state: string; gpus: number[]; inflight: number; slots: number | null; queued: number;
//     leases: Record<string, string | number | boolean | null>[];
//     recent: { decode_tok_s?: number; prefill_tok_s?: number; [k: string]: number | undefined } | null;
//   }
//   export interface ServerStatus {
//     gpu_status: Record<string, string>; models: Record<string, StatusModel>;
//     replicas: Record<string, string | number | boolean | null>[] | null;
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
//   - Accepted: `models` {} (no models), `replicas` null (?stats=0), `recent` null, a replica's `stats` null.
//     `slots` null is kept as null.
//   - The value is a fresh plain object holding only the fields fleetd reads (7b implementation review,
//     2026-10-20): top level gpu_status (string states), models, replicas; per model state, gpus, inflight,
//     slots, queued, leases, recent. Leases, replicas and `recent` keep only their own primitive fields
//     (`recent` its numbers), so nothing nested survives: a deeply nested or huge body cannot overflow a later
//     JSON.stringify or structuredClone. Extra fields are dropped. `gpus` keeps only small non-negative
//     integers, at most 64 of them.
//   - Model ids are own keys of a plain object: `__proto__`, `constructor`, `toString` are ordinary ids.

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

  it('extra fields are dropped, models {} is accepted', () => {
    const body = fixture('status-basic.json');
    body.new_top_level = { x: 1 };
    body.models[FLASH].new_field = 'dropped';
    const v = ok(body);
    assert.equal('new_top_level' in v, false);
    assert.equal('new_field' in v.models[FLASH]!, false);
    assert.deepEqual(Object.keys(v).sort(), ['gpu_status', 'models', 'replicas']);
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

describe('parseStatus: hostile bodies (7b implementation review)', () => {
  function deep(n: number): unknown {
    let d: unknown = { leaf: 1 };
    for (let i = 0; i < n; i++) d = { d };
    return d;
  }

  it('deep nesting anywhere is accepted and leaves nothing nested: stringify and clone succeed', () => {
    const body = fixture('status-basic.json');
    body.extra = deep(200_000);
    body.models[FLASH].footprint = deep(200_000);
    body.models[FLASH].leases = [{ holder: 'esa', id: 'l-1', nested: deep(200_000) }];
    body.models[FLASH].recent.nested = deep(200_000);
    body.replicas = [{ port: 8101, stats: deep(200_000) }];
    const v = ok(body);
    assert.doesNotThrow(() => JSON.stringify(v));
    assert.doesNotThrow(() => structuredClone(v));
    assert.deepEqual(v.models[FLASH]!.leases, [{ holder: 'esa', id: 'l-1' }]);
    assert.deepEqual(v.models[FLASH]!.recent, { decode_tok_s: 42.5, prefill_tok_s: 810.3, decode_n: 128, prefill_n: 512 });
    assert.deepEqual(v.replicas, [{ port: 8101 }]);
  });

  it('the value shares no object with the body', () => {
    const body = fixture('status-basic.json');
    const v = ok(body);
    v.models[FLASH]!.gpus.push(9);
    v.models[FLASH]!.leases[0]!.holder = 'changed';
    assert.deepEqual(body.models[FLASH].gpus, [0]);
    assert.equal(body.models[FLASH].leases[0].holder, 'esa');
  });

  it('gpus keeps only small non-negative integers, at most 64', () => {
    const body = fixture('status-basic.json');
    body.models[FLASH].gpus = [0, -1, 2.5, '1', null, 1e9, { n: 1 }, 1];
    assert.deepEqual(ok(body).models[FLASH]!.gpus, [0, 1]);
    body.models[FLASH].gpus = Array.from({ length: 10_000 }, (_, i) => i % 8);
    assert.equal(ok(body).models[FLASH]!.gpus.length, 64);
  });

  it('prototype-named model ids are own keys of a plain object', () => {
    const m = '{"state":"ready","gpus":[0],"inflight":0,"slots":2,"queued":0,"leases":[],"recent":null}';
    const v = ok(JSON.parse(`{"gpu_status":{"0":"ready"},"models":{"__proto__":${m},"constructor":${m},"toString":${m}}}`));
    assert.equal(Object.getPrototypeOf(v.models), Object.prototype);
    for (const id of ['__proto__', 'constructor', 'toString']) {
      assert.ok(Object.hasOwn(v.models, id), id);
      assert.equal(Object.getOwnPropertyDescriptor(v.models, id)?.value.slots, 2, id);
    }
    assert.deepEqual(Object.keys(v.models).sort(), ['__proto__', 'constructor', 'toString']);
  });
});
