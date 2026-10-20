// Sub-item 7b: discovery and residency, the per-model views (DESIGN §5 "/router", "/status", "/v1/models",
// "Per-model limits"; STEP-1-PLAN §2.7 ModelView, §3 7b "discovery", "residency").
//
// Contract this file relies on, from ../../src/router/discovery.ts:
//   export interface ModelInfo { id: string; n_ctx: number | null; vision: boolean }
//   export function modelInfo(m: ServerModel): ModelInfo;
//   export function buildViews(input: {
//     models: ServerModel[];            // engine.router.models() (GET /v1/models data[])
//     router: RouterStatus | null;      // engine.router.status() (GET /router); null before the first read
//     status: ServerStatus | null;      // parseStatus(engine.router.serverStatus()).value; null before the first read
//     cfg: FleetConfig;
//   }): Record<string, ModelView>;      // ModelView as STEP-1-PLAN §2.7, keyed by model id
//
// Rules pinned here that DESIGN.md and the plan leave implicit:
//   - n_ctx: context_length, else max_model_len, else meta.n_ctx, else null (first present wins).
//     vision: architecture.input_modalities includes "image".
//   - The views are keyed by the union of the models /v1/models lists and the models the ESA profiles name.
//   - A profile's model that /v1/models does not list: n_ctx null, vision false, resident false, state
//     'unknown', gpus [], inflight 0, slots null, queued 0, leases [], maxParallel null, limitError
//     "not on the router" (that error wins over any limit error). No throw.
//   - resident: the model is a value of the /router `instances` map (RouterClient.resident); false with no
//     /router read. Nothing else in /router is read for the views: `model_gpus` and any allocation-policy
//     fields change no view.
//   - state, gpus, inflight, queued, leases: from the model's /status entry; with no entry, state 'unknown',
//     gpus [], inflight 0, queued 0, leases []. A /status state other than ready|loading|unloaded → 'unknown'.
//   - slots: the model's /status entry's `slots` when it has an entry (null included); else /router
//     `models[id].slots` when present (null included); else null.
//   - maxParallel/limitError: limits.maxParallel(id, slots, endpoints.json models[id]); an error →
//     maxParallel null, limitError the text; a value → limitError undefined.
//   - decodeTokS/prefillTokS: the /status entry's recent.decode_tok_s / recent.prefill_tok_s; null when
//     `recent` is null or there is no entry.
//   - Model ids are router data (7b implementation review): ids such as `__proto__`, `constructor` and
//     `toString` are ordinary ids, looked up as own keys only (in /status, /router models and endpoints.json
//     models), and the views object is a plain object with each as an own key.
// The end-to-end path through makeEngine(...).router and RouterFake is in monitor.test.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { RouterStatus, ServerModel } from 'external-subagents/core';
import { buildViews, modelInfo } from '../../src/router/discovery.ts';
import { parseStatus } from '../../src/router/status-types.ts';
import { makeConfig } from './fixtures.ts';

const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'router');
function fixture(name: string): any {
  return JSON.parse(readFileSync(path.join(FIX, name), 'utf8'));
}

const FLASH = 'Qwen3.8-Flash-Next';
const Q27 = 'Qwen3.8-27B';
const Q35 = 'Qwen3.6-35B-A3B';   // named by the basic esa-profiles.json, absent from models.json
const TINY = 'tiny';             // listed by models.json, named by no profile, absent from /status

const MODELS: ServerModel[] = fixture('models.json').data;

function router(instances: Record<string, string>, extra: Record<string, unknown> = {}): RouterStatus {
  return {
    status: 'idle',
    gpu_status: { '0': 'ready' },
    instances,
    num_gpus: 1,
    model_gpus: { [FLASH]: [0], [Q27]: [0], [TINY]: [0] },
    ...extra,
  } as RouterStatus;
}

function status(name: string): any {
  const r = parseStatus(fixture(name));
  if (!r.ok) assert.fail(`fixture ${name} rejected: ${r.message}`);
  return r.value;
}

/** The basic config with endpoints.json models replaced (no overrides by default). */
function cfg(models: Record<string, { max_parallel?: number; max_total?: number }> = {}) {
  const c = makeConfig();
  c.endpoints['llama-router'].models = models;
  return c;
}

describe('modelInfo (/v1/models)', () => {
  it('n_ctx from context_length, else max_model_len, else meta.n_ctx', () => {
    const [flash, q27, tiny] = MODELS;
    assert.deepEqual(modelInfo(flash!), { id: FLASH, n_ctx: 131072, vision: true });
    assert.deepEqual(modelInfo(q27!), { id: Q27, n_ctx: 65536, vision: false });
    assert.deepEqual(modelInfo(tiny!), { id: TINY, n_ctx: 8192, vision: false });
  });

  it('the first present source wins', () => {
    assert.equal(modelInfo({ id: 'm', context_length: 1000, max_model_len: 2000, meta: { n_ctx: 3000 } }).n_ctx, 1000);
    assert.equal(modelInfo({ id: 'm', max_model_len: 2000, meta: { n_ctx: 3000 } }).n_ctx, 2000);
    assert.equal(modelInfo({ id: 'm', meta: { n_ctx: 3000 } }).n_ctx, 3000);
  });

  it('no context length anywhere → null', () => {
    assert.deepEqual(modelInfo({ id: 'm' }), { id: 'm', n_ctx: null, vision: false });
    assert.equal(modelInfo({ id: 'm', meta: {} }).n_ctx, null);
  });

  it('vision only when input_modalities includes image', () => {
    assert.equal(modelInfo({ id: 'm', architecture: { input_modalities: ['text', 'image'] } }).vision, true);
    assert.equal(modelInfo({ id: 'm', architecture: { input_modalities: ['text', 'audio'] } }).vision, false);
    assert.equal(modelInfo({ id: 'm', architecture: {} }).vision, false);
  });
});

describe('buildViews', () => {
  it('keys: the models /v1/models lists plus the models the profiles name', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: makeConfig() });
    assert.deepEqual(Object.keys(v).sort(), [FLASH, Q27, Q35, TINY].sort());
  });

  it('a resident model with a /status entry', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: makeConfig() });
    const f = v[FLASH]!;
    assert.equal(f.id, FLASH);
    assert.equal(f.n_ctx, 131072);
    assert.equal(f.vision, true);
    assert.equal(f.state, 'ready');
    assert.equal(f.resident, true);
    assert.deepEqual(f.gpus, [0]);
    assert.equal(f.inflight, 1);
    assert.equal(f.slots, 4);
    assert.equal(f.queued, 0);
    assert.deepEqual(f.leases, [{ holder: 'esa', id: 'l-1' }]);
    assert.equal(f.maxParallel, 1);           // basic endpoints.json sets max_parallel 1 for Flash-Next
    assert.equal(f.limitError, undefined);
    assert.equal(f.decodeTokS, 42.5);
    assert.equal(f.prefillTokS, 810.3);
  });

  it('an unloaded model: not resident, recent null → throughput null', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: makeConfig() });
    const q = v[Q27]!;
    assert.equal(q.state, 'unloaded');
    assert.equal(q.resident, false);
    assert.equal(q.slots, 2);
    assert.equal(q.maxParallel, 1);
    assert.equal(q.decodeTokS, null);
    assert.equal(q.prefillTokS, null);
  });

  it('a profile model the router does not list → limitError "not on the router", no crash', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: makeConfig() });
    const m = v[Q35]!;
    assert.equal(m.id, Q35);
    assert.equal(m.n_ctx, null);
    assert.equal(m.vision, false);
    assert.equal(m.resident, false);
    assert.equal(m.state, 'unknown');
    assert.deepEqual(m.gpus, []);
    assert.equal(m.inflight, 0);
    assert.equal(m.slots, null);
    assert.equal(m.queued, 0);
    assert.deepEqual(m.leases, []);
    assert.equal(m.maxParallel, null);
    assert.ok(m.limitError?.includes('not on the router'), `limitError: ${m.limitError}`);
  });

  it('"not on the router" wins over an override', () => {
    const v = buildViews({ models: MODELS, router: null, status: null, cfg: cfg({ [Q35]: { max_parallel: 2 } }) });
    assert.equal(v[Q35]!.maxParallel, null);
    assert.ok(v[Q35]!.limitError?.includes('not on the router'));
  });

  it('a listed model with no /status entry: state unknown, slots null → the max_parallel config error', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: makeConfig() });
    const t = v[TINY]!;
    assert.equal(t.n_ctx, 8192);
    assert.equal(t.state, 'unknown');
    assert.deepEqual(t.gpus, []);
    assert.equal(t.inflight, 0);
    assert.equal(t.queued, 0);
    assert.deepEqual(t.leases, []);
    assert.equal(t.slots, null);
    assert.equal(t.maxParallel, null);
    assert.ok(t.limitError?.includes(`set max_parallel in endpoints.json for ${TINY}`));
    assert.equal(t.decodeTokS, null);
  });

  it('slots 4 with no override → maxParallel 3', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: cfg() });
    assert.equal(v[FLASH]!.maxParallel, 3);
    assert.equal(v[FLASH]!.limitError, undefined);
  });

  it('/status slots null and no override → maxParallel null with the config error; with override → override', () => {
    const s = status('status-null-slots.json');
    const none = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: s, cfg: cfg() })[FLASH]!;
    assert.equal(none.slots, null);
    assert.equal(none.maxParallel, null);
    assert.ok(none.limitError?.includes(`set max_parallel in endpoints.json for ${FLASH}`));
    const set = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: s, cfg: cfg({ [FLASH]: { max_parallel: 2 } }) })[FLASH]!;
    assert.equal(set.maxParallel, 2);
    assert.equal(set.limitError, undefined);
  });

  it('/status slots wins over /router models[].slots; /router is used when /status has no entry', () => {
    const r = router({ '8101': FLASH }, { models: { [FLASH]: { slots: 2 }, [TINY]: { slots: 5 } } });
    const v = buildViews({ models: MODELS, router: r, status: status('status-basic.json'), cfg: cfg() });
    assert.equal(v[FLASH]!.slots, 4);
    assert.equal(v[FLASH]!.maxParallel, 3);
    assert.equal(v[TINY]!.slots, 5);
    assert.equal(v[TINY]!.maxParallel, 4);
  });

  it('/router models[].slots null with no /status entry → null', () => {
    const r = router({}, { models: { [TINY]: { slots: null } } });
    const t = buildViews({ models: MODELS, router: r, status: null, cfg: cfg() })[TINY]!;
    assert.equal(t.slots, null);
    assert.equal(t.maxParallel, null);
    assert.ok(t.limitError?.includes(`set max_parallel in endpoints.json for ${TINY}`));
  });

  it('a /status state the router may add later → unknown', () => {
    const body = fixture('status-basic.json');
    body.models[FLASH].state = 'sleeping';
    const r = parseStatus(body);
    assert.ok(r.ok);
    const v = buildViews({ models: MODELS, router: router({}), status: r.ok ? r.value : null, cfg: cfg() });
    assert.equal(v[FLASH]!.state, 'unknown');
  });

  it('a loading model is reported as loading', () => {
    const v = buildViews({ models: MODELS, router: router({}), status: status('status-loading.json'), cfg: cfg() });
    assert.equal(v[Q27]!.state, 'loading');
    assert.equal(v[Q27]!.resident, false);
    assert.equal(v[Q27]!.queued, 1);
    assert.equal(v[FLASH]!.state, 'unloaded');
  });
});

describe('residency (/router instances)', () => {
  it('resident exactly when the model is a value of instances', () => {
    const v = buildViews({ models: MODELS, router: router({ '8101': FLASH, '8102': Q27 }), status: status('status-basic.json'), cfg: cfg() });
    assert.equal(v[FLASH]!.resident, true);
    assert.equal(v[Q27]!.resident, true);     // /status may lag; residency is /router's
    assert.equal(v[TINY]!.resident, false);
    const none = buildViews({ models: MODELS, router: router({}), status: status('status-basic.json'), cfg: cfg() });
    assert.equal(none[FLASH]!.resident, false);   // ready on /status, but /router lists no instance
  });

  it('no /router read yet → nothing resident', () => {
    const v = buildViews({ models: MODELS, router: null, status: status('status-basic.json'), cfg: cfg() });
    for (const m of Object.values(v)) assert.equal(m.resident, false, m.id);
  });

  it('allocation-policy fields and model_gpus change no view', () => {
    const plain = buildViews({ models: MODELS, router: router({ '8101': FLASH }), status: status('status-basic.json'), cfg: cfg() });
    const withPolicy = buildViews({
      models: MODELS,
      router: router({ '8101': FLASH }, {
        model_gpus: { [FLASH]: [1], [Q27]: [0, 1] },
        allocation: { policy: 'resource', reserve_bytes: 1 },
        policy: { [FLASH]: { gpus: [7] } },
      }),
      status: status('status-basic.json'),
      cfg: cfg(),
    });
    assert.deepEqual(withPolicy, plain);
  });
});

describe('prototype-named model ids (7b implementation review)', () => {
  const IDS = ['__proto__', 'constructor', 'toString'];

  it('are ordinary views: no throw, own keys, nothing read from Object.prototype', () => {
    const models: ServerModel[] = IDS.map((id) => ({ id, context_length: 4096 }));
    const m = '{"state":"ready","gpus":[0],"inflight":0,"slots":3,"queued":0,"leases":[],"recent":null}';
    const parsed = parseStatus(JSON.parse(`{"gpu_status":{"0":"ready"},"models":{"__proto__":${m},"constructor":${m}}}`));
    assert.ok(parsed.ok);
    const r = JSON.parse('{"status":"idle","gpu_status":{"0":"ready"},"instances":{"8101":"__proto__"},"models":{"toString":{"slots":5}}}') as RouterStatus;
    const v = buildViews({ models, router: r, status: parsed.ok ? parsed.value : null, cfg: cfg() });
    assert.equal(Object.getPrototypeOf(v), Object.prototype);
    for (const id of IDS) assert.ok(Object.hasOwn(v, id), id);
    const get = (id: string) => Object.getOwnPropertyDescriptor(v, id)?.value as (typeof v)[string];
    assert.equal(get('__proto__').state, 'ready');
    assert.equal(get('__proto__').resident, true);
    assert.equal(get('__proto__').maxParallel, 2);
    assert.equal(get('constructor').slots, 3);
    assert.equal(get('toString').state, 'unknown');      // no /status entry: Object.prototype.toString is not one
    assert.equal(get('toString').slots, 5);              // from /router models
    assert.equal(get('toString').maxParallel, 4);
  });

  it('no /status, /router or endpoints.json entry is found on Object.prototype', () => {
    const models: ServerModel[] = [{ id: 'constructor' }, { id: 'hasOwnProperty' }];
    const v = buildViews({ models, router: router({}, { models: {} }), status: status('status-basic.json'), cfg: cfg() });
    for (const id of ['constructor', 'hasOwnProperty']) {
      const view = Object.getOwnPropertyDescriptor(v, id)?.value;
      assert.equal(view.state, 'unknown', id);
      assert.equal(view.slots, null, id);
      assert.equal(view.maxParallel, null, id);
      assert.ok(view.limitError.includes(`set max_parallel in endpoints.json for ${id}`), id);
    }
  });
});
