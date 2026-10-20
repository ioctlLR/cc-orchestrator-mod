// Sub-item 7b: the swap log (DESIGN §5 "Swap log", "Resident set", "fleetd records observed load time"; §8;
// STEP-1-PLAN §2.3 EndpointRepo, §3 7b "swaps", §7 G23 as ruled at the 7b test review).
//
// Contract this file relies on, from ../../src/router/swaps.ts:
//   export interface Snapshot {
//     at: number;
//     gpus: Record<string, string>;          // gpu_status: GPU key → state
//     resident: Record<string, number[]>;    // model → the GPUs it is resident on
//   }
//   export class SwapTracker {
//     constructor(repo: EndpointRepo, endpoint: string);
//     observe(s: Snapshot): SwapRow[];       // the swaps that ended at this snapshot (often [])
//   }
// The monitor (monitor.test.ts) feeds it only from /status reads: gpu_status, and each model in state
// 'ready' with its `gpus`. A GPU number n is the GPU key String(n).
//
// Rules pinned here (G23, ruled 2026-10-20 at the 7b test review):
//   - Swaps are per GPU. A GPU's models are those whose `resident` list includes it. A GPU whose models
//     do not change gets no row; each GPU whose models change gets its own row (so a change on two GPUs is
//     two rows).
//   - A swap on GPU g starts at the first snapshot with g 'loading' (whether or not the old model still
//     shows), and ends at the first later snapshot with g not loading and a model on g that the pre-swap
//     snapshot (the last one before the start) did not have there. model_left: a model on g before and not
//     at the end, or null (a load onto an empty GPU). model_loaded: the model new on g at the end.
//   - A pending swap on g ends with no row at the first later snapshot with g not loading and no model new on
//     g (a failed load; 7b implementation review). A model that shows up on g after that, with no loading
//     snapshot of g seen since, is a start = end swap at that snapshot.
//   - A model newly on g with no loading snapshot of g seen records a swap with started_at = ended_at =
//     that snapshot's at.
//   - The first snapshot ever seen records nothing (initial residency is not a swap). An unload with nothing
//     newly resident records nothing. Repeated identical snapshots record nothing.
//   - The returned SwapRows are the stored rows (id, endpoint, gpu, started_at, ended_at set) with held []
//     and waiting [] (attempts are step 2). The `held` and `waiting` columns hold the JSON text '[]' (NewSwap
//     gains held/waiting fields defaulting to []). Whether a row is inserted at the start (and is in
//     openSwaps meanwhile) or only at the end is not pinned; after the end it is not in openSwaps.
//   - model_stats.load_ms_ewma for model_loaded: the first sample sets it to ended_at − started_at; a later
//     sample moves it strictly between the old value and the sample (α not pinned). A start = end swap
//     (no loading seen, duration unknown) does not update it.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import { SwapTracker } from '../../src/router/swaps.ts';

const E = 'llama-router';
const A = 'Qwen3.8-Flash-Next';
const B = 'Qwen3.8-27B';
const C = 'Qwen3.6-35B-A3B';
const I = 'tiny-igpu';          // a small model on GPU 1, the iGPU (§5)
const READY = { '0': 'ready' };
const LOADING = { '0': 'loading' };

let clock: FakeClock;
let store: Store;
let tracker: SwapTracker;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  tracker = new SwapTracker(store.endpoints, E);
});
afterEach(() => store.close());

/** model list → resident map on GPU 0. */
function on0(...models: string[]): Record<string, number[]> {
  return Object.fromEntries(models.map((m) => [m, [0]]));
}

/** One snapshot at T0 + ms, with the store's clock moved there too. */
function snap(ms: number, gpus: Record<string, string>, resident: Record<string, number[]>) {
  const at = T0 + ms;
  if (at > clock.now()) clock.advance(at - clock.now());
  return tracker.observe({ at, gpus, resident });
}

/** The single swap a snapshot ended. */
function one(rows: ReturnType<typeof snap>) {
  assert.equal(rows.length, 1, `expected one swap, got ${JSON.stringify(rows)}`);
  return rows[0]!;
}

interface RawSwap {
  id: number; endpoint: string; gpu: string; model_left: string | null; model_loaded: string;
  started_at: number; ended_at: number | null; held: string | null; waiting: string | null;
}
function swaps(): RawSwap[] {
  return store.db.prepare('SELECT * FROM swaps ORDER BY id').all().map((r: any) => ({ ...r }));
}

describe('SwapTracker: one GPU', () => {
  it('resident A, then loading, then resident B → one swap, start at the first loading, end at B ready', () => {
    assert.deepEqual(snap(0, READY, on0(A)), []);
    assert.deepEqual(snap(5_000, LOADING, {}), []);
    assert.deepEqual(snap(10_000, LOADING, {}), []);
    const row = one(snap(15_000, READY, on0(B)));
    assert.equal(row.endpoint, E);
    assert.equal(row.gpu, '0');
    assert.equal(row.model_left, A);
    assert.equal(row.model_loaded, B);
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(row.ended_at, T0 + 15_000);
    assert.deepEqual(row.held, []);
    assert.deepEqual(row.waiting, []);
    assert.deepEqual(swaps(), [{
      id: row.id, endpoint: E, gpu: '0', model_left: A, model_loaded: B, started_at: T0 + 5_000, ended_at: T0 + 15_000,
      held: '[]', waiting: '[]',
    }]);
    assert.deepEqual(store.endpoints.openSwaps(E), []);
  });

  it('the old model still showing at the first loading snapshot: the start is still that snapshot', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, on0(A));
    snap(10_000, LOADING, {});
    const row = one(snap(12_000, READY, on0(B)));
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(row.ended_at, T0 + 12_000);
    assert.equal(row.model_left, A);
  });

  it('B ready while the GPU still shows loading does not end the swap', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    assert.deepEqual(snap(10_000, LOADING, on0(B)), []);
    const row = one(snap(15_000, READY, on0(B)));
    assert.equal(row.ended_at, T0 + 15_000);
    assert.equal(swaps().length, 1);
  });

  it('a residency change with no loading snapshot seen → a swap with start = end = that snapshot (G23)', () => {
    snap(0, READY, on0(A));
    const row = one(snap(15_000, READY, on0(B)));
    assert.equal(row.model_left, A);
    assert.equal(row.model_loaded, B);
    assert.equal(row.started_at, T0 + 15_000);
    assert.equal(row.ended_at, T0 + 15_000);
    assert.equal(swaps().length, 1);
  });

  it('the first snapshot ever is not a swap', () => {
    assert.deepEqual(snap(0, READY, on0(B)), []);
    assert.equal(swaps().length, 0);
  });

  it('nothing resident, then loading, then B: a swap with model_left null', () => {
    assert.deepEqual(snap(0, READY, {}), []);
    snap(5_000, LOADING, {});
    const row = one(snap(9_000, READY, on0(B)));
    assert.equal(row.model_left, null);
    assert.equal(row.model_loaded, B);
    assert.equal(row.started_at, T0 + 5_000);
  });

  it('an unload with nothing loaded is not a swap; steady snapshots are not swaps', () => {
    snap(0, READY, on0(A));
    snap(5_000, READY, on0(A));
    snap(10_000, READY, on0(A));
    assert.deepEqual(snap(15_000, READY, {}), []);
    assert.deepEqual(snap(20_000, READY, {}), []);
    assert.equal(swaps().length, 0);
  });

  it('two swaps in a row are two rows', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    snap(10_000, READY, on0(B));
    snap(15_000, LOADING, {});
    const back = one(snap(30_000, READY, on0(A)));
    assert.equal(back.model_left, B);
    assert.equal(back.model_loaded, A);
    assert.equal(back.started_at, T0 + 15_000);
    assert.deepEqual(swaps().map((s) => [s.model_left, s.model_loaded]), [[A, B], [B, A]]);
  });
});

describe('SwapTracker: a failed load (7b implementation review)', () => {
  it('loading then not loading with nothing new → no row, and the pending start is dropped', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    assert.deepEqual(snap(10_000, READY, {}), []);        // the load failed: GPU ready, nothing resident
    assert.deepEqual(snap(15_000, READY, {}), []);
    assert.equal(swaps().length, 0);
    const row = one(snap(60_000, READY, on0(B)));         // later, B appears with no loading seen
    assert.equal(row.model_left, null);
    assert.equal(row.started_at, T0 + 60_000);           // not the failed load's start at 5 s
    assert.equal(row.ended_at, T0 + 60_000);
    const st = store.endpoints.modelStats(B);
    assert.ok(st === undefined || st.load_ms_ewma === null, `load_ms_ewma ${st?.load_ms_ewma}`);
  });

  it('a failed load with the old model still resident → no row; a later loading starts afresh', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, on0(A));
    assert.deepEqual(snap(10_000, READY, on0(A)), []);
    snap(20_000, LOADING, {});
    const row = one(snap(26_000, READY, on0(B)));
    assert.equal(row.started_at, T0 + 20_000);
    assert.equal(row.model_left, A);
    assert.equal(store.endpoints.modelStats(B)?.load_ms_ewma, 6_000);
  });
});

describe('SwapTracker: several GPUs (GPU 1 is the iGPU)', () => {
  it('a swap on GPU 0 while GPU 1 keeps its model → one row, for GPU 0', () => {
    snap(0, { '0': 'ready', '1': 'ready' }, { [A]: [0], [I]: [1] });
    snap(5_000, { '0': 'loading', '1': 'ready' }, { [I]: [1] });
    const row = one(snap(10_000, { '0': 'ready', '1': 'ready' }, { [B]: [0], [I]: [1] }));
    assert.equal(row.gpu, '0');
    assert.equal(row.model_left, A);
    assert.equal(row.model_loaded, B);
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(swaps().length, 1);
  });

  it('a swap on GPU 1 alone → one row, for GPU 1', () => {
    snap(0, { '0': 'ready', '1': 'ready' }, { [A]: [0], [I]: [1] });
    snap(5_000, { '0': 'ready', '1': 'loading' }, { [A]: [0] });
    const row = one(snap(8_000, { '0': 'ready', '1': 'ready' }, { [A]: [0], [C]: [1] }));
    assert.equal(row.gpu, '1');
    assert.equal(row.model_left, I);
    assert.equal(row.model_loaded, C);
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(row.ended_at, T0 + 8_000);
  });

  it('both GPUs change → two rows, one per GPU, each with its own start', () => {
    snap(0, { '0': 'ready', '1': 'ready' }, { [A]: [0], [I]: [1] });
    snap(5_000, { '0': 'loading', '1': 'ready' }, { [I]: [1] });
    snap(10_000, { '0': 'loading', '1': 'loading' }, {});
    const rows = snap(20_000, { '0': 'ready', '1': 'ready' }, { [B]: [0], [C]: [1] });
    assert.equal(rows.length, 2);
    const byGpu = Object.fromEntries(rows.map((r) => [r.gpu, r]));
    assert.equal(byGpu['0']?.model_left, A);
    assert.equal(byGpu['0']?.model_loaded, B);
    assert.equal(byGpu['0']?.started_at, T0 + 5_000);
    assert.equal(byGpu['1']?.model_left, I);
    assert.equal(byGpu['1']?.model_loaded, C);
    assert.equal(byGpu['1']?.started_at, T0 + 10_000);
    assert.deepEqual(swaps().map((s) => s.gpu).sort(), ['0', '1']);
  });

  it('GPU 1 steady and GPU 0 steady over many snapshots → no rows', () => {
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(snap(i * 5_000, { '0': 'ready', '1': 'ready' }, { [A]: [0], [I]: [1] }), []);
    }
    assert.equal(swaps().length, 0);
  });
});

describe('SwapTracker: load_ms_ewma', () => {
  it('the first swap sets it to the swap\'s duration; the next moves it strictly between', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    snap(15_000, READY, on0(B));                    // B: 10 s
    assert.equal(store.endpoints.modelStats(B)?.load_ms_ewma, 10_000);
    snap(20_000, LOADING, {});
    snap(25_000, READY, on0(A));                    // A: 5 s
    assert.equal(store.endpoints.modelStats(A)?.load_ms_ewma, 5_000);
    snap(30_000, LOADING, {});
    snap(50_000, READY, on0(B));                    // B: 20 s
    const b = store.endpoints.modelStats(B)?.load_ms_ewma;
    assert.ok(typeof b === 'number' && b > 10_000 && b < 20_000, `load_ms_ewma ${b}`);
  });

  it('a start = end swap (no loading seen) does not update it', () => {
    snap(0, READY, on0(A));
    snap(15_000, READY, on0(B));
    assert.equal(swaps().length, 1);
    const s = store.endpoints.modelStats(B);
    assert.ok(s === undefined || s.load_ms_ewma === null, `load_ms_ewma ${s?.load_ms_ewma}`);
  });
});
