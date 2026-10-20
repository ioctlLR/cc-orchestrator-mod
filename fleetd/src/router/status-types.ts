// status-types: validates the router's untyped bodies (STEP-1-PLAN §0 "The real /status shape", "engine.router
// surface (R9)"; §2.7). The rules are pinned in the header of test/router/status-types.test.ts.
//
// Every body is rebuilt as a fresh plain object holding only the fields fleetd reads, each of a bounded depth,
// so nothing the router sends (deep nesting, a cyclic body, prototype-named keys) can overflow a later
// JSON.stringify or structuredClone, or reach Object.prototype. Maps keyed by router data are built with
// Object.fromEntries, so a key like `__proto__` stays an own key. Never throws (parseStatus); the two
// sanitizers throw a plain Error the monitor reads as bad_response. A message never renders the body.

import type { RouterStatus, ServerModel } from 'external-subagents/core';

export interface StatusModel {
  state: string;
  gpus: number[];
  inflight: number;
  slots: number | null;
  queued: number;
  leases: Record<string, string | number | boolean | null>[];
  recent: { decode_tok_s?: number; prefill_tok_s?: number; [k: string]: number | undefined } | null;
}

export interface ServerStatus {
  gpu_status: Record<string, string>;
  models: Record<string, StatusModel>;
  replicas: Record<string, string | number | boolean | null>[] | null;
}

export type ParsedStatus = { ok: true; value: ServerStatus } | { ok: false; message: string };

/** Caps on what is kept from a body. */
const MAX_GPUS = 64;          // GPU numbers per model, and GPUs in a gpu_status map
const MAX_GPU_ID = 1024;      // a GPU number is a small non-negative integer
const MAX_LIST = 256;         // leases per model, replicas, modalities
const MAX_FIELDS = 64;        // primitive fields kept from a lease, a replica or `recent`

type Flat = Record<string, string | number | boolean | null>;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function kind(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  return `a ${typeof v}`;
}

function isPrimitive(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
}

/** The object's own primitive fields (at most MAX_FIELDS); nested values are dropped. */
function flat(o: Record<string, unknown>): Flat {
  return Object.fromEntries(Object.keys(o).slice(0, MAX_FIELDS * 4).map((k) => [k, o[k]] as const)
    .filter((e): e is [string, string | number | boolean | null] => isPrimitive(e[1])).slice(0, MAX_FIELDS));
}

function flatList(v: unknown): Flat[] {
  return Array.isArray(v) ? v.slice(0, MAX_LIST).filter(isObject).map(flat) : [];
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** GPU numbers: small non-negative integers, at most MAX_GPUS of them. */
export function gpuList(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_GPUS * 4)
    .filter((g): g is number => typeof g === 'number' && Number.isInteger(g) && g >= 0 && g < MAX_GPU_ID)
    .slice(0, MAX_GPUS);
}

/** A GPU key → state map with string states only. */
function stringMap(v: unknown, cap: number): Record<string, string> {
  if (!isObject(v)) return {};
  return Object.fromEntries(Object.keys(v).map((k) => [k, v[k]] as const)
    .filter((e): e is [string, string] => typeof e[1] === 'string').slice(0, cap));
}

function isSlots(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0);
}

function parseModel(id: string, m: unknown): StatusModel | string {
  if (!isObject(m)) return `/status models["${id}"] is ${kind(m)}, not an object`;
  const slots = m.slots === undefined ? null : m.slots;
  if (!isSlots(slots)) return `/status models["${id}"].slots is neither null nor a non-negative integer`;
  const recent = m.recent === undefined ? null : m.recent;
  if (recent !== null && !isObject(recent)) return `/status models["${id}"].recent is ${kind(recent)}, not an object or null`;
  return {
    state: typeof m.state === 'string' ? m.state : 'unknown',
    gpus: gpuList(m.gpus),
    inflight: count(m.inflight),
    slots,
    queued: count(m.queued),
    leases: flatList(m.leases),
    recent: recent === null
      ? null
      : Object.fromEntries(Object.entries(flat(recent)).filter((e): e is [string, number] => typeof e[1] === 'number')),
  };
}

export function parseStatus(json: unknown): ParsedStatus {
  try {
    if (!isObject(json)) return { ok: false, message: `/status body is ${kind(json)}, not an object` };
    const models = json.models;
    if (models === undefined) return { ok: false, message: '/status body has no models' };
    if (!isObject(models)) return { ok: false, message: `/status models is ${kind(models)}, not an object` };
    const parsed: Array<[string, StatusModel]> = [];
    for (const id of Object.keys(models)) {
      const r = parseModel(id, models[id]);
      if (typeof r === 'string') return { ok: false, message: r };
      parsed.push([id, r]);
    }
    const gs = json.gpu_status === undefined ? {} : json.gpu_status;
    if (!isObject(gs)) return { ok: false, message: `/status gpu_status is ${kind(gs)}, not an object` };
    const replicas = json.replicas === undefined ? null : json.replicas;
    if (replicas !== null && !Array.isArray(replicas)) return { ok: false, message: `/status replicas is ${kind(replicas)}, not an array or null` };
    return {
      ok: true,
      value: { gpu_status: stringMap(gs, MAX_GPUS), models: Object.fromEntries(parsed), replicas: replicas === null ? null : flatList(replicas) },
    };
  } catch (error) {
    // A hostile body (a throwing getter, a Proxy) still yields a rejection, not a throw.
    return { ok: false, message: `/status body could not be read: ${error instanceof Error ? error.message : 'unknown error'}` };
  }
}

/** GET /router as fleetd reads it: status, gpu_status, instances, model_gpus, models[].{slots,inflight,queued}. Throws on a non-object. */
export function sanitizeRouter(body: unknown): RouterStatus {
  if (!isObject(body)) throw new Error(`/router body is ${kind(body)}, not an object`);
  const out: RouterStatus = {
    status: typeof body.status === 'string' ? body.status : 'unknown',
    gpu_status: stringMap(body.gpu_status, MAX_GPUS),
    instances: stringMap(body.instances, MAX_LIST * 4),
  };
  if (isObject(body.model_gpus)) {
    const mg = body.model_gpus;
    out.model_gpus = Object.fromEntries(Object.keys(mg).map((k) => [k, gpuList(mg[k])]));
  }
  if (isObject(body.models)) {
    const ms = body.models;
    out.models = Object.fromEntries(Object.keys(ms).filter((k) => isObject(ms[k])).map((k) => {
      const m = ms[k] as Record<string, unknown>;
      const e: { slots?: number; inflight?: number; queued?: number } = {};
      if (m.slots !== undefined && isSlots(m.slots)) e.slots = m.slots as number;   // null kept: no slot count
      if (typeof m.inflight === 'number') e.inflight = count(m.inflight);
      if (typeof m.queued === 'number') e.queued = count(m.queued);
      return [k, e];
    }));
  }
  return out;
}

/** GET /v1/models data[] as fleetd reads it: id, the context-length fields, input_modalities. Throws on a non-array. */
export function sanitizeModels(list: unknown): ServerModel[] {
  if (!Array.isArray(list)) throw new Error(`/v1/models data is ${kind(list)}, not an array`);
  const out: ServerModel[] = [];
  for (const m of list) {
    if (!isObject(m) || typeof m.id !== 'string') continue;
    const s: ServerModel = { id: m.id };
    if (typeof m.context_length === 'number') s.context_length = m.context_length;
    if (typeof m.max_model_len === 'number') s.max_model_len = m.max_model_len;
    if (isObject(m.meta) && typeof m.meta.n_ctx === 'number') s.meta = { n_ctx: m.meta.n_ctx };
    if (isObject(m.architecture) && Array.isArray(m.architecture.input_modalities)) {
      s.architecture = {
        input_modalities: m.architecture.input_modalities.slice(0, MAX_LIST).filter((x): x is string => typeof x === 'string'),
      };
    }
    out.push(s);
  }
  return out;
}
