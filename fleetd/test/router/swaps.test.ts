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
//   - A pending swap on g ends at the first later snapshot with g not loading and no model new on g (a
//     failed load; 7b implementation review; 7b's "no row" for it is overturned by the 0c ruling below). A
//     model that shows up on g after that, with no loading snapshot of g seen since, is a start = end swap at
//     that snapshot.
//   - A model newly on g with no loading snapshot of g seen records a swap with started_at = ended_at =
//     that snapshot's at.
//   - The first snapshot ever seen records nothing (initial residency is not a swap). An unload with nothing
//     newly resident records nothing. Repeated identical snapshots record nothing.
//   - The returned SwapRows are the stored rows (id, endpoint, gpu, started_at, ended_at set) with held and
//     waiting as stored: [] unless the scheduler set them (below). The `held` and `waiting` columns hold JSON
//     text, '[]' by default. After the end a row is not in openSwaps.
//
// Rules pinned for step 2 sub-item 0c (STEP-2-PLAN §3 "0c"; DESIGN §5 "Swap log": the attempts held and
// waiting are recorded, so the row exists while the swap runs). These replace 7b's "a row is written only
// once the swap ends":
//   - The first snapshot with g 'loading' (a swap starting, as above) inserts the row at once: started_at
//     that snapshot's at, ended_at null, model_loaded null (not yet known), model_left the first by name of
//     the models on g in the pre-swap snapshot (null when g was empty), held and waiting '[]'. openSwaps(E)
//     lists it while it runs. observe() still returns only the swaps that ended at that snapshot (so the
//     monitor emits 'swap' once per swap, at its end); the opening snapshot returns [].
//   - The end updates that same row (no second row): ended_at, model_loaded, and model_left by the rule
//     above (it may differ from the value written at the start); load_ms_ewma as below.
//   - A failed load (pending swap, g stops loading, nothing new on g) ENDS its row; the row is never deleted
//     (ruled 2026-10-20 at the 0c test review, overturning step 1 7b's "no row on a failed load": the log
//     keeps the attempts held and waiting for a load that failed). ended_at is that snapshot's at,
//     model_loaded stays null (model_left is not pinned); observe() returns [] for it (no 'swap' event), it
//     takes no load_ms_ewma sample, and it is no longer in openSwaps. The held/waiting set on it are kept,
//     and setSwapAttempts on it still works. A row with ended_at set and model_loaded null is a failed load.
//   - A start = end swap (no loading seen) is inserted already ended, as before; it is never open.
//   - Restart: a new SwapTracker over a store holding an open row for (E, g) takes that row as g's pending
//     swap (an adopted row). Ruled: the pre-swap set is rebuilt from the row's model_left alone ({ model_left },
//     or none when null), since the real pre-swap snapshot is gone; on a GPU that held two models before the
//     swap the other one is lost (it may then read as new at the end), and that loss is accepted. The first
//     snapshot after the restart is then not "initial residency" for g: g still loading → the same row stays
//     open, no second row; g not loading with a model new against { model_left } → that row ends there
//     (returned by observe); g not loading with nothing new → the failed-load rule (the row ends with
//     model_loaded null). An adopted row takes no load_ms_ewma sample when it ends (the tracker did not see
//     the whole load). Rows of other endpoints are not taken. GPUs with no open row keep the first-snapshot
//     rule.
//   - A mid-swap first snapshot (a fresh tracker's first snapshot has g 'loading' and there is no open row
//     for g, fleetd started mid-swap) records nothing, as any first snapshot. The row opens at the next
//     snapshot with g 'loading' (started_at that snapshot's at) with no guessed model_left: the pre-swap set
//     is taken as none, so model_left is null at the open and at the end. It takes no load_ms_ewma sample
//     when it ends (the load began before the tracker saw it). Not pinned: a mid-swap first snapshot followed
//     directly by one with g not loading.
//   - setSwapAttempts(id, held, waiting) (endpoints.test.ts) is how the scheduler fills the lists; the end
//     keeps them.
//   - model_stats.load_ms_ewma for model_loaded: the first sample sets it to ended_at − started_at; a later
//     sample moves it strictly between the old value and the sample (α not pinned). A start = end swap
//     (no loading seen, duration unknown), a failed load, an adopted row and a row opened after a mid-swap
//     first snapshot do not update it.
//
// Rules pinned at the 0c implementation review (2026-10-20):
//   - A mid-swap first snapshot applies only until g is next seen not loading: after that, a loading
//     snapshot of g is an ordinary swap start (pre-swap set from the previous snapshot, sampled).
//   - Restart with several open rows for (E, g): the latest (by started_at, then id) is adopted; each earlier
//     one ends at once, in the constructor, as a failed load (model_loaded null, no sample) with ended_at the
//     started_at of the row that superseded it.
//   - An adopted row whose GPU is in neither snapshot still ends at the first snapshot after the restart, as a
//     failed load (nothing on g is new).
//   - Missed /status polls (0c re-review): SwapTracker.missedPoll() is the monitor's signal that a /status poll
//     yielded no snapshot (key gate failed, read failed, body rejected; monitor.test.ts). A row pending at a
//     missed poll takes no load_ms_ewma sample when it ends, nor does a row opened at the first snapshot after
//     a missed poll (its load may have begun unseen). The flag is cleared by that snapshot: a swap opened
//     after it is sampled as usual. The endpoint's stored health is not consulted (it reflects the /router and
//     /v1/models reads too, and can turn 'up' before the next /status snapshot).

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
  id: number; endpoint: string; gpu: string; model_left: string | null; model_loaded: string | null;
  started_at: number; ended_at: number | null; held: string | null; waiting: string | null;
}
function swaps(): RawSwap[] {
  return store.db.prepare('SELECT * FROM swaps ORDER BY id').all().map((r: any) => ({ ...r }));
}

describe('SwapTracker: one GPU', () => {
  it('resident A, then loading, then resident B → one swap, start at the first loading, end at B ready', () => {
    assert.deepEqual(snap(0, READY, on0(A)), []);
    assert.deepEqual(snap(5_000, LOADING, {}), []);
    // 0c: the row is open from the first loading snapshot.
    const opened = swaps();
    assert.equal(opened.length, 1);
    assert.deepEqual({ ...opened[0], id: 0 }, {
      id: 0, endpoint: E, gpu: '0', model_left: A, model_loaded: null, started_at: T0 + 5_000, ended_at: null,
      held: '[]', waiting: '[]',
    });
    assert.deepEqual(store.endpoints.openSwaps(E).map((s) => s.id), [opened[0]!.id]);
    assert.deepEqual(snap(10_000, LOADING, {}), []);
    assert.equal(swaps().length, 1, 'a second loading snapshot opens nothing new');
    const row = one(snap(15_000, READY, on0(B)));
    assert.equal(row.id, opened[0]!.id, 'the end updates the row opened at the start');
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

/** No load_ms_ewma sample recorded for `model`. */
function noSample(model: string): void {
  const st = store.endpoints.modelStats(model);
  assert.ok(st === undefined || st.load_ms_ewma === null, `${model} load_ms_ewma ${st?.load_ms_ewma}`);
}

describe('SwapTracker: a failed load (7b implementation review; 0c ruling: the row ends)', () => {
  it('loading then not loading with nothing new → the row ends with model_loaded null, and the pending start is dropped', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    const [open] = store.endpoints.openSwaps(E);
    assert.ok(open, '0c: open while loading');
    assert.deepEqual(snap(10_000, READY, {}), [], 'a failed load is not returned');   // GPU ready, nothing resident
    assert.deepEqual(store.endpoints.openSwaps(E), [], 'the failed load\'s row is no longer open');
    const failed = swaps();
    assert.equal(failed.length, 1, 'the row is ended, never deleted');
    assert.equal(failed[0]?.id, open.id);
    assert.equal(failed[0]?.started_at, T0 + 5_000);
    assert.equal(failed[0]?.ended_at, T0 + 10_000);
    assert.equal(failed[0]?.model_loaded, null);
    assert.deepEqual(snap(15_000, READY, {}), []);
    assert.equal(swaps().length, 1, 'nothing more for the failed load');
    const row = one(snap(60_000, READY, on0(B)));         // later, B appears with no loading seen
    assert.notEqual(row.id, open.id);
    assert.equal(row.model_left, null);
    assert.equal(row.started_at, T0 + 60_000);           // not the failed load's start at 5 s
    assert.equal(row.ended_at, T0 + 60_000);
    assert.equal(swaps().length, 2);
    noSample(B);
  });

  it('a failed load with the old model still resident → the row ends; a later loading starts afresh', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, on0(A));
    assert.equal(store.endpoints.openSwaps(E).length, 1, '0c: open while loading');
    assert.deepEqual(snap(10_000, READY, on0(A)), []);
    const failed = swaps();
    assert.equal(failed.length, 1, 'ended, not deleted');
    assert.equal(failed[0]?.ended_at, T0 + 10_000);
    assert.equal(failed[0]?.model_loaded, null);
    noSample(A);
    snap(20_000, LOADING, {});
    assert.equal(store.endpoints.openSwaps(E).length, 1, 'a new row opens');
    const row = one(snap(26_000, READY, on0(B)));
    assert.notEqual(row.id, failed[0]?.id);
    assert.equal(row.started_at, T0 + 20_000);
    assert.equal(row.model_left, A);
    assert.equal(store.endpoints.modelStats(B)?.load_ms_ewma, 6_000);
    assert.equal(swaps().length, 2);
  });

  it('held and waiting set while the failed load ran are kept; setSwapAttempts on the ended row still works', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    const [open] = store.endpoints.openSwaps(E);
    assert.ok(open);
    store.endpoints.setSwapAttempts(open.id, [21], [22, 23]);
    assert.deepEqual(snap(10_000, READY, {}), []);
    const [r] = swaps();
    assert.equal(r?.ended_at, T0 + 10_000);
    assert.deepEqual(JSON.parse(r!.held as string), [21]);
    assert.deepEqual(JSON.parse(r!.waiting as string), [22, 23]);
    store.endpoints.setSwapAttempts(open.id, [21, 24], []);
    const [after] = swaps();
    assert.deepEqual(JSON.parse(after!.held as string), [21, 24]);
    assert.deepEqual(JSON.parse(after!.waiting as string), []);
    assert.equal(after?.ended_at, T0 + 10_000, 'still ended');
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
    assert.deepEqual(store.endpoints.openSwaps(E).map((r) => [r.gpu, r.started_at, r.model_left, r.model_loaded]),
      [['0', T0 + 5_000, A, null], ['1', T0 + 10_000, I, null]], '0c: one open row per loading GPU');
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

describe('SwapTracker: the open row and the scheduler\'s lists (0c)', () => {
  it('held and waiting set while the swap runs are kept on the ended row and in the returned SwapRow', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    const [open] = store.endpoints.openSwaps(E);
    assert.ok(open);
    store.endpoints.setSwapAttempts(open.id, [11, 12], [13]);
    assert.deepEqual(store.endpoints.openSwaps(E)[0]?.held, [11, 12]);
    snap(10_000, LOADING, {});
    const row = one(snap(15_000, READY, on0(B)));
    assert.equal(row.id, open.id);
    assert.deepEqual(row.held, [11, 12]);
    assert.deepEqual(row.waiting, [13]);
    const raw = swaps();
    assert.equal(raw.length, 1);
    assert.deepEqual(JSON.parse(raw[0]!.held as string), [11, 12]);
    assert.deepEqual(JSON.parse(raw[0]!.waiting as string), [13]);
    assert.equal(raw[0]!.model_loaded, B);
    assert.equal(raw[0]!.ended_at, T0 + 15_000);
  });

  it('model_left at the start is the first by name of g\'s models; the end resets it by the end rule', () => {
    // Two models on GPU 0; loading a third keeps both: the end has no model left.
    snap(0, READY, on0(A, C));
    snap(5_000, LOADING, on0(A, C));
    assert.equal(store.endpoints.openSwaps(E)[0]?.model_left, C, 'first by name of the pre-swap models');
    const row = one(snap(9_000, READY, on0(A, C, B)));
    assert.equal(row.model_left, null, 'nothing left GPU 0');
    assert.equal(swaps()[0]?.model_left, null);
  });

  it('an empty GPU loading: the open row\'s model_left is null', () => {
    snap(0, READY, {});
    snap(5_000, LOADING, {});
    assert.equal(store.endpoints.openSwaps(E)[0]?.model_left, null);
  });

  it('a start = end swap is never open: it is inserted already ended', () => {
    snap(0, READY, on0(A));
    one(snap(15_000, READY, on0(B)));
    assert.deepEqual(store.endpoints.openSwaps(E), []);
    assert.equal(swaps()[0]?.ended_at, T0 + 15_000);
  });
});

describe('SwapTracker: a restart with an open row (0c)', () => {
  /** A swap A → ? open on GPU 0 since 5 s, then a fresh tracker (fleetd restarted). */
  function openThenRestart(): number {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    const [open] = store.endpoints.openSwaps(E);
    assert.ok(open);
    tracker = new SwapTracker(store.endpoints, E);
    return open.id;
  }

  it('still loading at the first snapshot after the restart: the same row stays open, no second row', () => {
    const id = openThenRestart();
    assert.deepEqual(snap(20_000, LOADING, {}), []);
    assert.deepEqual(store.endpoints.openSwaps(E).map((s) => s.id), [id]);
    assert.equal(swaps().length, 1);
    const row = one(snap(30_000, READY, on0(B)));
    assert.equal(row.id, id, 'the row opened before the restart is the one that ends');
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(row.ended_at, T0 + 30_000);
    assert.equal(row.model_left, A);
    assert.equal(row.model_loaded, B);
    assert.equal(swaps().length, 1);
    noSample(B);   // an adopted row takes no sample
  });

  it('ready with a new model at the first snapshot after the restart: that row ends there (not initial residency)', () => {
    const id = openThenRestart();
    const row = one(snap(12_000, READY, on0(B)));
    assert.equal(row.id, id);
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(row.ended_at, T0 + 12_000);
    assert.equal(row.model_left, A, 'A, the pre-swap model kept on the row, is gone');
    assert.equal(row.model_loaded, B);
    assert.deepEqual(store.endpoints.openSwaps(E), []);
    assert.equal(swaps().length, 1);
    noSample(B);   // an adopted row takes no sample
  });

  it('the scheduler\'s lists set before the restart survive to the end', () => {
    const id = openThenRestart();
    store.endpoints.setSwapAttempts(id, [7], [8, 9]);
    const row = one(snap(12_000, READY, on0(B)));
    assert.deepEqual(row.held, [7]);
    assert.deepEqual(row.waiting, [8, 9]);
  });

  it('the old model back and not loading after the restart: nothing new against { model_left }, the row ends as a failed load', () => {
    const id = openThenRestart();
    assert.deepEqual(snap(12_000, READY, on0(A)), [], 'a failed load is not returned');
    assert.deepEqual(store.endpoints.openSwaps(E), []);
    const rows = swaps();
    assert.equal(rows.length, 1, 'ended, never deleted');
    assert.equal(rows[0]?.id, id);
    assert.equal(rows[0]?.ended_at, T0 + 12_000);
    assert.equal(rows[0]?.model_loaded, null);
    noSample(A);
  });

  it('a row opened onto an empty GPU (model_left null): any model at the end is new', () => {
    snap(0, READY, {});
    snap(5_000, LOADING, {});
    const id = store.endpoints.openSwaps(E)[0]?.id;
    tracker = new SwapTracker(store.endpoints, E);
    const row = one(snap(9_000, READY, on0(B)));
    assert.equal(row.id, id);
    assert.equal(row.model_left, null);
    assert.equal(row.model_loaded, B);
  });

  it('only GPUs with an open row are continued; another endpoint\'s open row is not taken', () => {
    const other = store.endpoints.swapStart({ endpoint: 'elsewhere', gpu: '1', model_left: null, model_loaded: null, at: T0 });
    snap(0, { '0': 'ready', '1': 'ready' }, { [A]: [0], [I]: [1] });
    snap(5_000, { '0': 'loading', '1': 'ready' }, { [I]: [1] });
    const id = store.endpoints.openSwaps(E)[0]?.id;
    tracker = new SwapTracker(store.endpoints, E);
    // First snapshot after the restart: GPU 0 ends its swap; GPU 1 changed too but has no open row and
    // this is the tracker's first snapshot, so it is initial residency there.
    const rows = snap(10_000, { '0': 'ready', '1': 'ready' }, { [B]: [0], [C]: [1] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, id);
    assert.equal(rows[0]?.gpu, '0');
    assert.deepEqual(store.endpoints.openSwaps('elsewhere').map((s) => s.id), [other], 'untouched');
    assert.equal(swaps().filter((s) => s.endpoint === E).length, 1);
  });

  it('after the restart, a later swap is tracked as usual', () => {
    openThenRestart();
    one(snap(12_000, READY, on0(B)));
    snap(20_000, LOADING, {});
    assert.equal(store.endpoints.openSwaps(E).length, 1);
    const back = one(snap(26_000, READY, on0(A)));
    assert.equal(back.model_left, B);
    assert.equal(back.started_at, T0 + 20_000);
    assert.equal(swaps().length, 2);
    assert.equal(store.endpoints.modelStats(A)?.load_ms_ewma, 6_000, 'a swap seen whole after the restart is sampled');
  });
});

describe('SwapTracker: a mid-swap first snapshot (0c)', () => {
  it('records nothing; the row opens at the next loading snapshot with model_left null and takes no sample', () => {
    // fleetd started mid-swap: GPU 0 already loading, A still showing, no open row in the store.
    assert.deepEqual(snap(0, LOADING, on0(A)), []);
    assert.equal(swaps().length, 0, 'the first snapshot records nothing');
    assert.deepEqual(snap(5_000, LOADING, {}), []);
    const [open] = store.endpoints.openSwaps(E);
    assert.ok(open, 'the row opens at the next loading snapshot');
    assert.equal(open.started_at, T0 + 5_000);
    assert.equal(open.model_left, null, 'no guessed model_left');
    assert.equal(open.model_loaded, null);
    assert.equal(swaps().length, 1);
    const row = one(snap(12_000, READY, on0(B)));
    assert.equal(row.id, open.id);
    assert.equal(row.started_at, T0 + 5_000);
    assert.equal(row.ended_at, T0 + 12_000);
    assert.equal(row.model_left, null, 'the pre-swap set is taken as none');
    assert.equal(row.model_loaded, B);
    assert.equal(swaps().length, 1);
    noSample(B);
  });
});

describe('SwapTracker: 0c implementation review regressions', () => {
  it('a mid-swap first snapshot then a ready one: a later swap is ordinary (model_left set, sampled)', () => {
    snap(0, LOADING, on0(A));                 // fleetd started mid-swap
    snap(5_000, READY, on0(A));               // the load finished with nothing new: mid-swap no longer applies
    assert.equal(swaps().length, 0);
    snap(10_000, LOADING, {});
    const [open] = store.endpoints.openSwaps(E);
    assert.equal(open?.model_left, A, 'the pre-swap set is the previous snapshot');
    const row = one(snap(16_000, READY, on0(B)));
    assert.equal(row.model_left, A);
    assert.equal(row.model_loaded, B);
    assert.equal(store.endpoints.modelStats(B)?.load_ms_ewma, 6_000);
  });

  it('restart with two open rows on one GPU: the earlier ends as a failed load, the later is adopted', () => {
    const early = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: A, model_loaded: null, at: T0 + 1_000 });
    const late = store.endpoints.swapStart({ endpoint: E, gpu: '0', model_left: C, model_loaded: null, at: T0 + 3_000 });
    tracker = new SwapTracker(store.endpoints, E);
    const e = store.endpoints.swap(early)!;
    assert.equal(e.ended_at, T0 + 3_000, 'ended at the superseding row\'s start');
    assert.equal(e.model_loaded, null);
    assert.deepEqual(store.endpoints.openSwaps(E).map((s) => s.id), [late]);
    const row = one(snap(8_000, READY, on0(B)));
    assert.equal(row.id, late);
    assert.equal(row.model_left, C);
    assert.equal(row.model_loaded, B);
    assert.equal(store.endpoints.openSwaps(E).length, 0);
    noSample(B);
  });

  it('restart with an open row whose GPU is in no snapshot: it ends at the first snapshot as a failed load', () => {
    const id = store.endpoints.swapStart({ endpoint: E, gpu: '1', model_left: I, model_loaded: null, at: T0 + 1_000 });
    tracker = new SwapTracker(store.endpoints, E);
    assert.deepEqual(snap(5_000, READY, on0(A)), []);
    const r = store.endpoints.swap(id)!;
    assert.equal(r.ended_at, T0 + 5_000);
    assert.equal(r.model_loaded, null);
    assert.equal(store.endpoints.openSwaps(E).length, 0);
    assert.equal(swaps().length, 1, 'GPU 0\'s initial residency records nothing');
  });

  it('a pending row spanning a missed /status poll ends with no sample', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    tracker.missedPoll();                                         // the polls in between yielded nothing
    tracker.missedPoll();
    const row = one(snap(30_000, READY, on0(B)));
    assert.equal(row.model_loaded, B);
    assert.equal(row.ended_at, T0 + 30_000);
    noSample(B);
  });

  it('a row opened at the first snapshot after a missed poll takes no sample; a later swap does', () => {
    snap(0, READY, on0(A));
    tracker.missedPoll();
    snap(5_000, LOADING, {});                 // the load may have begun during the missed poll
    one(snap(10_000, READY, on0(B)));
    noSample(B);
    snap(20_000, LOADING, {});
    one(snap(27_000, READY, on0(C)));
    assert.equal(store.endpoints.modelStats(C)?.load_ms_ewma, 7_000, 'the flag does not stick');
  });

  it('the stored endpoint health is not consulted: a swap seen whole while \'down\' is stored is sampled', () => {
    store.endpoints.setState(E, 'down', 'unreachable', 'models reads failing');
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    one(snap(9_000, READY, on0(B)));
    assert.equal(store.endpoints.modelStats(B)?.load_ms_ewma, 4_000);
  });

  it('a failed end write leaves the row pending, and the next snapshot ends it', () => {
    snap(0, READY, on0(A));
    snap(5_000, LOADING, {});
    const repo = store.endpoints;
    const real = repo.swapEnd.bind(repo);
    repo.swapEnd = () => { throw new Error('disk full'); };
    assert.throws(() => snap(9_000, READY, on0(B)), /disk full/);
    repo.swapEnd = real;
    assert.equal(repo.openSwaps(E).length, 1, 'the row is still open');
    const row = one(snap(12_000, READY, on0(B)));
    assert.equal(row.model_loaded, B);
    assert.equal(row.ended_at, T0 + 12_000);
  });
});
