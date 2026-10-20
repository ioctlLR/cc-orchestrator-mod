// plan: the scheduler's pure planner (STEP-2-PLAN §2.7, §3 "8a"; DESIGN §5 "Leases arbitrate the GPU",
// "Resident set", "Ordering fleetd's own work", "Wait classes", "Paused", "Per-model limits", "Endpoint
// outage"; G58). The rules are pinned P1-P12 (with the review rulings R1-R10) in the header of
// test/scheduler/helpers.ts; each block below
// names the pin it implements. Evaluation order (helpers.ts): P11 → P10 → P9 turn → P8/P7 model choice →
// P3/P9 holds → P5/P6 admission → P12.
//
// Pure: reads no clock or randomness, does no I/O, never mutates its input. Every list it walks is sorted
// first, so the input lists' order cannot change the result (P2).

import type { AccountName, TaskId, WaitClass } from '../domain.ts';
import type { ModelView } from '../router/discovery.ts';
import type { Decision, ReadyItem, RunningItem, SchedInput, Turn, WaitMessage } from './types.ts';

export type { Decision, ReadyItem, RunningItem, SchedInput, Turn, WaitMessage } from './types.ts';

type State = RunningItem['state'];

/** An attempt as this plan sees it: its state after the holds and releases decided so far. */
interface Slot { model: string; cls: WaitClass; state: State; since: number; att?: RunningItem }

/** Waiting work (P7): a ready task or a held attempt. `id` is the task or the attempt. */
interface Item {
  kind: 'ready' | 'held'; id: number; root: TaskId; model: string; account: AccountName; cls: WaitClass;
  priority: number; since: number; lastActive: number;
}

interface Ctx {
  i: SchedInput;
  now: number;
  listed: Map<string, ModelView>; // every model the router lists
  usable: Map<string, ModelView>; // P1: listed with a non-null maxParallel
  yielding: Set<string>; // P10
  ready: ReadyItem[]; // sorted by task
  atts: RunningItem[]; // sorted by attempt
  heldOnInput: Set<number>;
}

const CLASSES: readonly WaitClass[] = ['urgent', 'patient'];
const other = (c: WaitClass): WaitClass => (c === 'urgent' ? 'patient' : 'urgent');
const cmp = (a: number | string, b: number | string): number => (a < b ? -1 : a > b ? 1 : 0);

function classOf(i: SchedInput, account: AccountName): WaitClass {
  return Object.hasOwn(i.accounts, account) ? i.accounts[account]! : 'patient'; // P9: missing = patient
}
const maxTotal = (c: Ctx, m: string): number => (Object.hasOwn(c.i.maxTotal, m) ? c.i.maxTotal[m]! : Infinity);
const loadMs = (c: Ctx, m: string): number => (Object.hasOwn(c.i.loadMs, m) ? c.i.loadMs[m]! : 0);
const resident = (c: Ctx, m: string): boolean => c.listed.get(m)?.resident ?? false;
const inFlight = (s: State): boolean => s === 'running' || s === 'waiting';
/** R2/R6: a listed model being swapped in: not resident yet, or resident and still loading (/router and
 *  /status are separate polls, and leases are granted while the model loads). */
function swapping(c: Ctx, m: string): boolean {
  const v = c.listed.get(m);
  return v !== undefined && (!v.resident || v.state === 'loading');
}
/** Where in-flight attempts count as usable work (P1, R2): a usable model, or one being swapped in. */
const counts = (c: Ctx, m: string): boolean => c.usable.has(m) || swapping(c, m);

function empty(turn: Turn): Decision {
  return { launch: [], hold: [], release: [], waitMessages: [], turn };
}

export function plan(i: SchedInput): Decision {
  const now = i.now;

  // ── P11: outage and pause ────────────────────────────────────────────────────────────────────────────
  if (i.down.has('llama-router')) return empty(i.turn);
  const atts = [...i.running].sort((a, b) => a.attempt - b.attempt);
  if (i.paused) {
    const d = empty(i.turn);
    d.hold = atts.filter((a) => inFlight(a.state)).map((a) => ({ attempt: a.attempt, keepLease: false }));
    return d;
  }

  // ── P1: usable models (launch and release only there); residency from every listed model ────────────
  const listed = new Map<string, ModelView>();
  for (const v of [...i.models].sort((a, b) => cmp(a.id, b.id))) if (!listed.has(v.id)) listed.set(v.id, v);
  const usable = new Map([...listed].filter(([, v]) => v.maxParallel !== null));
  const c: Ctx = {
    i, now, listed, usable, yielding: yieldingModels(i), ready: [...i.ready].sort((a, b) => a.task - b.task), atts,
    heldOnInput: new Set(atts.filter((a) => a.state === 'held').map((a) => a.attempt)),
  };

  // ── P10: yield. Every running/waiting attempt on a yielding model is held; nothing there starts. ──────
  const holds = new Set<number>();
  for (const a of atts) if (c.yielding.has(a.model) && inFlight(a.state)) holds.add(a.attempt);
  const turnHolds = new Set<number>(); // the P9 and P3 holds: what the turn and the swap hold, not the yield

  // ── P9: the turn, on the input with the holds so far counted as held (since now) ────────────────────
  const view0 = slots(c, holds, new Set(), []);
  const contention = CLASSES.every((k) => hasUsableWork(c, k));
  const turn = nextTurn(c, contention, view0);

  // ── P8/P7: model choice, the turn class first; the other class only on compatible models (P9) ────────
  const order: WaitClass[] = turn ? [turn.cls, other(turn.cls)] : [...CLASSES];
  const first = choose(c, view0, order[0]!, () => true);
  // What the turn class occupies after this plan: its choice, plus (unless it swaps) the models its
  // in-flight attempts are on, usable or not; with none of those, the yielding models it has work on.
  let occupied = first.some((m) => !resident(c, m)) ? [...first]
    : [...new Set([...first, ...inFlightModels(view0, order[0]!).filter((m) => c.listed.has(m))])].sort();
  const yieldWith = occupied.length === 0 ? yieldingWith(c, order[0]!) : []; // R4: its only work is yielding
  const yieldOnly = yieldWith.length > 0;
  if (yieldOnly) occupied = yieldWith;
  const compatible = (m: string): boolean => turn === null
    || occupied.every((t) => t === m || (resident(c, t) && resident(c, m)));
  const second = choose(c, view0, order[1]!, compatible);

  // ── P9: the class without the turn keeps nothing in flight on a model incompatible with the turn's ──
  if (turn) {
    for (const a of atts) {
      if (classOf(i, a.account) === order[1] && inFlight(a.state) && counts(c, a.model) && !compatible(a.model)) {
        turnHolds.add(a.attempt);
      }
    }
  }

  // ── P5/P6: admission per model, one queue over both classes ─────────────────────────────────────────
  const chosen = [new Set(first), new Set(second)];
  const models = [...new Set([...first, ...second])]; // the turn class's models first
  const view1 = slots(c, new Set([...holds, ...turnHolds]), new Set(), []);
  let launch: Item[] = [];
  for (const m of models) launch.push(...admit(c, view1, m, order.filter((_, k) => chosen[k]!.has(m))));

  // ── P3: a launch or release on a non-resident model is the swap request ─────────────────────────────
  const target = models.find((m) => !resident(c, m) && launch.some((x) => x.model === m));
  if (target !== undefined) {
    for (const a of atts) if (a.model !== target && inFlight(a.state)) turnHolds.add(a.attempt);
    launch = launch.filter((x) => x.model === target);
  }
  const launched = launch.filter((x) => x.kind === 'ready');
  const released = launch.filter((x) => x.kind === 'held');
  for (const h of turnHolds) holds.add(h);

  // ── P12: wait messages, on the plan's result ────────────────────────────────────────────────────────
  const waitMessages = messages(c, turn, { holds, turnHolds, compatible, yieldOnly, occupies: occupied.length > 0 }, launched, released);

  return {
    launch: launched.map((x) => x.id).sort((a, b) => a - b),
    hold: [...holds].sort((a, b) => a - b).map((attempt) => ({ attempt, keepLease: false })), // P4
    release: released.map((x) => x.id).sort((a, b) => a - b),
    waitMessages,
    turn,
  };
}

const inFlightModels = (view: Slot[], cls: WaitClass): string[] =>
  [...new Set(view.filter((s) => s.cls === cls && inFlight(s.state)).map((s) => s.model))].sort();

/** The yielding models a class has usable work on (ready, or an attempt not parked). */
function yieldingWith(c: Ctx, cls: WaitClass): string[] {
  const ms = new Set<string>();
  for (const r of c.ready) if (c.yielding.has(r.model) && c.usable.has(r.model) && classOf(c.i, r.account) === cls) ms.add(r.model);
  for (const a of c.atts) {
    if (c.yielding.has(a.model) && c.usable.has(a.model) && a.state !== 'parked' && classOf(c.i, a.account) === cls) ms.add(a.model);
  }
  return [...ms].sort();
}

// ── P10 ──────────────────────────────────────────────────────────────────────────────────────────────────

/** fleetd's own lease holders: `fleetd`, `fleetd/<job>`, `fleetd/shared:<model>`. */
const ownHolder = (h: string): boolean => h === 'fleetd' || h.startsWith('fleetd/');

function yieldingModels(i: SchedInput): Set<string> {
  const out = new Set<string>();
  for (const m of Object.keys(i.wanted).sort()) {
    const since = Object.hasOwn(i.leaseHeldSince, m) ? i.leaseHeldSince[m] : null;
    if (since === null || since === undefined) continue; // the lease is gone: release as usual
    if (i.now - since < i.policy.yield_min_hold_ms) continue;
    if ((i.wanted[m] ?? []).some((w) => !ownHolder(w.holder))) out.add(m); // w.model is ignored
  }
  return out;
}

// ── Views and P5 ─────────────────────────────────────────────────────────────────────────────────────────

/** The attempts after `holds` (held since now) and `released` (running), plus `launched` tasks as running. */
function slots(c: Ctx, holds: Set<number>, released: Set<number>, launched: Item[]): Slot[] {
  const out: Slot[] = c.atts.map((a) => {
    const state: State = holds.has(a.attempt) ? 'held' : released.has(a.attempt) ? 'running' : a.state;
    const since = holds.has(a.attempt) ? c.now : a.since;
    return { model: a.model, cls: classOf(c.i, a.account), state, since, att: a };
  });
  for (const x of launched) out.push({ model: x.model, cls: x.cls, state: 'running', since: c.now });
  return out;
}

function count(view: Slot[], model: string, cls?: WaitClass) {
  let par = 0, held = 0, parked = 0;
  for (const s of view) {
    if (s.model !== model || (cls !== undefined && s.cls !== cls)) continue;
    if (inFlight(s.state)) par++;
    else if (s.state === 'held') held++;
    else parked++;
  }
  return { par, held, parked, total: par + held + parked };
}

/** A class's waiting work on usable models (P7): its ready tasks and its held attempts. */
function waiting(c: Ctx, view: Slot[], cls: WaitClass, ready: ReadyItem[] = c.ready): Item[] {
  const out: Item[] = [];
  for (const r of ready) {
    if (!c.usable.has(r.model) || classOf(c.i, r.account) !== cls) continue;
    out.push({ kind: 'ready', id: r.task, root: r.root, model: r.model, account: r.account, cls, priority: r.priority, since: r.since, lastActive: r.since });
  }
  for (const s of view) {
    const a = s.att;
    if (!a || s.state !== 'held' || s.cls !== cls || !c.usable.has(a.model)) continue;
    out.push({ kind: 'held', id: a.attempt, root: a.root, model: a.model, account: a.account, cls, priority: a.priority, since: s.since, lastActive: a.lastActive });
  }
  return out;
}

/** P5: the class's waiting work that its own attempts on the model leave room for. */
function startable(c: Ctx, view: Slot[], cls: WaitClass, ready: ReadyItem[] = c.ready): Item[] {
  return waiting(c, view, cls, ready).filter((x) => {
    const mp = c.usable.get(x.model)!.maxParallel!;
    const k = count(view, x.model, cls);
    if (k.par >= mp) return false;
    return x.kind === 'held' || k.total < maxTotal(c, x.model);
  });
}

// ── P9 ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The accounts of a class with usable work (P1, P9): on a usable model, or in flight on a non-resident
 *  one (a swap in progress reports no limit until its instances exist). */
function usableWorkAccounts(c: Ctx, cls: WaitClass): AccountName[] {
  const names = new Set<AccountName>();
  for (const r of c.ready) if (c.usable.has(r.model) && classOf(c.i, r.account) === cls) names.add(r.account);
  for (const a of c.atts) {
    if (classOf(c.i, a.account) !== cls || a.state === 'parked') continue;
    if (c.usable.has(a.model) || (inFlight(a.state) && swapping(c, a.model))) names.add(a.account);
  }
  return [...names].sort(cmp);
}
const hasUsableWork = (c: Ctx, cls: WaitClass): boolean => usableWorkAccounts(c, cls).length > 0;

const oldest = (xs: Item[]): number => xs.reduce((m, x) => Math.min(m, x.since), Infinity);

function nextTurn(c: Ctx, contention: boolean, view: Slot[]): Turn {
  if (!contention) return null;
  const turnSince = c.i.turn ? c.i.turn.since : -Infinity;
  const wait = (cls: WaitClass): number => {
    const s = startable(c, view, cls);
    return s.length === 0 ? 0 : c.now - Math.max(oldest(s), turnSince);
  };
  const max = (cls: WaitClass): number => c.i.policy.wait_classes[cls].max_wait_ms;
  const t = c.i.turn;
  if (t === null || t.cls === 'urgent') {
    if (wait('patient') >= max('patient')) return { cls: 'patient', since: c.now };
    return t ?? { cls: 'urgent', since: c.now };
  }
  if (wait('urgent') >= max('urgent')) return { cls: 'urgent', since: c.now };
  return t;
}

// ── P8/P7 ────────────────────────────────────────────────────────────────────────────────────────────────

/** P7: most waiting work, highest priority in it, oldest since, lower loadMs, model id. */
function best(c: Ctx, work: Item[], models: string[]): string {
  const key = (m: string) => {
    const xs = work.filter((x) => x.model === m);
    return { n: xs.length, pri: Math.max(...xs.map((x) => x.priority)), since: oldest(xs), load: loadMs(c, m) };
  };
  return [...models].sort((a, b) => {
    const ka = key(a), kb = key(b);
    return kb.n - ka.n || kb.pri - ka.pri || ka.since - kb.since || ka.load - kb.load || cmp(a, b);
  })[0]!;
}

/** The models a class runs on in this plan: its current ones, or the one it switches to. */
function choose(c: Ctx, view: Slot[], cls: WaitClass, allowed: (m: string) => boolean): string[] {
  const ok = (m: string): boolean => c.usable.has(m) && !c.yielding.has(m) && allowed(m);
  const work = waiting(c, view, cls).filter((x) => ok(x.model));
  const startModels = new Set(startable(c, view, cls).filter((x) => ok(x.model)).map((x) => x.model));
  const candidates = [...startModels].sort();

  // Current: where its attempts are in flight. An unusable model counts while it is being swapped in: it
  // reports no limit until its instances exist, and releasing elsewhere would undo the swap (P1, P8, R2).
  let current = inFlightModels(view, cls).filter((m) => allowed(m) && !c.yielding.has(m) && counts(c, m));
  if (current.length === 0) current = candidates.filter((m) => resident(c, m));
  if (current.length === 0) return candidates.length ? [best(c, work, candidates)] : [];
  // All current models resident: every resident model it can start work on runs beside them (§5, P3).
  if (current.every((m) => resident(c, m))) {
    current = [...new Set([...current, ...candidates.filter((m) => resident(c, m))])].sort();
  }

  // Switch when another model's oldest waiting work has waited swap_quantum_ms since the latest lease grant
  // among the current models; with none granted, no quantum accrues.
  const lhs = c.i.leaseHeldSince;
  const granted = current.flatMap((m) => (Object.hasOwn(lhs, m) && lhs[m] != null ? [lhs[m]] : []));
  // R9: no quantum accrues while a current model is still being swapped in.
  const from = current.some((m) => swapping(c, m)) || granted.length === 0 ? c.now : Math.max(...granted);
  const due = candidates.filter((m) => !current.includes(m)
    && c.now - Math.max(oldest(work.filter((x) => x.model === m)), from) >= c.i.policy.swap_quantum_ms);
  return due.length ? [best(c, work, due)] : current;
}

// ── P5/P6 ────────────────────────────────────────────────────────────────────────────────────────────────

/** Walk one model's queue: classes in turn order, held before ready, admitting each item that fits. */
function admit(c: Ctx, view: Slot[], model: string, classes: WaitClass[]): Item[] {
  const v = c.usable.get(model);
  if (!v || c.yielding.has(model)) return []; // P1, P10: nothing starts there
  const mp = v.maxParallel!;
  const cap = maxTotal(c, model);
  const k = count(view, model);
  let par = k.par, total = k.total;
  const out: Item[] = [];
  for (const cls of classes) {
    const xs = waiting(c, view, cls).filter((x) => x.model === model);
    // P4: only attempts held on the input are released, never one this plan has just held.
    const held = xs.filter((x) => x.kind === 'held' && c.heldOnInput.has(x.id))
      .sort((a, b) => b.lastActive - a.lastActive || a.id - b.id);
    const ready = xs.filter((x) => x.kind === 'ready').sort((a, b) => b.priority - a.priority || a.since - b.since || a.id - b.id);
    for (const x of held) if (par < mp) { out.push(x); par++; }
    for (const x of ready) if (par < mp && total < cap) { out.push(x); par++; total++; }
  }
  return out;
}

// ── P12 ──────────────────────────────────────────────────────────────────────────────────────────────────

interface Holds {
  holds: Set<number>; turnHolds: Set<number>; compatible: (m: string) => boolean; yieldOnly: boolean;
  occupies: boolean; // R8: the turn class occupies some model after this plan
}

function messages(c: Ctx, turn: Turn, h: Holds, launched: Item[], released: Item[]): WaitMessage[] {
  const { holds, turnHolds, compatible, yieldOnly, occupies } = h;
  const out = new Map<string, WaitMessage>();
  const put = (m: WaitMessage): void => {
    const key = `${m.account}\u0000${m.root}`;
    if (!out.has(key)) out.set(key, m); // held, then starting, then yield
  };
  const relSet = new Set(released.map((x) => x.id));
  const after = slots(c, holds, relSet, launched);
  const launchedTasks = new Set(launched.map((x) => x.id));
  const readyAfter = c.ready.filter((r) => !launchedTasks.has(r.task));
  const byOldest = (a: Item, b: Item): number => a.since - b.since || cmp(a.model, b.model) || a.id - b.id;

  if (turn) {
    const holder = turnHolder(c, turn.cls);
    // 'held': the losing side's roots with startable work after this plan.
    const loser = other(turn.cls);
    // A yield keeps work off, not the turn: work on a yielding model counts only when the turn holds it
    // too (P9, P3) or its model is incompatible with the turn's.
    const s = startable(c, after, loser, readyAfter).filter((x) => !c.yielding.has(x.model)
      || (x.kind === 'held' && turnHolds.has(x.id)) || !compatible(x.model));
    // R10: a P9/P3-held attempt on a swapping model with no limit yet is the loser's startable work too.
    for (const a of c.atts) {
      if (!turnHolds.has(a.attempt) || classOf(c.i, a.account) !== loser) continue;
      if (c.usable.has(a.model) || !swapping(c, a.model)) continue;
      s.push({ kind: 'held', id: a.attempt, root: a.root, model: a.model, account: a.account, cls: loser, priority: a.priority, since: c.now, lastActive: a.lastActive });
    }
    s.sort(byOldest);
    if (s.length && occupies) { // R8: a turn class that occupies nothing holds nothing
      const base = Math.max(oldest(s), turn.since) + c.i.policy.wait_classes[loser].max_wait_ms + c.i.p95RequestMs;
      for (const x of s) {
        // R7: when the turn class's only work is yielding (R4), the GPU goes to the other client.
        if (yieldOnly) { put({ account: x.account, root: x.root, by: c.now, holder: 'other', kind: 'yield' }); continue; }
        const occupied = after.some((v) => v.model === x.model && v.cls === turn.cls && inFlight(v.state));
        put({ account: x.account, root: x.root, by: occupied ? null : base + loadMs(c, x.model), holder, kind: 'held' });
      }
    }
    // 'starting': urgent's turn and this plan holds patient work: every urgent root launched or released.
    const holdsPatient = c.atts.some((a) => turnHolds.has(a.attempt) && classOf(c.i, a.account) === 'patient');
    if (turn.cls === 'urgent' && holdsPatient) {
      for (const x of [...launched, ...released].filter((y) => y.cls === 'urgent').sort(byOldest)) {
        put({ account: x.account, root: x.root, by: c.now + c.i.p95RequestMs + loadMs(c, x.model), holder, kind: 'starting' });
      }
    }
  }

  // 'yield': roots with an attempt held, or work kept off, on a yielding model.
  const yielded: { account: AccountName; root: TaskId }[] = [];
  for (const v of after) if (v.att && v.state === 'held' && c.yielding.has(v.model) && c.usable.has(v.model)) yielded.push(v.att);
  for (const r of readyAfter) if (c.yielding.has(r.model) && c.usable.has(r.model)) yielded.push(r);
  for (const y of yielded) put({ account: y.account, root: y.root, by: c.now, holder: 'other', kind: 'yield' });

  return [...out.values()].sort((a, b) => cmp(a.account, b.account) || a.root - b.root);
}

/** The lowest-named account of the turn class with usable work. */
function turnHolder(c: Ctx, cls: WaitClass): AccountName | 'other' {
  return usableWorkAccounts(c, cls)[0] ?? 'other';
}
