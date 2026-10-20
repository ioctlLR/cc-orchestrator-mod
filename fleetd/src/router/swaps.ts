// swaps: the swap log, per GPU, from successive /status snapshots (DESIGN §5 "Swap log", "Resident set",
// "fleetd records observed load time"; §8; STEP-1-PLAN §3 7b, G23 as ruled 2026-10-20). The rules are pinned
// in the header of test/router/swaps.test.ts.
//
// A row is opened at the first loading poll (swapStart with model_loaded null) and ended when the swap
// finishes (swapEnd with the fill), so openSwaps holds the in-flight swaps. A GPU that stops loading with no
// model new on it ends the pending row as a failed load (model_loaded stays null, no row returned, no
// load-time sample); a model that shows up on it later is a swap with start = end.
//
// Missed polls: the monitor calls missedPoll() for each /status poll that yields no snapshot (the key gate
// failed, the read failed or its body was rejected). Every row pending then takes no load-time sample, nor
// does a row opened at the first snapshot after a missed poll (its load may have begun unseen). The tracker
// does not read the endpoint's stored health: that reflects the other read kinds too and can turn 'up'
// before the next /status snapshot.

import type { EndpointRepo, SwapRow } from '../store/endpoints.ts';

export interface Snapshot {
  at: number;
  gpus: Record<string, string>;          // gpu_status: GPU key → state
  resident: Record<string, number[]>;    // model → the GPUs it is resident on
}

/** Weight of a new load-time sample in model_stats.load_ms_ewma. */
const EWMA_ALPHA = 0.3;

interface Pending { id: number; startedAt: number; before: Set<string>; sample: boolean }

function modelsOn(s: Snapshot, gpu: string): Set<string> {
  const out = new Set<string>();
  for (const [model, gpus] of Object.entries(s.resident)) if (gpus.some((g) => String(g) === gpu)) out.add(model);
  return out;
}

function gpuKeys(snaps: Snapshot[], extra: Iterable<string>): string[] {
  const keys = new Set<string>(extra);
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
  /** GPUs that were 'loading' in the tracker's first snapshot: no open row for them; the next loading poll
   * opens a row with model_left null and no load-time sample. Cleared by any non-loading snapshot of g. */
  readonly #midSwap = new Set<string>();
  /** A /status poll was missed since the last snapshot. */
  #missed = false;

  constructor(repo: EndpointRepo, endpoint: string) {
    this.#repo = repo;
    this.#endpoint = endpoint;
    // Adopt the open rows from a previous run: they continue as pending, take no load-time sample, and their
    // pre-swap set is rebuilt from model_left alone. With several open rows on one GPU, the latest is adopted
    // and each earlier one ends as a failed load at the started_at of the row that superseded it.
    repo.store.tx(() => {
      for (const r of repo.openSwaps(endpoint)) {   // by started_at, then id
        const earlier = this.#pending.get(r.gpu);
        if (earlier) repo.swapEnd(earlier.id, r.started_at);
        this.#pending.set(r.gpu, {
          id: r.id, startedAt: r.started_at,
          before: r.model_left ? new Set([r.model_left]) : new Set(),
          sample: false,
        });
      }
    });
  }

  /** The swaps that ended at this snapshot (often []). */
  observe(s: Snapshot): SwapRow[] {
    const prev = this.#prev;
    this.#prev = s;
    const missed = this.#missed;
    this.#missed = false;
    const ended: SwapRow[] = [];
    // A pending row's GPU is visited even when it is gone from both snapshots (it then ends as a failed load).
    for (const gpu of gpuKeys(prev === null ? [s] : [prev, s], this.#pending.keys())) {
      const loading = Object.hasOwn(s.gpus, gpu) && s.gpus[gpu] === 'loading';
      const now = modelsOn(s, gpu);
      const pending = this.#pending.get(gpu);
      if (pending) {   // runs even on the first snapshot (adopted rows)
        if (loading) continue;
        // The row leaves #pending only once its end is written, so a failed write is retried next snapshot.
        const loaded = firstMissing(now, pending.before);
        if (loaded === null) {
          // The GPU stopped loading with nothing new on it: a failed load. End the row with no fill
          // (model_loaded stays null), return nothing, take no sample.
          this.#repo.swapEnd(pending.id, s.at);
          this.#pending.delete(gpu);
          continue;
        }
        ended.push(this.#end(pending, firstMissing(pending.before, now), loaded, s.at));
        this.#pending.delete(gpu);
        continue;
      }
      if (prev === null) {
        if (loading) this.#midSwap.add(gpu);   // initial residency / a swap already mid-flight: record nothing
        continue;
      }
      if (loading) {
        const mid = this.#midSwap.delete(gpu);
        const before = mid ? new Set<string>() : modelsOn(prev, gpu);
        const id = this.#repo.swapStart({
          endpoint: this.#endpoint, gpu,
          model_left: [...before].sort()[0] ?? null, model_loaded: null, at: s.at, held: [], waiting: [],
        });
        this.#pending.set(gpu, { id, startedAt: s.at, before, sample: !mid && !missed });
        continue;
      }
      this.#midSwap.delete(gpu);   // g is not loading: a mid-swap first snapshot no longer applies
      const before = modelsOn(prev, gpu);
      const loaded = firstMissing(now, before);
      if (loaded !== null) ended.push(this.#startEnd(gpu, firstMissing(before, now), loaded, s.at));
    }
    return ended;
  }

  /** A /status poll yielded no snapshot (see the header): the rows pending now take no load-time sample. */
  missedPoll(): void {
    this.#missed = true;
    for (const p of this.#pending.values()) p.sample = false;
  }

  #end(pending: Pending, left: string | null, loaded: string, endedAt: number): SwapRow {
    return this.#repo.store.tx(() => {
      this.#repo.swapEnd(pending.id, endedAt, { model_left: left, model_loaded: loaded });
      if (pending.sample) this.#sample(loaded, pending.startedAt, endedAt);
      return this.#repo.swap(pending.id)!;
    });
  }

  #startEnd(gpu: string, left: string | null, loaded: string, at: number): SwapRow {
    return this.#repo.store.tx(() => {
      const id = this.#repo.swapStart({ endpoint: this.#endpoint, gpu, model_left: left, model_loaded: loaded, at, held: [], waiting: [] });
      this.#repo.swapEnd(id, at);
      return this.#repo.swap(id)!;   // no load-time sample: the duration is unknown
    });
  }

  /** Read-then-write on model_stats: called only inside #end's tx. */
  #sample(loaded: string, startedAt: number, endedAt: number): void {
    const sample = endedAt - startedAt;
    const old = this.#repo.modelStats(loaded)?.load_ms_ewma ?? null;
    this.#repo.setModelStats(loaded, { load_ms_ewma: old === null ? sample : old + EWMA_ALPHA * (sample - old) });
  }
}
