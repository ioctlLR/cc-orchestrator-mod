// swaps: the swap log, per GPU, from successive /status snapshots (DESIGN §5 "Swap log", "Resident set",
// "fleetd records observed load time"; §8; STEP-1-PLAN §3 7b, G23 as ruled 2026-10-20). The rules are pinned
// in the header of test/router/swaps.test.ts.
//
// A row is written once the swap ends (swapStart then swapEnd), so openSwaps never holds a half-seen swap.
// A GPU that stops loading with no model new on it ends the pending swap with no row (a failed load); a model
// that shows up on it later is a swap with start = end.

import type { EndpointRepo, SwapRow } from '../store/endpoints.ts';

export interface Snapshot {
  at: number;
  gpus: Record<string, string>;          // gpu_status: GPU key → state
  resident: Record<string, number[]>;    // model → the GPUs it is resident on
}

/** Weight of a new load-time sample in model_stats.load_ms_ewma. */
const EWMA_ALPHA = 0.3;

interface Pending { startedAt: number; before: Set<string> }

function modelsOn(s: Snapshot, gpu: string): Set<string> {
  const out = new Set<string>();
  for (const [model, gpus] of Object.entries(s.resident)) if (gpus.some((g) => String(g) === gpu)) out.add(model);
  return out;
}

function gpuKeys(...snaps: Snapshot[]): string[] {
  const keys = new Set<string>();
  for (const s of snaps) {
    for (const g of Object.keys(s.gpus)) keys.add(g);
    for (const gpus of Object.values(s.resident)) for (const g of gpus) keys.add(String(g));
  }
  return [...keys].sort();
}

/** The first, by name, of the models in a and not in b. */
function firstMissing(a: Set<string>, b: Set<string>): string | null {
  return [...a].filter((m) => !b.has(m)).sort()[0] ?? null;
}

export class SwapTracker {
  readonly #repo: EndpointRepo;
  readonly #endpoint: string;
  #prev: Snapshot | null = null;
  readonly #pending = new Map<string, Pending>();

  constructor(repo: EndpointRepo, endpoint: string) {
    this.#repo = repo;
    this.#endpoint = endpoint;
  }

  /** The swaps that ended at this snapshot (often []). */
  observe(s: Snapshot): SwapRow[] {
    const prev = this.#prev;
    this.#prev = s;
    if (!prev) return [];   // initial residency is not a swap
    const ended: SwapRow[] = [];
    for (const gpu of gpuKeys(prev, s)) {
      const loading = Object.hasOwn(s.gpus, gpu) && s.gpus[gpu] === 'loading';
      const now = modelsOn(s, gpu);
      const pending = this.#pending.get(gpu);
      if (!pending) {
        const before = modelsOn(prev, gpu);
        if (loading) {
          this.#pending.set(gpu, { startedAt: s.at, before });
          continue;
        }
        const loaded = firstMissing(now, before);
        if (loaded !== null) ended.push(this.#record(gpu, firstMissing(before, now), loaded, s.at, s.at));
        continue;
      }
      if (loading) continue;
      this.#pending.delete(gpu);
      const loaded = firstMissing(now, pending.before);
      if (loaded === null) continue;   // the GPU stopped loading with nothing new on it: a failed load, no swap
      ended.push(this.#record(gpu, firstMissing(pending.before, now), loaded, pending.startedAt, s.at));
    }
    return ended;
  }

  #record(gpu: string, left: string | null, loaded: string, startedAt: number, endedAt: number): SwapRow {
    const id = this.#repo.swapStart({ endpoint: this.#endpoint, gpu, model_left: left, model_loaded: loaded, at: startedAt, held: [], waiting: [] });
    this.#repo.swapEnd(id, endedAt);
    if (endedAt > startedAt) {
      const sample = endedAt - startedAt;
      const old = this.#repo.modelStats(loaded)?.load_ms_ewma ?? null;
      this.#repo.setModelStats(loaded, { load_ms_ewma: old === null ? sample : old + EWMA_ALPHA * (sample - old) });
    }
    return {
      id, endpoint: this.#endpoint, gpu, model_left: left, model_loaded: loaded, started_at: startedAt, ended_at: endedAt,
      held: [], waiting: [],
    };
  }
}
