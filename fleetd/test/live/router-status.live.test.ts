// Sub-item 7c: the live /status check (STEP-1-PLAN §0 "The real /status shape", "engine.router surface (R9)";
// §3 7c; DESIGN §5). Runs against the real llama-router only when the owner asks for it:
//
//   cd fleetd && npm run test:live                  # sets FLEET_LIVE_ROUTER=1
//
// Inputs (environment):
//   FLEET_LIVE_ROUTER=1   required; without it the test is skipped with the reason (npm test's glob matches this file)
//   FLEET_ROUTER_KEY      path of the router client key file; default ~/.config/fleet/router.key. It must pass
//                         readRouterKey (exists, mode 0600 or tighter, one printable token), or the test is skipped.
//   FLEET_ROUTER_URL      router base URL; default http://localhost:11434 (a trailing /v1 is stripped, as ESA does)
//
// What it does, and nothing else:
//   - Builds the RouterClient the way makeEngine's engine does (ESA loadConfig with no user file, router.url and
//     router.api_key_cmd `cat '<key file>'`, then new RouterClient(url, fetch, () => routerApiKey(cfg))), with
//     ESA_ROUTER_API_KEY removed from the environment first, as fleetd does at startup, so the file's key is used.
//   - Reads only: GET /router, GET /v1/models, GET /status. No lease, no completion, no request that names a
//     model, so it cannot cause a load or a swap (CLAUDE.md: the GPU is shared).
//   - Saves the /status body as returned (lease holders and ids included; the router already redacts them) to
//     test/fixtures/router/status-live-<YYYY-MM-DD>.json, before asserting, so a failing shape is still captured.
//   - Asserts the fields DESIGN §5 reads exist with §0's types, that parseStatus accepts the body, and that
//     sanitizeRouter / sanitizeModels accept the other two.
//   - Prints a one-paragraph summary to stdout for SPIKE.md.
// The key is never printed: every message that leaves this file goes through redact().

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, routerApiKey, RouterClient } from 'external-subagents/core';
import { readRouterKey } from '../../src/router/router-key.ts';
import { parseStatus, sanitizeModels, sanitizeRouter } from '../../src/router/status-types.ts';
import { modelInfo } from '../../src/router/discovery.ts';

const KEY_FILE = process.env.FLEET_ROUTER_KEY || path.join(os.homedir(), '.config', 'fleet', 'router.key');
const BASE_URL = process.env.FLEET_ROUTER_URL || 'http://localhost:11434';
const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'router');
/** A user-config path that cannot exist, as esa-config.ts uses: ESA reads no ~/.config/external-subagents. */
const NO_USER_CONFIG = '/proc/self/no-esa-user-config.json';
const STATES = new Set(['ready', 'loading', 'unloaded']);

let KEY: string | null = null;

function skipReason(): string | false {
  if (process.env.FLEET_LIVE_ROUTER !== '1') {
    return 'live router check: set FLEET_LIVE_ROUTER=1 (npm run test:live) to run it against the real llama-router';
  }
  const k = readRouterKey(KEY_FILE);
  if (!k.ok) return `live router check: ${k.message} (set FLEET_ROUTER_KEY to another key file, or write this one)`;
  KEY = k.key;
  return false;
}

const SKIP = skipReason();
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

function redact(s: string): string {
  return KEY ? s.split(KEY).join('[redacted]') : s;
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function kind(v: unknown): string {
  return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
}

/** Reads one route; a failure is rethrown with the key scrubbed from the message. */
async function read<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : 'Error';
    const status = (error as { status?: number }).status;
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(redact(`${what} failed (${name}${status === undefined ? '' : ` ${status}`}): ${msg}`));
  }
}

function makeClient(): RouterClient {
  // fleetd deletes this at startup (STEP-1-PLAN §0 "Router key behaviour"): it would win over api_key_cmd.
  delete process.env.ESA_ROUTER_API_KEY;
  const cfg = loadConfig({
    userFile: NO_USER_CONFIG,
    overrides: { router: { url: BASE_URL, api_key_cmd: `cat ${shellQuote(KEY_FILE)}` }, pi: { extra_extensions: [] } },
  });
  return new RouterClient(cfg.router.url, fetch, () => routerApiKey(cfg));
}

/** §0/§5 shape of GET /status; returns the notes for the summary. Assertion messages name fields, never values of the key. */
function checkStatus(body: Record<string, unknown>, notes: string[]): void {

  // Top level fields §0 lists; §5 reads gpu_status, models, replicas. The rest is recorded, not asserted.
  for (const f of ['status', 'lifecycle', 'num_gpus', 'queue', 'lease_queue', 'footprint', 'time']) {
    if (!(f in body)) notes.push(`top-level ${f} absent`);
  }
  const extra = Object.keys(body).filter((k) =>
    !['status', 'lifecycle', 'gpu_status', 'num_gpus', 'queue', 'models', 'lease_queue', 'footprint', 'replicas', 'time'].includes(k));
  if (extra.length) notes.push(`top-level fields not in §0: ${extra.join(', ')}`);

  // Per-GPU state.
  assert.ok(isObject(body.gpu_status), `/status gpu_status is ${kind(body.gpu_status)}, not an object`);
  for (const [g, s] of Object.entries(body.gpu_status)) {
    assert.equal(typeof s, 'string', `/status gpu_status["${g}"] is ${kind(s)}, not a string`);
  }

  // Per-model state, inflight, slots, queued, leases (and recent, which §5 reads for tok/s).
  assert.ok(isObject(body.models), `/status models is ${kind(body.models)}, not an object`);
  for (const [id, m] of Object.entries(body.models)) {
    assert.ok(isObject(m), `/status models["${id}"] is ${kind(m)}, not an object`);
    assert.equal(typeof m.state, 'string', `models["${id}"].state is ${kind(m.state)}`);
    // parseStatus keeps an unknown state string as given; a new state is recorded here, not failed.
    if (!STATES.has(m.state as string)) notes.push(`models["${id}"].state "${String(m.state)}" is not ready|loading|unloaded`);
    assert.ok(Array.isArray(m.gpus) && m.gpus.every((g) => isCount(g)), `models["${id}"].gpus is not an array of GPU numbers`);
    assert.ok(isCount(m.inflight), `models["${id}"].inflight is ${kind(m.inflight)}, not a non-negative integer`);
    assert.ok(m.slots === null || isCount(m.slots), `models["${id}"].slots is ${kind(m.slots)}, not an integer or null`);
    assert.ok(isCount(m.queued), `models["${id}"].queued is ${kind(m.queued)}, not a non-negative integer`);
    assert.ok(Array.isArray(m.leases), `models["${id}"].leases is ${kind(m.leases)}, not an array`);
    for (const l of m.leases) assert.ok(isObject(l), `models["${id}"].leases has a ${kind(l)} entry, not an object`);
    if ('recent' in m) {
      assert.ok(m.recent === null || isObject(m.recent), `models["${id}"].recent is ${kind(m.recent)}, not an object or null`);
      if (isObject(m.recent)) {
        for (const f of ['decode_tok_s', 'prefill_tok_s']) {
          const v = m.recent[f];
          assert.ok(v === undefined || v === null || typeof v === 'number', `models["${id}"].recent.${f} is ${kind(v)}`);
        }
      }
    } else {
      notes.push(`models["${id}"].recent absent`);
    }
    for (const f of ['engine', 'ports', 'idle_s', 'footprint']) if (!(f in m)) notes.push(`models["${id}"].${f} absent`);
  }

  // Replicas: null with ?stats=0, else an array whose stats carry the slot stats.
  const replicas = body.replicas;
  assert.ok(replicas === undefined || replicas === null || Array.isArray(replicas), `/status replicas is ${kind(replicas)}, not an array or null`);
  if (replicas === undefined) notes.push('top-level replicas absent');
  if (Array.isArray(replicas)) {
    replicas.forEach((r, i) => {
      assert.ok(isObject(r), `replicas[${i}] is ${kind(r)}, not an object`);
      assert.equal(typeof r.port, 'number', `replicas[${i}].port is ${kind(r.port)}`);
      assert.equal(typeof r.model, 'string', `replicas[${i}].model is ${kind(r.model)}`);
      if (r.stats === undefined || r.stats === null) {
        notes.push(`replicas[${i}].stats ${r.stats === null ? 'null' : 'absent'}${'error' in r ? ' (error set)' : ''}`);
        return;
      }
      assert.ok(isObject(r.stats), `replicas[${i}].stats is ${kind(r.stats)}, not an object or null`);
      const s = r.stats.slots;
      if (s === undefined) {
        notes.push(`replicas[${i}].stats.slots absent`);
        return;
      }
      assert.ok(isObject(s), `replicas[${i}].stats.slots is ${kind(s)}, not an object`);
      assert.ok(isCount(s.total), `replicas[${i}].stats.slots.total is ${kind(s.total)}, not a non-negative integer`);
      assert.ok(isCount(s.busy), `replicas[${i}].stats.slots.busy is ${kind(s.busy)}, not a non-negative integer`);
      // §0 leaves the per-slot list's key unnamed: find it, check its entries, record its name.
      const lists = Object.entries(s).filter(([, v]) => Array.isArray(v));
      if (lists.length === 0) notes.push(`replicas[${i}].stats.slots has no per-slot list`);
      for (const [k, list] of lists) {
        notes.push(`replicas[${i}].stats.slots per-slot list key "${k}" (${(list as unknown[]).length} entries)`);
        for (const e of list as unknown[]) {
          assert.ok(isObject(e), `replicas[${i}].stats.slots.${k} has a ${kind(e)} entry`);
          assert.ok(e.n_ctx === undefined || typeof e.n_ctx === 'number', `replicas[${i}].stats.slots.${k}[].n_ctx is ${kind(e.n_ctx)}`);
        }
      }
    });
  }
}

test('live llama-router: GET /router, /v1/models, /status have the shape fleetd reads', { skip: SKIP }, async () => {
  const client = makeClient();
  const startedAt = new Date();
  // What was seen so far: printed in `finally`, so a failing check still yields the paragraph for SPIKE.md.
  const seen: string[] = [`Live /status check (fleetd 7c), ${startedAt.toISOString()}, ${client.url}:`];
  const notes: string[] = [];
  let outcome = 'failed before the reads finished';
  try {
    const router = await read('GET /router', () => client.status());
    const models = await read('GET /v1/models', () => client.models());
    const status = await read('GET /status', () => client.serverStatus());
    seen.push('GET /router, /v1/models and /status read with the fleetd client key (Bearer from api_key_cmd, ESA_ROUTER_API_KEY unset);');
    outcome = 'failed before the body was saved';

    // Save first: a body that fails the checks below is exactly the one worth keeping.
    mkdirSync(FIXTURES, { recursive: true });
    const fixture = path.join(FIXTURES, `status-live-${localDate(startedAt)}.json`);
    const text = JSON.stringify(status, null, 2);
    assert.ok(!KEY || !text.includes(KEY), 'the /status body contains the router key; not saving it');
    writeFileSync(fixture, `${text}\n`);
    seen.push(`body saved as test/fixtures/router/${path.basename(fixture)};`);
    outcome = 'a /router check failed';

    // GET /router: what the monitor's /router poll reads (§5 residency).
    assert.ok(isObject(router), `/router body is ${kind(router)}`);
    assert.equal(typeof router.status, 'string', `/router status is ${kind(router.status)}`);
    assert.ok(isObject(router.gpu_status), `/router gpu_status is ${kind(router.gpu_status)}`);
    assert.ok(isObject(router.instances), `/router instances is ${kind(router.instances)}`);
    for (const [port, m] of Object.entries(router.instances)) assert.equal(typeof m, 'string', `/router instances["${port}"] is ${kind(m)}`);
    if (router.models !== undefined) {
      assert.ok(isObject(router.models), `/router models is ${kind(router.models)}`);
      for (const [id, m] of Object.entries(router.models)) {
        assert.ok(isObject(m), `/router models["${id}"] is ${kind(m)}`);
        const sl = (m as Record<string, unknown>).slots;
        assert.ok(sl === undefined || sl === null || isCount(sl), `/router models["${id}"].slots is ${kind(sl)}`);
      }
    }
    const r = sanitizeRouter(router);
    seen.push(`/router status "${r.status}", resident [${RouterClient.resident(r).join(', ') || 'none'}], /router models ${r.models ? 'present' : 'absent'};`);
    outcome = 'a /v1/models check failed';

    // GET /v1/models: ids and context lengths (§5 discovery).
    assert.ok(Array.isArray(models), `/v1/models data is ${kind(models)}`);
    for (const m of models) assert.equal(typeof (m as { id?: unknown }).id, 'string', '/v1/models has an entry without a string id');
    const infos = sanitizeModels(models).map(modelInfo);
    seen.push(`/v1/models ${infos.length} model(s): ${infos.map((i) => `${i.id} n_ctx ${i.n_ctx ?? 'none'}${i.vision ? ' vision' : ''}`).join('; ') || 'none'};`);
    outcome = 'a /status check failed';

    // GET /status: §0's shape, then fleetd's own validator.
    assert.ok(isObject(status), `/status body is ${kind(status)}`);
    checkStatus(status, notes);
    const parsed = parseStatus(status);
    assert.ok(parsed.ok, `parseStatus rejected the live body: ${parsed.ok ? '' : redact(parsed.message)}`);
    const v = parsed.value;
    const perModel = Object.entries(v.models).map(([id, m]) =>
      `${id} ${m.state} gpus[${m.gpus.join(',')}] inflight ${m.inflight} slots ${m.slots === null ? 'null' : m.slots} queued ${m.queued} leases ${m.leases.length}`
      + (m.recent && typeof m.recent.decode_tok_s === 'number' ? ` decode ${m.recent.decode_tok_s} tok/s` : ''));
    const unlisted = Object.keys(v.models).filter((id) => !infos.some((i) => i.id === id));
    seen.push(`/status gpu_status ${JSON.stringify(v.gpu_status)}, ${Object.keys(v.models).length} model(s): ${perModel.join('; ') || 'none'};`
      + ` ${v.replicas === null ? 'replicas null' : `${v.replicas.length} replica(s)`}`
      + (unlisted.length ? `; on /status but not /v1/models: ${unlisted.join(', ')}` : '') + ';');
    outcome = 'every check passed and parseStatus accepted the body';
  } finally {
    // Summary for SPIKE.md: one paragraph, whatever happened above.
    const summary = [...seen, `Result: ${outcome}; shape notes: ${notes.length ? notes.join('; ') : 'none'}.`].join(' ');
    process.stdout.write(`\n${redact(summary)}\n\n`);
  }
});
