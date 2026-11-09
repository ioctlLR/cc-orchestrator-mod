// Sub-item 8b: the scheduler loop (STEP-2-PLAN §3 8b; DESIGN §0 attempt, hold, lease; §3 "The attempt record
// carries the resolved endpoint"; §4 States; §5 Ordering, Wait classes, Per-model limits, Leases, Paused, Endpoint
// outage, Swap log; §9 /fleet pause|resume|stop; §11a local worker; G54, G58, G59; BUILD-STATUS 8a row, G73, G78,
// G94, G96, R20, G180–G184, G200–G204, G290–G295, G210–G218, G260–G267, G320–G329, the 6d note on script acts).
// Split by rule: this file (T ticks, I the planner's input, L launches), loop-holds.test.ts (H holds and releases,
// SW the swap log, O outage, W wait messages), loop-control.test.ts (P pause/resume/stop, A Anthropic-typed tasks,
// X script acts, S startup); the socket calls are test/socket/scheduler-calls.test.ts. Shared rig: loop-rig.ts.
// Real Store, TemplateEngine (basic config, FakePorts) and 8a's plan() unless a test cans one; fake backends,
// monitor and lease pool; FakeClock.
//
// Seams (the implementer's):
//   src/scheduler/loop.ts
//     export const SCHEDULER_TICK_MS: number;                         // the timer's floor tick (5 s suggested)
//     export const ANTHROPIC_NOT_BUILT = 'Anthropic agents are not built yet';   // G54's reason
//     export type ScriptAct = (task: TaskRow) => Promise<EngineEvent | null>;    // one `script:<name>` act
//     export interface LaunchSpecInput { task: TaskRow; type: AgentType; account: AccountName; attemptId: number;
//       attemptN: number; replacement: boolean; handoff?: string }
//     /** RouterMonitor and LeasePool satisfy it (Pick<…, 'on'> does not take a fake: their `on` returns `this`). */
//     export interface Listener { on(event: string, f: (...args: any[]) => void): unknown;
//       off(event: string, f: (...args: any[]) => void): unknown }
//     export interface SchedulerDeps {
//       store: Store;
//       engine: Pick<TemplateEngine, 'promote' | 'prepareClaim' | 'claim' | 'handle'>;
//       monitor: Pick<RouterMonitor, 'refresh' | 'view' | 'canLaunch'> & Listener;   // 'change', 'swap'
//       leases: Pick<LeasePool, 'facts' | 'waiting'> & Listener;   // 'wanted', 'waiting', 'granted', 'released', 'lost'
//       esa: AgentBackend;
//       scripted?: AgentBackend;                     // 9b's ScriptedBackend, given only under --dev (G54)
//       scripts: Record<string, ScriptAct>;          // 9b: test (6c TestRun), integrate (6c), land, merge (6d)
//       launchSpec: (i: LaunchSpecInput) => Promise<LaunchSpec>;   // 9b: 2b's worktree, 7a's exchange dir, first turn
//       config: () => FleetConfig; paths: Paths; clock: Clock; dev: boolean;
//       plan?: (i: SchedInput) => Decision;          // default 8a's plan()
//     }
//     export type SchedulerState = 'running' | 'paused' | 'stopped';
//     export class Scheduler {
//       constructor(d: SchedulerDeps);
//       start(): Promise<void>;   // rule S; resolves once the first tick has settled
//       close(): Promise<void>;   // timer and listeners off; no tick after it; jobs untouched (9b's shutdown)
//       kick(): void;             // a tick soon (rule T1)
//       idle(): Promise<void>;    // rule T1
//       pause(): void; resume(): void; stop(): number; state(): SchedulerState;   // rule P
//     }
//   src/scheduler/wait-messages.ts
//     export const P95_DEFAULT_MS: number;                            // > 0
//     export function p95RequestMs(store: Store, now: number): number;   // rule W2
//     export function topRoot(store: Store, root: TaskId): TaskId;       // rule W1
//     export function waitIssue(m: WaitMessage, d: { store: Store; config: FleetConfig }): RaiseIssue & { root: TaskId };
//   src/socket/handlers/{pause,resume,stop}.ts: test/socket/scheduler-calls.test.ts's header.
// 9b wires: kick() from the engine's onAttemptEnded and after every socket call that reaches the engine; the
// Scheduler registered in Lifecycle after main's `outbox` component (so resumeEffects() has run) and closed first
// at shutdown; the scripts map; launchSpec (and in it the card bootstrap before a card root's first attempt: 6b's
// Bootstrapper.run fails the root itself; bootstrap is no template node, so it is not a script act here, G380).
//
// Rules pinned here [sources]:
//   T1 kick() runs a tick without waiting on the clock. Ticks never overlap; any number of kicks or events during a
//      tick cause exactly one more tick after it. Triggers: kick(); the monitor's 'change' and 'swap'; each pool
//      event ('wanted', 'waiting', 'granted', 'released', 'lost'); the clock interval SCHEDULER_TICK_MS (armed by
//      start(), cleared by close()). No tick before start() or after close(). idle() resolves once no tick runs or
//      is due and everything a tick started has settled (launches, holds, releases, stops and their requeues,
//      script acts). [§2.7/§3 8b "a tick on any event (ready, attempt end, monitor change, lease event, timer)"]
//   T2 A 'change' the monitor emits while the tick's own refresh() is pending triggers no tick: RouterMonitor emits
//      'change' at the end of every poll, refresh() included, so without this a tick would feed itself. (G382)
//   T3 One tick, in order: engine.promote(); engine.prepareClaim(t) for every ready task whose notes carry a steering
//      choice (an array under `steer_choice`), before the plan, since the choice can change the type and so the
//      model the plan would group it under (the plan says "per launch"; G390); monitor.refresh()
//      when ready local work or a held attempt exists (a launch decision: DESIGN §5 "/router ... polled ... before
//      every launch decision"), else monitor.view(); plan(); then the decision (holds, releases, launches), the wait
//      messages, the swap log, the Anthropic-typed launches and the script acts.
//   I1 ready = tasks.ready() performed by an agent type with a `profile` (an ESA type): { task, root, model: the
//      profile's model (esa-profiles.json), account: the root's pipeline row's, priority: the task's, since: `at` of
//      its latest task_events row into 'ready' }. Anthropic-typed, judge-performed and script-performed tasks never.
//   I2 running = the handles this loop launched whose state() is not 'ended' and whose attempts row is running:
//      { attempt: the row id, task, root, model: the row's, account: the row's, priority: the task's, state, since,
//      lastActive }. state: the handle's, but 'waiting' when the handle says 'running' and leases.waiting(model) is
//      non-null. since: for 'held', when this loop first saw it held; else its launch or its latest release.
//      lastActive: started_at of the attempt's latest 'request' ledger row, else the row's started_at. (G391)
//   I3 models = the view's; a model whose maxParallel is null while it is 'loading' or not resident carries the last
//      non-null maxParallel this loop saw for it [8a helpers.ts "Note for 8b: carry a model's last known
//      maxParallel through a load"]; a resident, ready model with null stays null (P1: a config error).
//   I4 wanted, leaseHeldSince: leases.facts(). paused: state() !== 'running'. down: {'llama-router'} when
//      !monitor.canLaunch(), else empty. policy: config().policy. accounts: each account's wait_class. turn: the
//      previous decision's (null at first). maxTotal: endpoints.json llama-router models' max_total. loadMs:
//      model_stats.load_ms_ewma of every model that has one. p95RequestMs: p95RequestMs(store, now) (W2).
//   L1 A launch of task t from decision.launch: claim(t) → { attempt n, replacement }. Not a replacement:
//      attempts.start({ task, endpoint 'llama-router', model, account, agent_type_def: the type as config holds it,
//      template_def: the pipeline row's template_def }); a replacement: 5a's replacementFor (row id, n, handoff), no
//      row added. Then engine.handle({ kind: 'started', task, attempt: n }) BEFORE backend.launch: ESA emits before
//      delegate returns (G180) and the engine takes a worker's events only on a running task (G381). Then
//      launchSpec({ task: the row re-read, type, account, attemptId, attemptN: n, replacement, handoff? }) and
//      esa.launch(that spec, unchanged). [§3 "The attempt record carries the resolved endpoint"; 5a O2]
//   L2 A launch that rejects: EsaLaunchError class 'router' or 'auth' → engine outage (no attempt used, the row stays
//      running, replaced when it next launches); any other rejection, launchSpec's included → attempt-failed
//      'harness' (an attempt used, retried under max_attempts). A failed launch kicks no tick by itself. (G381)
//   L3 A decision naming a task that is no longer ready launches nothing and writes nothing (claim refuses). A
//      launch whose attempts row ended while it was pending (a cancel) has its new handle stopped at once through
//      5a's stopAttempt; it never enters `running`.
// Left open: a 6b resync's keepLease hold, which 8a's P4 says 8b passes as 'running' (the handle cannot say why it
// is held; 6b holds through the handle itself); the 'waiting' handle state ESA itself never reports (B5) beyond I2's rule;
// refreshing wants from /status leases when ESA's renewOnce never clears a want (R20); normalising the mixed
// in-flight work 8a's note leaves to 8b (only a 6b resync makes it); whether a tick should refresh at most every
// N seconds rather than at every launch decision.
//
// Until src/scheduler/loop.ts and src/scheduler/wait-messages.ts exist these files fail to import.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { EsaLaunchError } from '../../src/esa/backend.ts';
import { BootstrapPending, needsBootstrap } from '../../src/runners/bootstrap/index.ts';
import { BOOTSTRAP_TOOL } from '../../src/runners/bootstrap/policy.ts';
import { LedgerRepo } from '../../src/store/ledger.ts';
import { SCHEDULER_TICK_MS } from '../../src/scheduler/loop.ts';
import { P95_DEFAULT_MS } from '../../src/scheduler/wait-messages.ts';
import {
  FIX, FLASH, IMPLEMENT, T0, canned, closeRigs, direct, launchReady, model, pipelineOf, runningRow, setup, switchable,
  task, tick, typeOf, ACT_ONLY, type Rig,
} from './loop-rig.ts';

afterEach(closeRigs);

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
const last = <T>(xs: T[]): T => { const x = xs.at(-1); assert.ok(x !== undefined, 'non-empty'); return x; };
const readyOf = (r: Rig, t: number) => last(r.inputs).ready.find((x) => x.task === t);

// =============================================================================================
describe('T: ticks', () => {
  it('T1 no tick before start(); start() runs the first; a kick runs one; kicks during a tick coalesce into one more', async () => {
    const r = setup({ plan: launchReady });
    r.s.kick();
    await flush();
    assert.equal(r.inputs.length, 0, 'nothing before start()');
    await r.s.start();
    assert.equal(r.inputs.length, 1, 'start() resolves after its first tick');
    await tick(r);
    assert.equal(r.inputs.length, 2);

    direct(r, 'implementer');
    let open!: () => void;
    r.esa.gate = new Promise((res) => { open = res; });
    r.s.kick();
    for (let i = 0; i < 5 && r.esa.specs.length === 0; i++) await flush();
    assert.equal(r.esa.specs.length, 1, 'the tick is inside its launch');
    r.s.kick(); r.s.kick(); r.s.kick();
    r.monitor.emit('change', r.monitor.view());
    await flush();
    assert.equal(r.inputs.length, 3, 'no tick overlaps the one in flight');
    open();
    await r.s.idle();
    assert.equal(r.inputs.length, 4, 'exactly one more tick after it');
  });

  it("T1 triggers: the monitor's change and swap, each pool event, and the timer; close() ends them all", async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    let n = r.inputs.length;
    const expectTick = async (what: string, fire: () => void | Promise<void>) => {
      await fire();
      await r.s.idle();
      assert.equal(r.inputs.length, n + 1, what);
      n = r.inputs.length;
    };
    await expectTick('change', () => { r.monitor.emit('change', r.monitor.view()); });
    const id = r.store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '0', model_left: null, model_loaded: null, at: T0 });
    r.store.endpoints.swapEnd(id, T0, { model_left: null, model_loaded: IMPLEMENT });
    await expectTick('swap', () => { r.monitor.emit('swap', r.store.endpoints.swap(id)!); });
    await expectTick('wanted', () => { r.leases.emit('wanted', IMPLEMENT, []); });
    await expectTick('waiting', () => { r.leases.emit('waiting', IMPLEMENT, { type: 'waiting', model: IMPLEMENT, position: 1 }); });
    await expectTick('granted', () => { r.leases.emit('granted', IMPLEMENT); });
    await expectTick('released', () => { r.leases.emit('released', IMPLEMENT); });
    await expectTick('lost', () => { r.leases.emit('lost', IMPLEMENT); });
    await expectTick('timer', () => r.clock.advanceAsync(SCHEDULER_TICK_MS));

    await r.s.close();
    r.s.kick();
    r.monitor.emit('change', r.monitor.view());
    r.leases.emit('granted', IMPLEMENT);
    await r.clock.advanceAsync(SCHEDULER_TICK_MS * 3);
    await r.s.idle();
    assert.equal(r.inputs.length, n, 'nothing after close()');
    assert.equal(r.clock.pending, 0, 'no timer left');
    for (const e of ['change', 'swap'] as const) assert.equal(r.monitor.listenerCount(e), 0, `monitor ${e}`);
    for (const e of ['wanted', 'waiting', 'granted', 'released', 'lost'] as const) assert.equal(r.leases.listenerCount(e), 0, `pool ${e}`);
  });

  it("T2 the change a tick's own refresh() emits triggers no tick", { timeout: 5_000 }, async () => {
    const r = setup({ plan: canned([]) });   // launches nothing, so the ready task keeps asking for a refresh
    await r.s.start();
    direct(r, 'implementer');
    const n = r.inputs.length;
    const refreshes = r.monitor.refreshes;
    await tick(r);
    await r.s.idle();
    assert.equal(r.monitor.refreshes, refreshes + 1, 'one refresh');
    assert.equal(r.inputs.length, n + 1, 'one tick, not one per refresh');
    await tick(r);
    assert.equal(r.inputs.length, n + 2);
  });

  it('T3 promote, then the steering choices, then refresh, then plan; the choice is made before the plan groups the task', async () => {
    const r = setup({ plan: canned([]) });
    r.monitor.models(model(IMPLEMENT), model(FIX));
    await r.s.start();
    const t = direct(r, 'implementer');
    r.engine.promote();
    r.store.tasks.update(t, { notes: { steer_choice: ['fixer', 'implementer'] } });   // as the engine leaves one (G25)
    r.order.length = 0;
    await tick(r);
    assert.deepEqual(r.order.filter((x) => x !== 'launchSpec'), ['chooseType', 'refresh', 'plan']);
    assert.equal(task(r, t).agent_type, 'fixer', 'FakePorts.chooseType takes the first candidate');
    assert.equal(readyOf(r, t)?.model, FIX, "grouped under the chosen type's model");

    const u = direct(r, 'implementer');   // queued: the tick's own promote makes it ready
    await tick(r);
    assert.equal(readyOf(r, u)?.model, IMPLEMENT);
  });

  it('T3 no refresh without a launch decision: no local ready work and nothing held', async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    direct(r, 'fact-gatherer');   // Anthropic-typed: no GPU decision
    const before = r.monitor.refreshes;
    await tick(r);
    assert.equal(r.monitor.refreshes, before);
    direct(r, 'implementer');
    await tick(r);
    assert.equal(r.monitor.refreshes, before + 1);
  });

  it('T3 a held attempt with no local ready work is a launch decision too: refresh', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    await tick(r);
    const h = r.esa.handle(runningRow(r, t).id);
    let before = r.monitor.refreshes;
    await tick(r);
    assert.equal(r.monitor.refreshes, before, 'running only: no refresh');
    h.st = 'held';
    before = r.monitor.refreshes;
    await tick(r);
    assert.equal(r.monitor.refreshes, before + 1);
  });
});

// =============================================================================================
describe("I: the planner's input", () => {
  it('I1 ready: local agent tasks only, with root, model, account, priority and since', async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    const own = direct(r, 'implementer', { priority: 3 });
    const sam = direct(r, 'fixer', { account: 'second' });
    const fg = direct(r, 'fact-gatherer');
    const act = pipelineOf(r, ACT_ONLY.name);
    r.clock.advance(5_000);
    r.engine.promote();   // ready at T0 + 5 s
    r.clock.advance(5_000);
    r.store.tasks.update(own, { state_reason: 'touched' });   // updated_at moves on; the ready event does not
    r.clock.advance(10_000);
    await tick(r);
    const i = last(r.inputs);
    assert.equal(i.now, T0 + 20_000);
    assert.deepEqual(i.ready.map((x) => x.task).sort((a, b) => a - b), [own, sam].sort((a, b) => a - b), `not ${fg} or ${act}`);
    assert.deepEqual(readyOf(r, own), {
      task: own, root: task(r, own).root, model: IMPLEMENT, account: 'owner', priority: task(r, own).priority, since: T0 + 5_000,
    });
    assert.deepEqual(readyOf(r, sam), {
      task: sam, root: task(r, sam).root, model: FIX, account: 'second', priority: task(r, sam).priority, since: T0 + 5_000,
    });
  });

  it('I2 running: launched handles with live rows; state, since and lastActive', async () => {
    const p = switchable(launchReady);
    const r = setup({ plan: p.fn });
    await r.s.start();
    const t = direct(r, 'implementer');
    await tick(r);
    const a = runningRow(r, t);
    const h = r.esa.handle(a.id);
    r.clock.advance(10_000);
    await tick(r);
    const base = { attempt: a.id, task: t, root: task(r, t).root, model: IMPLEMENT, account: 'owner', priority: task(r, t).priority };
    assert.deepEqual(last(r.inputs).running, [{ ...base, state: 'running', since: T0, lastActive: a.started_at }]);

    const ledger = new LedgerRepo(r.store);
    ledger.add({ attempt: a.id, kind: 'request', started_at: T0 + 3_000, ended_at: T0 + 4_000 });
    ledger.add({ attempt: a.id, kind: 'request', started_at: T0 + 6_000, ended_at: T0 + 9_000 });
    r.leases.waits[IMPLEMENT] = { position: 1 };
    await tick(r);
    assert.deepEqual(last(r.inputs).running, [{ ...base, state: 'waiting', since: T0, lastActive: T0 + 6_000 }]);

    r.leases.waits[IMPLEMENT] = null;
    h.st = 'held';   // as ESA's `held` event leaves it (B5)
    await tick(r);   // first seen held now, at T0 + 10 s
    await r.clock.advanceAsync(20_000);   // timer ticks on the way
    await tick(r);
    assert.deepEqual(last(r.inputs).running, [{ ...base, state: 'held', since: T0 + 10_000, lastActive: T0 + 6_000 }],
      'since: when the loop first saw it held');

    p.use(canned([{ release: [a.id] }]));
    await tick(r);   // released at T0 + 30 s
    assert.equal(h.count('release'), 1);
    await r.clock.advanceAsync(10_000);
    await tick(r);
    assert.deepEqual(last(r.inputs).running, [{ ...base, state: 'running', since: T0 + 30_000, lastActive: T0 + 6_000 }],
      'since: its latest release');

    h.st = 'ended';
    await tick(r);
    assert.deepEqual(last(r.inputs).running, [], 'an ended handle is not running');
  });

  it('I2 a live handle whose attempts row the engine ended is not running', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    await tick(r);
    r.store.attempts.end(runningRow(r, t).id, { state: 'failed', failure: 'loop' });
    await tick(r);
    assert.deepEqual(last(r.inputs).running, []);
  });

  it('I3 a model keeps its last known maxParallel through a load, not when it is ready with none', async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    direct(r, 'implementer');
    const mp = (id: string) => last(r.inputs).models.find((m) => m.id === id)?.maxParallel;
    r.monitor.models(model(IMPLEMENT, { maxParallel: 2 }), model(FLASH, { state: 'loading', maxParallel: null }));
    await tick(r);
    assert.equal(mp(IMPLEMENT), 2);
    assert.equal(mp(FLASH), null, 'never seen with a limit');
    r.monitor.models(model(IMPLEMENT, { state: 'loading', maxParallel: null }));
    await tick(r);
    assert.equal(mp(IMPLEMENT), 2, 'loading');
    r.monitor.models(model(IMPLEMENT, { resident: false, maxParallel: null }));
    await tick(r);
    assert.equal(mp(IMPLEMENT), 2, 'not resident yet');
    r.monitor.models(model(IMPLEMENT, { maxParallel: null }));
    await tick(r);
    assert.equal(mp(IMPLEMENT), null, 'resident and ready with no limit: the config error stands (P1)');
  });

  it('I4 leases, health, policy, wait classes, max_total, load times, p95, and the turn fed back', async () => {
    const turn = { cls: 'urgent' as const, since: T0 - 1_000 };
    const r = setup({ plan: canned([{ turn }]) });
    r.store.endpoints.setModelStats(IMPLEMENT, { load_ms_ewma: 7_000 });
    r.leases.f = { wanted: { [IMPLEMENT]: [{ holder: 'pi/owner', model: IMPLEMENT }] }, leaseHeldSince: { [IMPLEMENT]: T0 - 5_000 } };
    await r.s.start();
    const first = last(r.inputs);
    assert.equal(first.turn, null, 'null at first');
    assert.deepEqual(first.wanted, r.leases.f.wanted);
    assert.deepEqual(first.leaseHeldSince, r.leases.f.leaseHeldSince);
    assert.equal(first.paused, false);
    assert.equal(first.down.size, 0);
    assert.deepEqual(first.policy, r.cfg.policy);
    assert.deepEqual(first.accounts, { owner: 'patient', second: 'urgent' });
    assert.deepEqual(first.maxTotal, { [FLASH]: 4, [IMPLEMENT]: 6, [FIX]: 4 });
    assert.deepEqual(first.loadMs, { [IMPLEMENT]: 7_000 });
    assert.equal(first.p95RequestMs, P95_DEFAULT_MS, 'no request spans yet');

    r.monitor.down();
    await tick(r);
    assert.deepEqual(last(r.inputs).turn, turn, "the previous decision's turn");
    assert.deepEqual([...last(r.inputs).down], ['llama-router']);
  });
});

// =============================================================================================
describe('L: launches', () => {
  it('L1 claim, the attempts row, started before the launch, the spec builder, then the backend with its spec', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    const root = task(r, t).root;
    await tick(r);
    const rows = r.store.attempts.byTask(t);
    assert.equal(rows.length, 1);
    const a = rows[0]!;
    assert.deepEqual([a.state, a.n, a.endpoint, a.model, a.account], ['running', 1, 'llama-router', IMPLEMENT, 'owner']);
    assert.deepEqual(a.agent_type_def, JSON.parse(JSON.stringify(typeOf(r, 'implementer'))));
    assert.deepEqual(a.template_def, r.store.pipelines.get(root)?.template_def);
    assert.deepEqual(r.esa.stateAtLaunch, ['running'], "the 'started' event came first (G381)");
    assert.equal(task(r, t).state, 'running');

    assert.equal(r.specInputs.length, 1);
    const i = r.specInputs[0]!;
    assert.equal(i.task.id, t);
    assert.equal(i.task.state, 'running', 'the row re-read after started');
    assert.deepEqual(i.type, typeOf(r, 'implementer'));
    assert.deepEqual([i.account, i.attemptId, i.attemptN, i.replacement, i.handoff], ['owner', a.id, 1, false, undefined]);
    const spec = r.esa.specs[0]!;
    assert.equal(spec.firstTurn, `first turn of task ${t}`, "the builder's spec, unchanged");
    assert.equal(spec.worktree, `/wt/${root}`);
    assert.equal(spec.attemptId, a.id);
    assert.equal(r.scripted, undefined);
  });

  for (const cls of ['router', 'auth'] as const) {
    it(`L2 a launch rejected with class ${cls} is an outage: no attempt used, then a replacement`, async () => {
      const r = setup({ plan: launchReady });
      await r.s.start();
      const t = direct(r, 'implementer');
      r.esa.fail = new EsaLaunchError('the router went away', { cause: new Error('x'), class: cls });
      await tick(r);
      const n = r.inputs.length;
      await r.s.idle();
      assert.equal(r.inputs.length, n, 'the failure kicked no tick');
      assert.ok(['queued', 'ready'].includes(task(r, t).state), task(r, t).state);
      const a = runningRow(r, t);
      assert.equal(task(r, t).failed_attempts, 0);
      r.esa.fail = undefined;
      await tick(r);
      assert.deepEqual([last(r.specInputs).replacement, last(r.specInputs).attemptId], [true, a.id]);
      assert.equal(r.store.attempts.byTask(t).length, 1);
    });
  }

  it('G422 onLaunched sees each launched attempt with its handle and backend kind; a throw there is not the launch\'s', async () => {
    const seen: [number, number, string][] = [];
    const r = setup({ plan: launchReady, onLaunched: (spec, handle, kind) => { seen.push([spec.attemptId, handle.attemptId, kind]); throw new Error('watcher bug'); } });
    await r.s.start();
    const t = direct(r, 'implementer');
    await tick(r);
    const a = runningRow(r, t);
    assert.deepEqual(seen, [[a.id, a.id, 'esa']]);
    assert.equal(task(r, t).state, 'running', 'the launch stands');
  });

  it('G423 a bootstrap ask defers the launch with no attempt used, and the root is skipped until it is answered', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    const root = task(r, t).root;
    const ask = r.store.asks.create({ task: root, tool: BOOTSTRAP_TOOL, input: {}, input_key: 'k', scope_key: 'gradle: x', reason: 'r', routed_to: 'owner' });
    r.specError = new BootstrapPending(root, ask);
    await tick(r);
    assert.equal(task(r, t).failed_attempts, 0, 'no attempt used');
    assert.ok(['queued', 'ready'].includes(task(r, t).state), task(r, t).state);
    const launched = r.specInputs.length;
    r.specError = undefined;
    r.engine.promote();
    await tick(r);
    await tick(r);
    assert.equal(r.specInputs.length, launched, 'skipped while the ask is pending');
    assert.match(task(r, t).state_reason ?? '', new RegExp(`bootstrap ask ${ask}`));
    r.store.asks.answer(ask, { state: 'approved', scope: 'once', by: 'owner' });
    r.engine.promote();
    await tick(r);
    assert.equal(r.specInputs.length, launched + 1, 'launched once answered');
  });

  it('D-P14(3) a read-only type does not wait on its root\'s bootstrap ask; a type with bash does', async () => {
    const r = setup({ dev: true, scripted: true });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    const impl = direct(r, 'implementer');
    for (const t of [fg, impl]) {
      r.store.asks.create({ task: task(r, t).root, tool: BOOTSTRAP_TOOL, input: {}, input_key: `k${t}`, scope_key: 'npm: x', reason: 'r', routed_to: 'owner' });
    }
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [fg], 'the read-only type launched');
    assert.equal(r.esa.specs.length, 0, 'the bash type did not');
    assert.match(task(r, impl).state_reason ?? '', /bootstrap ask/);
  });

  it('D-P14(3) needsBootstrap: bash (either backend\'s spelling) is the dependency', () => {
    assert.equal(needsBootstrap({ tools: ['read', 'grep', 'find', 'ls', 'write'] }), false);
    assert.equal(needsBootstrap({ tools: ['Read', 'Grep', 'Glob', 'Write'] }), false);
    assert.equal(needsBootstrap({ tools: ['read', 'bash'] }), true);
    assert.equal(needsBootstrap({ tools: ['Bash'] }), true);
  });

  it('L2 any other rejection, the spec builder included, is attempt-failed harness', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    r.esa.fail = new Error('delegate threw');
    await tick(r);
    const [a1] = r.store.attempts.byTask(t);
    assert.deepEqual([a1?.state, a1?.failure], ['failed', 'harness']);
    assert.equal(task(r, t).failed_attempts, 1);
    assert.ok(['queued', 'ready'].includes(task(r, t).state), 'retry 2 of 2');

    r.esa.fail = undefined;
    r.specError = new Error('no worktree');
    await tick(r);
    const rows = r.store.attempts.byTask(t);
    assert.deepEqual(rows.map((x) => [x.n, x.state, x.failure]), [[1, 'failed', 'harness'], [2, 'failed', 'harness']]);
    assert.equal(r.esa.specs.length, 1, 'the backend never saw the second');
  });

  it('L2 a start that fails before started requeues with no attempt used and says why until a start succeeds', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    const start = r.store.attempts.start.bind(r.store.attempts);
    r.store.attempts.start = () => { throw new Error('disk full'); };
    await tick(r);
    assert.ok(['queued', 'ready'].includes(task(r, t).state), task(r, t).state);
    assert.equal(r.store.attempts.byTask(t).length, 0);
    assert.equal(task(r, t).failed_attempts, 0);
    assert.match(task(r, t).state_reason ?? '', /disk full/);
    await tick(r);   // promoted, launched and failed again
    assert.equal(r.store.attempts.byTask(t).length, 0);
    assert.match(task(r, t).state_reason ?? '', /disk full/, 'still said after the next failure');
    r.store.attempts.start = start;
    await tick(r);
    assert.equal(task(r, t).state, 'running');
    assert.deepEqual(r.esa.specs.map((x) => x.task.id), [t]);
  });

  it('L3 a decision naming a task that is no longer ready launches nothing for it; the rest go ahead', async () => {
    const p = switchable(canned([]));
    const r = setup({ plan: p.fn });
    await r.s.start();
    const t = direct(r, 'implementer');
    await r.engine.handle({ kind: 'cancel', task: task(r, t).root });
    const next = direct(r, 'implementer');
    p.use(canned([{ launch: [t, next] }]));
    await tick(r);
    assert.equal(r.store.attempts.byTask(t).length, 0);
    assert.equal(task(r, t).state, 'cancelled');
    assert.deepEqual(r.esa.specs.map((s) => s.task.id), [next]);
    assert.equal(task(r, next).state, 'running');
  });

  it('L3 a launch whose row was cancelled while it was pending is stopped at once and never running', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    let open!: () => void;
    r.esa.gate = new Promise((res) => { open = res; });
    r.s.kick();
    for (let i = 0; i < 5 && r.esa.specs.length === 0; i++) await flush();
    await r.engine.handle({ kind: 'cancel', task: task(r, t).root });
    open();
    await r.s.idle();
    const h = r.esa.handles[0]!;
    assert.equal(h.count('stop:'), 1, h.calls.join(','));
    assert.equal(h.count('release'), 0);
    await tick(r);
    assert.deepEqual(last(r.inputs).running, []);
  });
});
