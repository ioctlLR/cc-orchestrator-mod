// discovery: the per-model views from /v1/models, /router and /status (DESIGN §5 "/router", "/status",
// "/v1/models", "Per-model limits"; STEP-1-PLAN §2.7 ModelView). The rules are pinned in the header of
// test/router/discovery.test.ts. Pure: no I/O, no clock.

import { RouterClient, type LeaseSummary, type RouterStatus, type ServerModel } from 'external-subagents/core';
import type { FleetConfig } from '../config/types.ts';
import { maxParallel } from './limits.ts';
import type { ServerStatus } from './status-types.ts';

export interface ModelInfo { id: string; n_ctx: number | null; vision: boolean }

export type ModelState = 'ready' | 'loading' | 'unloaded' | 'unknown';

export interface ModelView {
  id: string; n_ctx: number | null; vision: boolean; state: ModelState;
  resident: boolean; gpus: number[]; inflight: number; slots: number | null; queued: number; leases: LeaseSummary[];
  maxParallel: number | null; limitError?: string; decodeTokS?: number | null; prefillTokS?: number | null;
}

const STATES = new Set<string>(['ready', 'loading', 'unloaded']);

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function modelInfo(m: ServerModel): ModelInfo {
  const n_ctx = num(m.context_length) ?? num(m.max_model_len) ?? num(m.meta?.n_ctx) ?? null;
  const mods = m.architecture?.input_modalities;
  return { id: m.id, n_ctx, vision: Array.isArray(mods) && mods.includes('image') };
}

export function buildViews(input: {
  models: ServerModel[];
  router: RouterStatus | null;
  status: ServerStatus | null;
  cfg: FleetConfig;
}): Record<string, ModelView> {
  const { models, router, status, cfg } = input;
  const listed = new Map<string, ModelInfo>();
  for (const m of models) listed.set(m.id, modelInfo(m));
  const ids = [...listed.keys()];
  for (const p of Object.values(cfg.esaProfiles)) if (!listed.has(p.model) && !ids.includes(p.model)) ids.push(p.model);
  const resident = new Set(router ? RouterClient.resident(router) : []);
  const overrides = cfg.endpoints['llama-router'].models;
  const statusModels = status?.models;
  const routerModels = router?.models;

  // Model ids are router data: every lookup is an own-key lookup, and the result is built with
  // Object.fromEntries, so an id like `__proto__` or `constructor` is an ordinary key.
  const views: Array<[string, ModelView]> = [];
  for (const id of ids) {
    const info = listed.get(id);
    if (!info) {
      views.push([id, {
        id, n_ctx: null, vision: false, state: 'unknown', resident: false, gpus: [], inflight: 0, slots: null,
        queued: 0, leases: [], maxParallel: null, limitError: `${id} is not on the router (no /v1/models entry)`,
        decodeTokS: null, prefillTokS: null,
      }]);
      continue;
    }
    const entry = statusModels && Object.hasOwn(statusModels, id) ? statusModels[id] : undefined;
    const routerSlots = routerModels && Object.hasOwn(routerModels, id) ? routerModels[id]?.slots : undefined;
    const slots = entry ? entry.slots : routerSlots === undefined ? null : routerSlots;
    const override = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
    const limit = maxParallel(id, slots, override);
    const view: ModelView = {
      id,
      n_ctx: info.n_ctx,
      vision: info.vision,
      state: entry && STATES.has(entry.state) ? (entry.state as ModelState) : 'unknown',
      resident: resident.has(id),
      gpus: entry ? [...entry.gpus] : [],
      inflight: entry ? entry.inflight : 0,
      slots,
      queued: entry ? entry.queued : 0,
      leases: entry ? (entry.leases.map((l) => ({ ...l })) as unknown as LeaseSummary[]) : [],
      maxParallel: 'value' in limit ? limit.value : null,
      decodeTokS: num(entry?.recent?.decode_tok_s) ?? null,
      prefillTokS: num(entry?.recent?.prefill_tok_s) ?? null,
    };
    if ('error' in limit) view.limitError = limit.error;
    views.push([id, view]);
  }
  return Object.fromEntries(views);
}
