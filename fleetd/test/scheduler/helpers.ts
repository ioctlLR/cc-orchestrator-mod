// Sub-item 8a: the scheduler planner, pure (STEP-2-PLAN.md §2.7, §3 "8a"; DESIGN §5 "Leases arbitrate the
// GPU", "Resident set", "Ordering fleetd's own work", "Wait classes", "Paused", "Per-model limits",
// "Endpoint outage", the load-time tie-breakers; §3 Accounts; G58). Shared builders for plan-*.test.ts;
// each test file names the pins it covers.
//
// Contract the tests rely on, from ../../src/scheduler/plan.ts: §2.7 as sketched, plus the fields marked
// "+", which these tests pin (§2.7 should gain them):
//
//   export interface ReadyItem {                                   // + one ready local (ESA) task
//     task: TaskId; root: TaskId; model: string; account: AccountName; priority: number;
//     since: number;                                               // when it became ready (epoch ms)
//   }
//   export interface RunningItem {                                 // + one attempt fleetd holds a handle for
//     attempt: number; task: TaskId; root: TaskId; model: string; account: AccountName; priority: number;
//     state: 'running' | 'waiting' | 'held' | 'parked';            // AttemptHandle.state() less 'ended'
//     since: number;                                               // held: when the hold took; else when it last started
//     lastActive: number;                                          // its conversation's last model request
//   }
//   export type Turn = { cls: WaitClass; since: number } | null;   // +
//   export interface SchedInput {
//     now: number; ready: ReadyItem[]; running: RunningItem[]; models: ModelView[];
//     wanted: Record<string, Wanted[]>; leaseHeldSince: Record<string, number | null>; paused: boolean;
//     down: Set<string>; policy: PolicyConfig; accounts: Record<AccountName, WaitClass>;
//     turn: Turn;                                                  // + the previous Decision's turn (null at start)
//     maxTotal: Record<string, number>;                            // + endpoints.json max_total; absent = no cap
//     loadMs: Record<string, number>;                              // + load_ms_ewma per model; absent = 0
//     p95RequestMs: number;                                        // + p95 request duration (G58)
//   }
//   export interface WaitMessage {                                 // + named
//     account: AccountName; root: TaskId;                          // the recipient and its pipeline
//     by: number | null;                                           // + null: no bound (P12); §2.7 has number
//     holder: AccountName | 'other';                               // whose work has the GPU (P12)
//     kind: 'held' | 'starting' | 'yield';                         // + see P12
//   }
//   export interface Decision {
//     launch: TaskId[]; hold: { attempt: number; keepLease: boolean }[]; release: number[];
//     waitMessages: WaitMessage[];
//     turn: Turn;                                                  // + 8b feeds it back as the next input's turn
//   }
//   export function plan(i: SchedInput): Decision;
//
// G78 (BUILD-STATUS "Proposed design-doc changes"): ModelView has no field for where a model may be
// resident (/router's allowed placement, §5 Resident set). Until it has one, P3 stays conservative: a swap
// holds the work on every other model, even one that could stay resident beside the target.
//
// Rules pinned here that DESIGN.md and the plan leave implicit. Evaluation order: P11 → P10 → P9 turn (on
// the input) → P8/P7 model choice → P3/P9 holds → P5/P6 admission → P12 (on the plan's result).
//   P1  Scope: local work only (8b passes only ESA-backed tasks). A model is usable when it is in `models`
//       with a non-null maxParallel. Work on an unusable model is never launched or released and is ignored
//       for model choice, wait classes and wait messages; its running attempts are not held for that, but a
//       swap elsewhere still holds them (P3). Except (R2, R6): an attempt in flight (running/waiting) on a
//       model being swapped in — listed in `models` and either not resident or resident with state
//       'loading' — is a swap in progress whatever its reported limit, so it counts as usable work (P9
//       contention, the turn holder), makes that model current (P8) and occupied (P9), and the other class's
//       attempts there are held when incompatible; nothing is launched or released there while the limit is
//       null. Work on a model `models` does not list never counts.
//   P2  Plan lists are compared as sets: their order is the implementer's. The same input always gives a
//       deepEqual Decision, and the input is not mutated. plan() reads no clock and no randomness (the
//       tests make Date.now and Math.random throw while it runs).
//   P3  Compatibility: two models run side by side iff both are `resident`. Launching or releasing work on a
//       non-resident model is the swap request: in the same plan every running or waiting attempt on any
//       other model is held, nothing else launches, and the launches go out (their lease request makes the
//       router swap). A held attempt on a model incompatible with the chosen one stays held.
//   P4  Every planner hold is `keepLease: false` (a keepLease hold is 6b's resync, which 8b passes as
//       'running'). `hold` lists only 'running'/'waiting' attempts, `release` only 'held' ones.
//   P5  Limits per model: running + waiting + released + launched ≤ maxParallel; running + waiting + held +
//       parked + launched ≤ maxTotal[model]. Releasing a held attempt uses no new total. A class's work on a
//       model is own-blocked when that class's attempts there alone leave it no room (counted on the input,
//       attempts this plan holds counted as held): a ready task when the class's running + waiting ≥
//       maxParallel or its running + waiting + held + parked ≥ maxTotal; a held attempt when the class's
//       running + waiting ≥ maxParallel. A class's startable work: its ready tasks and held attempts on
//       usable models that are not own-blocked (attempts this plan holds count as held, since now).
//   P6  Within a model, admission walks one queue in this key order: (1) the turn's class before the other
//       class (turn null: one class); (2) within a class, held attempts before ready tasks; (3) held attempts
//       by lastActive desc, then attempt asc; ready tasks by priority desc, since asc, task id asc. The turn
//       class wins over held-first: the other class's held attempts wait behind the turn class's ready tasks.
//       Each item is admitted while P5 holds (an item that does not fit is skipped), counted over both
//       classes as in P5: running + waiting attempts plus this plan's releases and launches. So the other
//       class gets maxParallel minus the turn class's running, waiting, released and launched, less its own
//       running and waiting. Running work is never held to make room on its own model.
//   P7  A model's waiting work is its ready tasks plus its held attempts. Model choice inside one class,
//       among models where it can start something under P5: most waiting work, then the highest priority
//       in it, then the oldest `since`, then the lower loadMs (§5: load time is a tie-breaker), then model
//       id ascending.
//   P8  A class's current model: the one with its running or waiting attempts; else a resident model where
//       it has waiting work it can start under P5 (several resident ones run side by side). R1: when every
//       current model is resident, every other resident model where it has startable work is current too. A class stays
//       on its current model while that has in-flight or waiting (ready or held) work; it switches when that has none, or when
//       another model's oldest waiting work of that class has waited swap_quantum_ms, counted from
//       max(its since, leaseHeldSince[current] ?? now), so the clock of a model's work restarts when
//       another model gets the GPU (no flip-flop) and no quantum accrues before the current lease is granted.
//       R3: with several current models, leaseHeldSince[current] is the latest of the granted ones (own
//       keys, non-null); now only when none is granted. Yielding models (P10) are never chosen or current.
//   P9  Wait classes (accounts missing from `accounts` are patient). Contention: both classes have usable
//       work (running, waiting, held or ready). No contention → turn null. Only startable work (P5) can
//       win the turn: a class's wait is 0 when it has none, else now − max(oldest since of its startable
//       work, turn.since), a null turn counting as since = −∞. Turn null or urgent: patient's wait ≥ its
//       max → turn { patient, now }; else the turn stays (null becomes { urgent, now }). Turn patient:
//       urgent's wait ≥ its max → { urgent, now }; else it stays. The class without the turn starts no
//       model incompatible with the turn class's choice, and its attempts there are held. The turn class's
//       choice, for compatibility: the models it chose, plus, unless it swaps to a non-resident one, every
//       listed model its attempts are in flight on, usable or not (R2); with none of those, the yielding
//       models it has work on (R4), so that a yield does not let the other class swap.
//   P10 Yield (D-P2): wanted[m] has a holder that is not fleetd's own, leaseHeldSince[m] is not null and
//       now − leaseHeldSince[m] ≥ yield_min_hold_ms → every running/waiting attempt on m is held, nothing on
//       m is launched or released. w.model is ignored (a want on m's lease may name another model, e.g. the
//       one its holder swaps to): only the key m and w.holder count. fleetd's own holders: equal to `fleetd` or starting with `fleetd/` (ESA's
//       `fleetd/shared:<model>` and `fleetd/<job>`, engine.ts sharedLease and delegate). With the lease gone
//       (null) the held attempts are released as usual, so their lease request queues behind the other
//       client. Other models are unaffected.
//   P11 Paused: every running/waiting attempt held, nothing launched or released, no wait messages, turn
//       passed through. 'llama-router' in `down` (the only name the planner reads): nothing launched,
//       released or held, no wait messages, turn passed through.
//   P12 Wait messages (G58): at most one per (account, root) per plan; a root that qualifies for more than
//       one kind gets 'held' first, then 'starting', then 'yield'. `account` is the recipient; `holder` is
//       always whose work has the GPU after this plan: an account, or 'other' for another router client.
//       - 'held' and 'starting' exist only under contention (P9), never for a switch within one class, and
//         only for work the turn keeps off: startable work (P5) after this plan. A root with none gets
//         neither.
//       - 'held' (the losing side): every root of the class without the turn that has startable work after
//         this plan; holder: the lowest-named account of the turn class with usable work. by =
//         max(oldest since of its class's startable work after this plan, turn.since) + its class's
//         max_wait_ms + p95RequestMs + loadMs[model of the root's oldest startable item]: when its class's
//         wait reaches max_wait_ms the turn flips and P9 holds the other side, a bounded hold. by = null when that item's model is one the
//         turn class occupies after this plan (running, waiting, launched or released there): the root
//         waits for a slot, P6 holds no running work to free one, so no hold bounds it (DESIGN §5: a "by"
//         time, not a guess).
//         R5: a P10 yield hold is not a turn hold: work on a yielding model counts for 'held' only when a
//         P9/P3 hold also holds it or its model is incompatible with the turn class's choice. R7: when the
//         turn class's choice is only yielding models (R4), the GPU goes to the other client: the losing
//         side's roots get 'yield' (holder 'other', by now) instead of 'held'.
//       - 'starting' (§5: only to the second person, when their work holds the owner's): when the turn
//         class is urgent and this plan holds patient attempts (P9/P3 holds; R5: a yield hold is not one),
//         every urgent root launched or released here;
//         holder: as for 'held' (its own side has the GPU); by = now + p95RequestMs + loadMs[model it starts
//         on]. Never to patient.
//       - 'yield', with or without contention: every root with an attempt held, or work kept off, on a
//         yielding model (P10); holder 'other'; by = now (the router bounds no other client's turn).
//
// Rulings from the 8a review, 2026-10-20 (R1-R5 above): R1 resident current models run beside every
// resident model with startable work (DESIGN §5 Resident set, P3); R2 in-flight work on a non-resident model
// with no limit is a swap in progress (P1 vs P9); R3 the quantum counts from the latest granted lease; R4 a
// turn class whose only work is yielding still occupies those models; R5 a yield hold is not a turn hold.
// Re-review, 2026-10-20: R6 a listed model resident but still 'loading' is being swapped in too (/router
// residency and /status state are separate polls, and leases are granted while it loads); R2 counts only
// listed models; R7 under R4 the losing side is told 'yield', not 'held' naming an account.
// Fable ruling, 2026-10-20: R8 a turn class that occupies no model after this plan (no choice, nothing in
// flight, no yielding work) holds nothing, so the losing side gets no 'held'. R9 (extends R3) no quantum
// accrues while any current model is being swapped in (R6): the clock counts from now. R10 an attempt of
// the losing side held by P9/P3 on a swapping model with no limit yet (R2) is its startable work for
// 'held' (since now), though P5 cannot count it there.
// Note for 8b: mixed in-flight work for one class (an incompatible resident model and a swapping model in
// flight together), or in-flight work of the two classes incompatible with each other, which only a 6b resync
// produces, is 8b's input to normalise; the planner never makes it worse but does not repair it. 8b also
// drops duplicate model ids from `models` (the result would depend on input order).
// Note for 8b: carry a model's last known maxParallel through a load, so a swap target is not reported
// unusable (slots null) before its instances exist; R2 is the planner's fallback when it is.

import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { Wanted } from 'external-subagents/core';
import { plan, type Decision, type ReadyItem, type RunningItem, type SchedInput } from '../../src/scheduler/plan.ts';
import type { ModelView } from '../../src/router/monitor.ts';
import type { PolicyConfig } from '../../src/config/types.ts';

export const S = 1000;
export const MIN = 60 * S;
export const T0 = 1_800_000_000_000;
export const P95 = 20 * S;
export const LOAD: Record<string, number> = { qwen: 7 * S, flash: 21 * S, fast: 3 * S };
export const OWNER = 'owner';    // patient
export const SECOND = 'second';  // urgent

export const POLICY: PolicyConfig = {
  ask_issue_after_ms: 3_600_000, attachment_expiry_polls: 3, poll_interval_ms: 5000, stop_ignored_denies: 3,
  defaults: { max_attempts: 2, rounds: { test: 3, review: 3, qa: 2 }, active_ms: 2_700_000, priority: 0 },
  retention_days: 30, stale_days: 14, evidence_grace_days: 7, haiku: { input_tokens: 8000, digest_quiet_ms: 5000, digest_max_wait_ms: 60_000 }, citation_header_words: 40, max_cards: 20,
  swap_quantum_ms: 10 * MIN, yield_min_hold_ms: 120 * S,
  wait_classes: { urgent: { max_wait_ms: 5 * MIN }, patient: { max_wait_ms: 30 * MIN } },
  parcel_caps: { total_bytes: 1e8, file_bytes: 5e7, items: 100 }, token_expiry_warn_days: 30,
  min_release_age_days: 7, executable_config: [],
  anthropic_levers: { slow: 0.8, steer: 0.9, cap: 1.0 }, anthropic_max_turns: 100, stop_turn_grace_ms: 30_000, handoff_deadline_ms: 120_000,
};

export function view(id: string, o: Partial<ModelView> = {}): ModelView {
  const resident = o.resident ?? true;
  return {
    id, n_ctx: 65536, vision: false, state: resident ? 'ready' : 'unloaded', resident, gpus: resident ? [0] : [],
    inflight: 0, slots: 3, queued: 0, leases: [], maxParallel: 2, decodeTokS: null, prefillTokS: null, ...o,
  };
}
export const off = (id: string, o: Partial<ModelView> = {}): ModelView => view(id, { resident: false, ...o });

/** A ready task; its root is its own id unless given. `ago` is minutes before T0. */
export function rdy(task: number, model: string, account: string, o: { priority?: number; ago?: number; root?: number } = {}): ReadyItem {
  return { task, root: o.root ?? task, model, account, priority: o.priority ?? 0, since: T0 - (o.ago ?? 0) * MIN };
}
/** An attempt; task = attempt + 1000, root = attempt unless given. `ago`/`active` in minutes before T0. */
export function att(attempt: number, model: string, account: string, state: RunningItem['state'],
  o: { ago?: number; active?: number; root?: number; priority?: number } = {}): RunningItem {
  return {
    attempt, task: attempt + 1000, root: o.root ?? attempt, model, account, priority: o.priority ?? 0, state,
    since: T0 - (o.ago ?? 0) * MIN, lastActive: T0 - (o.active ?? o.ago ?? 0) * MIN,
  };
}

export function input(o: Partial<SchedInput> = {}): SchedInput {
  return {
    now: T0, ready: [], running: [], models: [], wanted: {}, leaseHeldSince: {}, paused: false, down: new Set(),
    policy: POLICY, accounts: { [OWNER]: 'patient', [SECOND]: 'urgent' }, turn: null, maxTotal: {},
    loadMs: { ...LOAD }, p95RequestMs: P95, ...o,
  };
}

/** plan() with Date.now and Math.random made to throw for its duration (P2). */
export function run(i: SchedInput): Decision {
  const now = Date.now;
  const random = Math.random;
  Date.now = () => { throw new Error('plan() read the clock'); };
  Math.random = () => { throw new Error('plan() read Math.random'); };
  try {
    return plan(i);
  } finally {
    Date.now = now;
    Math.random = random;
  }
}

const num = (a: number, b: number): number => a - b;
export type Msg = Decision['waitMessages'][number];
export function norm(d: Decision) {
  for (const h of d.hold) assert.equal(h.keepLease, false, `planner holds give up the lease (attempt ${h.attempt})`);
  return {
    launch: [...d.launch].sort(num),
    hold: d.hold.map((h) => h.attempt).sort(num),
    release: [...d.release].sort(num),
    waitMessages: [...d.waitMessages].sort((a: Msg, b: Msg) => a.account.localeCompare(b.account) || a.root - b.root),
    turn: d.turn,
  };
}

export interface Case { name: string; in: Partial<SchedInput>; launch?: number[]; hold?: number[]; release?: number[]; turn?: SchedInput['turn'] }
export function table(cases: Case[]): void {
  for (const c of cases) {
    it(c.name, () => {
      const n = norm(run(input(c.in)));
      assert.deepEqual(n.launch, c.launch ?? [], 'launch');
      assert.deepEqual(n.hold, c.hold ?? [], 'hold');
      assert.deepEqual(n.release, c.release ?? [], 'release');
      if ('turn' in c) assert.deepEqual(n.turn, c.turn, 'turn');
    });
  }
}

export const want = (holder: string, model: string): Wanted => ({ holder, model });
