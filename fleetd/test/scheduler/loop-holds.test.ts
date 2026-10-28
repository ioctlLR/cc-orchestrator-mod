// Sub-item 8b, holds and what follows them (the seam and rules T, I, L: loop-tick.test.ts's header). Rig:
// loop-rig.ts.
//
// Rules pinned here [sources]:
//   H1 decision.hold → handle.hold({ keepLease }) as the decision gives it (8a P4: always false); sent once per
//      attempt until it is released, though the planner lists it again while ESA still says 'running' (the handle
//      says 'held' only at ESA's `held` event: 1c B5). decision.release → handle.release(), once per hold. A hold
//      after a release is sent again (G391). [§2.7/§3 8b "holds and releases through the handles"; DESIGN §0 hold, X3]
//   H2 A handle whose attempts row is no longer running, or whose task is terminal, is never released and never
//      in `running`: a held one is stopped through 5a's stopAttempt ('file', since held: R6), which dedupes with
//      5a's stopTask stopping the same handle. [§5 "a task cancelled while held is stopped instead of released"]
//   H3 A yield is the planner's (P10): a pool 'wanted' ticks, the planner holds, the pool's 'released' ticks, the
//      planner releases; the loop passes leases.facts() through (I4). [§5 Leases, D-P2]
//   SW Each tick, for every endpoints.openSwaps('llama-router') row: setSwapAttempts(id, held, waiting), held = the
//      attempts with a 'hold' ledger span, waiting = those with a 'lease-wait' span, overlapping [started_at, now]
//      (LedgerRepo.overlapping), ids ascending and unique. At the monitor's 'swap' (a swap that ended), the same
//      over [started_at, ended_at]. A failed load (G73) ends with no event and leaves openSwaps: its last fill
//      stands. [§5 Swap log "the attempts held and waiting"; 0c's setter; 5b's ledger; G392]
//   O  Outage: with !canLaunch() the planner launches nothing (P11) and no local launch happens; on recovery (a
//      'change' with canLaunch() true) an outage-requeued task is claimed as a replacement: replacementFor's row
//      and handoff, replacement true, no second row, failed_attempts unchanged. [§5 Endpoint outage; 5a O1, O2]
//   W1 Each decision's wait message → store.issues.raise(waitIssue(m)): account m.account, root topRoot(m.root) (up
//      pipelines.parent_task to a pipeline with none), its issue_events row of kind 'wait'; raised only when (kind,
//      holder, rendered text) differ from the last one this loop raised for that (account, top root) (ruled, G58:
//      the text, not `by`, since a 'yield' or 'starting' by moves with now); a plan that gives the pipeline no
//      message ends the episode, so the same text raises again when contention returns. The text names the
//      holder by its account's first configured name when the holder is an account, and, for 'held' when by is
//      non-null ('starting' and 'yield' carry no time), the time as HH:MM local (new Date(by).toTimeString().slice(0, 5)); the rest of the wording is copy.
//      [§5 "<name> is using the GPU; your work resumes by HH:mm", "These wait messages are issues"; G58 "one wait
//      issue per top-level pipeline, updated"; G388]
//   W2 p95RequestMs(store, now): nearest-rank p95 of (ended_at − started_at) over the closed 'request' ledger rows
//      that ended within the 24 h before now; none → P95_DEFAULT_MS. [G58 "the p95 request duration from
//      observations"; G389]
// Left open: resolving a wait issue when the work resumes (G388); the wait text for 'other' and 'starting'.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { LedgerRepo } from '../../src/store/ledger.ts';
import { P95_DEFAULT_MS, p95RequestMs, topRoot, waitIssue } from '../../src/scheduler/wait-messages.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { WaitMessage } from '../../src/scheduler/plan.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { memoryStore, seedPipeline, SEED_BUDGET_MS, SEED_MAX_ATTEMPTS } from '../helpers/store.ts';
import { FakeClock } from '../helpers/clock.ts';
import {
  FLASH, IMPLEMENT, T0, canned, closeRigs, direct, launchReady, runningRow, setup, switchable, task, tick, type Rig,
} from './loop-rig.ts';

afterEach(closeRigs);

const last = <T>(xs: T[]): T => { const x = xs.at(-1); assert.ok(x !== undefined, 'non-empty'); return x; };
const hhmm = (at: number): string => new Date(at).toTimeString().slice(0, 5);

/** A launched local task: its attempts row id and handle. */
async function launched(r: Rig, type = 'implementer') {
  const t = direct(r, type);
  await tick(r);
  const a = runningRow(r, t);
  return { t, a: a.id, h: r.esa.handle(a.id) };
}

// =============================================================================================
describe('H: holds and releases', () => {
  it('H1 a hold is sent once until released; a planner listing a release twice sends one; keepLease as given', async () => {
    const p = switchable(launchReady);
    const r = setup({ plan: p.fn });
    await r.s.start();
    const { a, h } = await launched(r);
    h.autoHold = false;   // ESA reports held only later
    p.use(canned([
      { hold: [{ attempt: a, keepLease: false }] }, { hold: [{ attempt: a, keepLease: false }] },
    ]));
    await tick(r);
    await tick(r);
    assert.deepEqual(h.calls, ['hold:false'], 'the second hold is not sent while ESA still says running');
    h.st = 'held';
    p.use(canned([{ release: [a] }, { release: [a] }, { hold: [{ attempt: a, keepLease: true }] }]));
    await tick(r);
    h.st = 'held';   // the planner lists the release again (artificial: ESA clears held at release)
    await tick(r);
    assert.deepEqual(h.calls, ['hold:false', 'release'], 'one release per hold');
    h.st = 'running';
    await tick(r);
    assert.deepEqual(h.calls, ['hold:false', 'release', 'hold:true'], 'a hold after a release is sent; keepLease passed through');
  });

  it('H2 a task cancelled while held is stopped (file), never released, and leaves running', async () => {
    const r = setup();   // 8a's planner
    await r.s.start();
    const { t, a, h } = await launched(r);
    r.s.pause();
    await tick(r);
    assert.deepEqual(h.calls, ['hold:false'], 'P11: paused holds without the lease');
    await r.engine.handle({ kind: 'cancel', task: task(r, t).root });
    r.s.resume();
    await tick(r);
    assert.equal(h.count('release'), 0);
    assert.deepEqual(h.calls.filter((c) => c.startsWith('stop:')), ['stop:file']);
    assert.equal(r.store.attempts.get(a)?.handoff, h.stopHandoff, "5a's stopAttempt put the handoff on the row");
    assert.deepEqual(last(r.inputs).running, []);
    await tick(r);
    assert.equal(h.count('stop:'), 1, 'stopped once');
  });

  it('H3 a yield: the pool wants the lease, the planner holds; the lease released, it releases', async () => {
    const r = setup();
    await r.s.start();
    const { h } = await launched(r);
    r.leases.f = {
      wanted: { [IMPLEMENT]: [{ holder: 'pi/owner-session', model: IMPLEMENT }] },
      leaseHeldSince: { [IMPLEMENT]: r.clock.now() - r.cfg.policy.yield_min_hold_ms - 1_000 },
    };
    r.leases.emit('wanted', IMPLEMENT, r.leases.f.wanted[IMPLEMENT]!);
    await r.s.idle();
    assert.deepEqual(h.calls, ['hold:false']);
    r.leases.f = { wanted: { [IMPLEMENT]: [] }, leaseHeldSince: { [IMPLEMENT]: null } };
    r.leases.emit('released', IMPLEMENT);
    await r.s.idle();
    assert.deepEqual(h.calls, ['hold:false', 'release']);
  });
});

// =============================================================================================
describe('SW: the swap log', () => {
  /** n attempts rows on direct tasks (not launched by the loop). */
  function rows(r: Rig, n: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = direct(r, 'implementer');
      out.push(r.store.attempts.start({ task: t, endpoint: 'llama-router', model: IMPLEMENT, account: 'owner', agent_type_def: null, template_def: null }));
    }
    return out;
  }

  it('fills an open swap at every tick and once more at its end, from the hold and lease-wait spans', async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    const [a1, a2, a3, a4, a5] = rows(r, 5) as [number, number, number, number, number];
    const ledger = new LedgerRepo(r.store);
    const id = r.store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '0', model_left: IMPLEMENT, model_loaded: null, at: T0 - 30_000 });
    ledger.add({ attempt: a1, kind: 'hold', started_at: T0 - 60_000 });                       // open, spans the swap
    ledger.add({ attempt: a2, kind: 'lease-wait', started_at: T0 - 10_000, ended_at: T0 - 5_000 });
    ledger.add({ attempt: a3, kind: 'hold', started_at: T0 - 120_000, ended_at: T0 - 90_000 }); // before it
    ledger.add({ attempt: a1, kind: 'lease-wait', started_at: T0 - 20_000, ended_at: T0 - 15_000 });
    await tick(r);
    let row = r.store.endpoints.swap(id)!;
    assert.deepEqual([row.held, row.waiting], [[a1], [a1, a2]]);

    // Timer ticks run on the way; each advance is let settle before the store changes (no tick in flight).
    await r.clock.advanceAsync(10_000);
    await r.s.idle();
    r.store.endpoints.swapEnd(id, T0 + 10_000, { model_left: IMPLEMENT, model_loaded: FLASH });
    ledger.add({ attempt: a4, kind: 'lease-wait', started_at: T0 + 5_000, ended_at: T0 + 8_000 });
    await r.clock.advanceAsync(10_000);
    await r.s.idle();
    ledger.add({ attempt: a5, kind: 'hold', started_at: T0 + 15_000 });   // after the end
    r.monitor.emit('swap', r.store.endpoints.swap(id)!);
    await r.s.idle();
    row = r.store.endpoints.swap(id)!;
    assert.deepEqual([row.held, row.waiting], [[a1], [a1, a2, a4]], 'over [started_at, ended_at]');
  });

  it("a failed load leaves openSwaps with no event: its last fill stands (G73)", async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    const [a1, a2] = rows(r, 2) as [number, number];
    const ledger = new LedgerRepo(r.store);
    const id = r.store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '0', model_left: IMPLEMENT, model_loaded: null, at: T0 });
    ledger.add({ attempt: a1, kind: 'hold', started_at: T0 });
    await r.clock.advanceAsync(5_000);
    await tick(r);
    r.store.endpoints.swapEnd(id, T0 + 6_000);   // model_loaded stays null
    ledger.add({ attempt: a2, kind: 'hold', started_at: T0 + 5_500 });
    await r.clock.advanceAsync(5_000);
    await tick(r);
    const row = r.store.endpoints.swap(id)!;
    assert.deepEqual([row.held, row.waiting], [[a1], []]);
  });
});

// =============================================================================================
describe('O: endpoint outage', () => {
  it('down: nothing launches; the next change with the router up launches', async () => {
    const r = setup();
    await r.s.start();
    r.monitor.down();
    const t = direct(r, 'implementer');
    await tick(r);
    assert.equal(r.esa.specs.length, 0);
    assert.equal(task(r, t).state, 'ready');
    assert.ok(last(r.inputs).down.has('llama-router'));
    r.monitor.up();
    r.monitor.emit('change', r.monitor.view());
    await r.s.idle();
    assert.deepEqual(r.esa.specs.map((s) => s.task.id), [t]);
  });

  it('recovery replaces an attempt that ended router from its handoff: no attempt used, no second row', async () => {
    const r = setup();
    await r.s.start();
    const { t, a, h } = await launched(r);
    // What 1c/5a do at a router ending: the handoff on the row, the outage event, the job gone (O1).
    r.store.attempts.setHandoff(a, 'note left at the router ending');
    await r.engine.handle({ kind: 'outage', task: t });
    h.st = 'ended';
    r.monitor.down();
    await tick(r);
    assert.equal(r.esa.specs.length, 1, 'no launch while down');
    r.monitor.up();
    r.monitor.emit('change', r.monitor.view());
    await r.s.idle();
    assert.equal(r.esa.specs.length, 2);
    const i = last(r.specInputs);
    assert.deepEqual([i.replacement, i.attemptId, i.attemptN, i.handoff], [true, a, 1, 'note left at the router ending']);
    assert.equal(last(r.esa.specs).handoff, 'note left at the router ending');
    assert.equal(r.store.attempts.byTask(t).length, 1);
    assert.equal(task(r, t).failed_attempts, 0);
    assert.equal(task(r, t).state, 'running');
  });
});

// =============================================================================================
describe('W: wait messages', () => {
  it('W1 a wait message raises a wait issue on the top-level pipeline, again only when it changes', async () => {
    const p = switchable(canned([]));
    const r = setup({ plan: p.fn });
    await r.s.start();
    const root = task(r, direct(r, 'implementer')).root;
    const m: WaitMessage = { account: 'owner', root, by: T0 + 600_000, holder: 'second', kind: 'held' };
    p.use(canned([{ waitMessages: [m] }, { waitMessages: [m] }, { waitMessages: [{ ...m, by: T0 + 900_000 }] }]));
    const events = () => {
      const issue = r.store.issues.open('owner').find((i) => i.root === root);
      assert.ok(issue, 'a wait issue on the pipeline');
      return r.store.issues.events(issue.id).filter((e) => e.kind === 'wait');
    };
    await tick(r);
    assert.equal(events().length, 1);
    assert.ok(events()[0]!.text.includes('Sam'), events()[0]!.text);
    assert.ok(events()[0]!.text.includes(hhmm(T0 + 600_000)), events()[0]!.text);
    await tick(r);
    assert.equal(events().length, 1, 'the same message raises nothing');
    await tick(r);
    assert.equal(events().length, 2);
    assert.ok(events()[1]!.text.includes(hhmm(T0 + 900_000)));
  });

  it('W1 a plan with no message for the pipeline ends the episode: the same text raises again later', async () => {
    const p = switchable(canned([]));
    const r = setup({ plan: p.fn });
    await r.s.start();
    const root = task(r, direct(r, 'implementer')).root;
    const m: WaitMessage = { account: 'owner', root, by: null, holder: 'second', kind: 'held' };
    p.use(canned([{ waitMessages: [m] }, { waitMessages: [] }, { waitMessages: [] }, { waitMessages: [m] }]));
    for (let i = 0; i < 4; i++) await tick(r);
    const issue = r.store.issues.open('owner').find((i) => i.root === root);
    assert.ok(issue);
    assert.equal(r.store.issues.events(issue.id).filter((e) => e.kind === 'wait').length, 2);
  });

  it("W1 a wait issue keeps the pipeline issue's title (G415: the creating raise titles it)", async () => {
    const p = switchable(canned([]));
    const r = setup({ plan: p.fn });
    await r.s.start();
    const root = task(r, direct(r, 'implementer')).root;
    const id = r.store.issues.raise({ account: 'owner', kind: 'escalation', root, title: 'Escalation: implementer', text: 'x' });
    p.use(canned([{ waitMessages: [{ account: 'owner', root, by: null, holder: 'second', kind: 'held' }] }]));
    await tick(r);
    assert.equal(r.store.issues.get(id)?.title, 'Escalation: implementer');
    assert.deepEqual(r.store.issues.events(id).map((e) => e.kind), ['escalation', 'wait']);
  });

  it("W1 waitIssue and topRoot: a card's message goes on its spec's pipeline, for the recipient", () => {
    const store = memoryStore(new FakeClock(T0));
    const cfg = loadConfig(BASIC_CONFIG, loadDeps());
    try {
      const spec = seedPipeline(store, { account: 'second', template: 'spec-like' });
      const spawn = store.tasks.insert({
        template: 'spec-like', node: 'spawn', fn: 'spawn', root: spec, state: 'done',
        max_attempts: SEED_MAX_ATTEMPTS, budget_active_ms: SEED_BUDGET_MS, created_by: 'test',
      });
      const card = seedPipeline(store, { account: 'second', template: 'software-like', parent_task: spawn });
      assert.equal(topRoot(store, card), spec);
      assert.equal(topRoot(store, spec), spec);
      const i = waitIssue({ account: 'second', root: card, by: T0 + 60_000, holder: 'owner', kind: 'held' }, { store, config: cfg });
      assert.deepEqual([i.account, i.kind, i.root], ['second', 'wait', spec]);
      assert.ok(i.text.includes('Andrew'), i.text);
      assert.ok(i.text.includes(hhmm(T0 + 60_000)), i.text);
    } finally {
      store.close();
    }
  });

  it('W2 p95 of the last day\'s closed request spans, nearest rank; the default with none', () => {
    const store = memoryStore(new FakeClock(T0));
    try {
      const root = seedPipeline(store);
      const t = store.tasks.insert({ template: 'software', node: 'n', root, max_attempts: 2, budget_active_ms: null, created_by: 'test' });
      const a = store.attempts.start({ task: t, endpoint: 'llama-router', model: IMPLEMENT, account: 'owner', agent_type_def: null, template_def: null });
      const ledger = new LedgerRepo(store);
      const now = T0 + 2 * 86_400_000;
      assert.equal(p95RequestMs(store, now), P95_DEFAULT_MS);
      assert.ok(P95_DEFAULT_MS > 0);
      for (let s = 1; s <= 20; s++) ledger.add({ attempt: a, kind: 'request', started_at: now - 3_600_000, ended_at: now - 3_600_000 + s * 1_000 });
      ledger.add({ attempt: a, kind: 'request', started_at: T0, ended_at: T0 + 1_000_000 });   // ended 2 days before
      ledger.add({ attempt: a, kind: 'request', started_at: now - 500_000 });                    // open
      ledger.add({ attempt: a, kind: 'tool', started_at: now - 900_000, ended_at: now });       // not a request
      assert.equal(p95RequestMs(store, now), 19_000);
    } finally {
      store.close();
    }
  });
});
