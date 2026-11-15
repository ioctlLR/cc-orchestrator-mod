// Sub-item 8b: pause, resume and stop; Anthropic-typed tasks (G54); script acts; startup (the seam and rules T,
// I, L: loop-tick.test.ts's header). Rig: loop-rig.ts.
//
// Rules pinned here [sources]:
//   P1 pause(): state 'paused' (a stopped loop stays 'stopped'); the planner sees paused (8a P11: every in-flight
//      attempt held without its lease, nothing launched); Anthropic-typed launches and script acts go on.
//      resume(): state 'running'; the planner releases the held attempts (P5 room). [§5 Paused "holds every local
//      job, giving up its lease (X3), and stops launches"; script acts need no GPU and go on under a pause (G383).
//      D-P19(3), owner 2026-11-11: Anthropic agents no longer go on under a pause: none launches; loop-anthropic B3]
//   P2 stop(): state 'stopped'; returns how many live handles (local and, D-P19(3), Anthropic) it began stopping, at once (a 'model' handoff
//      can take minutes; the socket answers at once). Each through 5a's stopAttempt ('model' for a running job on
//      a model the view shows resident, else 'file'; the handoff on the row), then, once that stop resolved,
//      engine outage for its task (no attempt used: the row stays running, the task requeued) (G384). A stop that
//      rejects requeues nothing. While stopped: the planner sees paused, and no Anthropic-typed launch and no
//      script act starts (G383). resume() → 'running': the requeued tasks launch as replacements carrying the
//      stop's handoff. [§5 Paused "/fleet stop stops launches and stops every local job with a handoff (X9) ...
//      /fleet resume starts replacements from the handoffs (X10)"; R6]
//   A  An Anthropic-typed ready task (an agent type with `model`; a judge-performed task as config's type `judge`,
//      G395): under dev with deps.scripted: claim → attempts.start({ endpoint 'anthropic', model: the type's,
//      account, defs }) → started → launchSpec → scripted.launch; outside the planner (never in `ready`); not
//      launched under a pause or a stop (D-P19(3)); launched while the router is down; a stop stops it ('model'). Without dev, or with no scripted backend (and no
//      ClaudeBackend: 4k): left ready, state_reason "no Anthropic token for account <a>: run `fleet token set <a>`",
//      no row, no launch. [G54, G440; STEP-2-PLAN §1 "Anthropic seams"; 4k's rules: loop-anthropic.test.ts]
//   X  A ready task performed by script:<name> with deps.scripts[name] (G380: the loop dispatches the acts, as 6d's
//      runners say: "run() ... returns the script event for the caller (8b) to deliver"): claim → started →
//      scripts[name](the running row), once → a non-null event delivered with engine.handle. No attempts row (an
//      act is no worker's run, DESIGN §0; the engine's end-attempt is a no-op without one). No runner for the name:
//      left ready, state_reason `no runner for script:<name>`. null (an engineer's issue raised: G370, G371), a throw
//      (G387) or a refused event: nothing delivered, the task left running and the act stalled: run again after
//      STALL_MIN_MS, doubling to STALL_MAX_MS, and at once on retryStalled() (wire: an issue resolved, an ask answered,
//      a config change); a task no longer running its script drops out. One run per task at a time. A child
//      pipeline's act (a card's) also waits out a pending bootstrap ask on its parent pipeline's root (the spec's,
//      which integrate needs). They run under pause and outage, not while stopped. `external:*` checks are not acts: the engine's
//      poll-external effect (6d's ExternalChecks) answers them.
//   S  start(): 5a's replaceAfterRestart first (every running row of a running task gets its handoff and its task
//      is requeued, G59); then every `assigned` worker task is requeued by engine outage (claimed before the
//      restart, never started; 5a left it open; G386); then every running script-performed task is run again
//      (6d's runners are re-runnable: land opens no second PR, merge dedupes its ff request; G386); then the first
//      tick; then the timer. resumeEffects() has run before (main's outbox component; the loop does not call it).
//      [§11a "a replacement ... for every job running or parked when fleetd last stopped, with no attempt used"]
//   S2 a stop survives a restart (G385, owner 2026-11-15: kept in the store's meta): the new loop comes up 'stopped',
//      launches nothing and runs no act (a script act running at the restart waits as stalled, due at once) until
//      resume(), which clears it; then the replacements launch from the stop's handoffs. A pause is in memory and
//      ends at a restart. [§5 Paused, §8]
// Left open: a parked job at /fleet stop is requeued too, so planOutage
// withdraws its ask (G201's consequence); who reads a judge's project/general kind for the scripted type.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { SCHEDULER_TICK_MS, STALL_MAX_MS, STALL_MIN_MS, type ScriptAct } from '../../src/scheduler/loop.ts';
import { BOOTSTRAP_TOOL } from '../../src/runners/bootstrap/policy.ts';
import {
  FIX, IMPLEMENT, ACT_ONLY, ACT_OTHER, JUDGE_ONLY, canned, closeRigs, direct, launchReady, model, pipelineOf, runningRow, setup,
  switchable, task, tick, typeOf, type Rig,
} from './loop-rig.ts';

afterEach(closeRigs);

const last = <T>(xs: T[]): T => { const x = xs.at(-1); assert.ok(x !== undefined, 'non-empty'); return x; };

/** A script act that records the rows it was given and answers with `answer` (an event maker, null, or a throw). */
function act(answer: ((t: TaskRow) => EngineEvent) | null | Error = (t) => ({ kind: 'script', task: t.id, ok: true })) {
  const seen: TaskRow[] = [];
  const fn: ScriptAct = async (t: TaskRow): Promise<EngineEvent | null> => {
    seen.push(structuredClone(t));
    if (answer instanceof Error) throw answer;
    return answer === null ? null : answer(t);
  };
  return { fn, seen };
}

// =============================================================================================
describe('P: pause, resume, stop', () => {
  it('P1 pause holds every local job without its lease and launches nothing local; resume releases', async () => {
    const noop = act();
    const r = setup({ dev: true, scripted: true, scripts: { noop: noop.fn } });
    await r.s.start();
    const t1 = direct(r, 'implementer');
    await tick(r);
    const h1 = r.esa.handle(runningRow(r, t1).id);
    r.s.pause();
    assert.equal(r.s.state(), 'paused');
    const t2 = direct(r, 'implementer');
    const fg = direct(r, 'fact-gatherer');
    const run = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    assert.equal(last(r.inputs).paused, true);
    assert.deepEqual(h1.calls, ['hold:false']);
    assert.equal(task(r, t2).state, 'ready', 'no local launch while paused');
    assert.equal(r.esa.specs.length, 1);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id), [], 'no Anthropic launch under a pause either (D-P19(3))');
    assert.equal(noop.seen.length, 1, 'nor do script acts');
    assert.equal(task(r, run).state, 'done');

    r.s.resume();
    assert.equal(r.s.state(), 'running');
    await tick(r);
    assert.equal(last(r.inputs).paused, false);
    assert.deepEqual(h1.calls, ['hold:false', 'release']);
    assert.equal(task(r, t2).state, 'running');
    assert.equal(task(r, fg).state, 'running', 'the Anthropic task launches after resume');
  });

  it('P2 stop: each local job stopped (model on a resident model, else file), its task requeued; resume replaces', async () => {
    const p = switchable(canned([]));
    const r = setup({ plan: p.fn });
    r.monitor.models(model(IMPLEMENT), model(FIX, { resident: false }));
    await r.s.start();
    const [t1, t2, t3] = [direct(r, 'implementer'), direct(r, 'implementer'), direct(r, 'fixer')];
    p.use(canned([{ launch: [t1, t2, t3] }]));
    await tick(r);
    const [a1, a2, a3] = [t1, t2, t3].map((t) => runningRow(r, t).id) as [number, number, number];
    const [h1, h2, h3] = [a1, a2, a3].map((a) => r.esa.handle(a));
    p.use(canned([{ hold: [{ attempt: a2, keepLease: false }] }]));
    await tick(r);

    assert.equal(r.s.stop(), 3, 'answered at once with the jobs it began stopping');
    assert.equal(r.s.state(), 'stopped');
    await r.s.idle();
    assert.deepEqual([h1!.calls.at(-1), h2!.calls.at(-1), h3!.calls.at(-1)], ['stop:model', 'stop:file', 'stop:file']);
    for (const [t, a, h] of [[t1, a1, h1], [t2, a2, h2], [t3, a3, h3]] as const) {
      const row = r.store.attempts.get(a)!;
      assert.deepEqual([row.state, row.handoff], ['running', h!.stopHandoff], `attempt ${a}: the row keeps running with the handoff`);
      assert.ok(['queued', 'ready'].includes(task(r, t).state), `task ${t} requeued`);
      assert.equal(task(r, t).failed_attempts, 0, 'no attempt used');
    }

    // From here a planner that launches every ready task unless paused (8a's P11 in short).
    p.use((i) => (i.paused ? { launch: [], hold: [], release: [], waitMessages: [], turn: i.turn } : launchReady(i)));
    r.s.pause();
    assert.equal(r.s.state(), 'stopped', 'pause does not undo a stop');
    await tick(r);
    assert.equal(last(r.inputs).paused, true, 'stopped: the planner sees paused');
    assert.equal(r.esa.specs.length, 3, 'nothing launched while stopped');

    r.s.resume();
    assert.equal(r.s.state(), 'running');
    await tick(r);
    const by = new Map(r.specInputs.slice(3).map((i) => [i.task.id, i]));
    for (const [t, a, h] of [[t1, a1, h1], [t2, a2, h2], [t3, a3, h3]] as const) {
      const i = by.get(t);
      assert.ok(i, `task ${t} relaunched`);
      assert.deepEqual([i.replacement, i.attemptId, i.handoff], [true, a, h!.stopHandoff]);
    }
    assert.equal(r.store.attempts.byTask(t1).length, 1);
  });

  it('P2 a stop that rejects requeues nothing; stopping with no live job answers 0', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const t = direct(r, 'implementer');
    await tick(r);
    const h = r.esa.handle(runningRow(r, t).id);
    h.stopError = new Error('esa refused the stop');
    assert.equal(r.s.stop(), 1);
    await r.s.idle();
    assert.equal(task(r, t).state, 'running', 'not requeued: the job may still be running');
    r.s.resume();
    h.st = 'ended';
    assert.equal(r.s.stop(), 0);
  });

  for (const what of ['a lease wait', 'an open swap'] as const) {
    it(`P2 a running job on a resident model stops with 'file' under ${what} (G411)`, async () => {
      const r = setup({ plan: launchReady });
      await r.s.start();
      const t = direct(r, 'implementer');
      await tick(r);
      const h = r.esa.handle(runningRow(r, t).id);
      if (what === 'a lease wait') r.leases.waits[IMPLEMENT] = { position: 1 };
      else r.store.endpoints.swapStart({ endpoint: 'llama-router', gpu: '0', model_left: IMPLEMENT, model_loaded: null, at: r.clock.now() });
      assert.equal(r.s.stop(), 1);
      await r.s.idle();
      assert.equal(h.calls.at(-1), 'stop:file');
    });
  }

  it('H2 a held job whose stop failed is stopped again at the next tick', async () => {
    const r = setup();
    await r.s.start();
    const t = direct(r, 'implementer');
    await tick(r);
    const h = r.esa.handle(runningRow(r, t).id);
    r.s.pause();
    await tick(r);
    await r.engine.handle({ kind: 'cancel', task: task(r, t).root });
    h.stopError = new Error('esa refused the stop');
    await tick(r);
    assert.equal(h.count('stop:'), 1);
    h.stopError = undefined;
    await tick(r);
    assert.deepEqual(h.calls.filter((c) => c.startsWith('stop:')), ['stop:file', 'stop:file']);
    assert.equal(h.count('release'), 0);
  });
});

// =============================================================================================
describe('A: Anthropic-typed tasks (G54)', () => {
  for (const o of [{ dev: false, scripted: false }, { dev: true, scripted: false }, { dev: false, scripted: true }]) {
    it(`left ready with the reason (dev ${o.dev}, scripted backend ${o.scripted})`, async () => {
      const r = setup(o);
      await r.s.start();
      const fg = direct(r, 'fact-gatherer');
      const judge = pipelineOf(r, JUDGE_ONLY.name);
      await tick(r);
      await tick(r);
      for (const t of [fg, judge]) {
        assert.equal(task(r, t).state, 'ready');
        assert.equal(task(r, t).state_reason, 'no Anthropic token for account owner: run `fleet token set owner`');
        assert.equal(r.store.attempts.byTask(t).length, 0);
      }
      assert.equal(r.esa.specs.length + (r.scripted?.specs.length ?? 0), 0);
      assert.deepEqual(last(r.inputs).ready, [], 'never in the planner\'s input');
    });
  }

  it('under dev, ScriptedBackend launches them: the anthropic endpoint, the type\'s model, started first', async () => {
    const r = setup({ dev: true, scripted: true });
    await r.s.start();
    const fg = direct(r, 'fact-gatherer');
    const judge = pipelineOf(r, JUDGE_ONLY.name);
    await tick(r);
    assert.deepEqual(r.scripted!.specs.map((s) => s.task.id).sort((a, b) => a - b), [fg, judge].sort((a, b) => a - b));
    assert.deepEqual(r.scripted!.stateAtLaunch, ['running', 'running']);
    assert.equal(r.esa.specs.length, 0);
    for (const [t, type] of [[fg, 'fact-gatherer'], [judge, 'judge']] as const) {
      const a = runningRow(r, t);
      assert.deepEqual([a.endpoint, a.model, a.account, a.n], ['anthropic', 'opus', 'owner', 1]);
      assert.deepEqual(a.agent_type_def, JSON.parse(JSON.stringify(typeOf(r, type))));
      const i = r.specInputs.find((x) => x.task.id === t)!;
      assert.deepEqual(i.type, typeOf(r, type));
      assert.equal(i.replacement, false);
    }
    assert.deepEqual(last(r.inputs).ready, []);
  });

  it('D-P19(2): a judge whose config type has a profile runs as a local job', async () => {
    const r = setup({ dev: true, scripted: true });
    const { model: _m, ...judge } = typeOf(r, 'judge');
    r.cfg.agents.set('judge', { ...judge, profile: 'implement', backend: 'esa' });   // the rig's resident model
    await r.s.start();
    const t = pipelineOf(r, JUDGE_ONLY.name);
    await tick(r);
    assert.equal(task(r, t).state, 'running');
    assert.deepEqual(r.esa.specs.map((s) => s.task.id), [t]);
    assert.equal(r.esa.specs[0]!.type.name, 'judge');
    assert.equal(r.scripted!.specs.length, 0);
  });

  it('D-P19(2): the haiku type cannot be assigned a task (it lists no tool that ends one)', () => {
    const r = setup({ dev: true, scripted: true });
    assert.throws(() => direct(r, 'haiku'), /the haiku type runs only fleetd's Haiku calls/);
  });

  it('D-P19(2): a direct task of a type offered no completing tool (the judge: no verdict on a produce task) is refused at assign', () => {
    const r = setup({ dev: true, scripted: true });
    assert.throws(() => direct(r, 'judge'), /offered no tool that completes a produce node/);
  });

  it('they launch while the router is down, and not while stopped', async () => {
    const r = setup({ dev: true, scripted: true });
    await r.s.start();
    r.monitor.down();
    const a = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(task(r, a).state, 'running');
    r.monitor.up();
    r.s.stop();
    await r.s.idle();
    const b = direct(r, 'fact-gatherer');
    await tick(r);
    assert.equal(task(r, b).state, 'ready');
    assert.deepEqual(r.scripted!.handles[0]!.calls, ['stop:model'], 'stop reaches Anthropic agents too, with a model handoff (D-P19(3))');
    r.s.resume();
    await tick(r);
    assert.equal(task(r, b).state, 'running');
  });
});

// =============================================================================================
describe('X: script acts (G380)', () => {
  it('claim, started, the act once with the running row, its event delivered; no attempts row', async () => {
    const noop = act();
    const r = setup({ scripts: { noop: noop.fn } });
    await r.s.start();
    const t = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    assert.equal(noop.seen.length, 1);
    assert.equal(noop.seen[0]!.id, t);
    assert.equal(noop.seen[0]!.state, 'running');
    assert.equal(task(r, t).state, 'done', 'the script event was delivered');
    assert.equal(r.store.attempts.byTask(t).length, 0);
    await tick(r);
    assert.equal(noop.seen.length, 1);
  });

  it('a pending bootstrap ask on the root holds a script act too (owner, 2026-11-08); it runs once answered', async () => {
    const noop = act();
    const r = setup({ scripts: { noop: noop.fn } });
    await r.s.start();
    const t = pipelineOf(r, ACT_ONLY.name);
    const ask = r.store.asks.create({ task: task(r, t).root, tool: BOOTSTRAP_TOOL, input: {}, input_key: 'k', scope_key: 'npm: x', reason: 'r', routed_to: 'owner' });
    await tick(r);
    assert.equal(noop.seen.length, 0, 'held while the ask waits');
    assert.match(task(r, t).state_reason ?? '', new RegExp(`bootstrap ask ${ask}`));
    r.store.asks.answer(ask, { state: 'approved', scope: 'once', by: 'owner' });
    await tick(r);
    assert.equal(noop.seen.length, 1);
  });

  it('each act gets only its own tasks: script:noop and script:other', async () => {
    const noop = act();
    const other = act();
    const r = setup({ scripts: { noop: noop.fn, other: other.fn } });
    await r.s.start();
    const [n1, o1, n2] = [pipelineOf(r, ACT_ONLY.name), pipelineOf(r, ACT_OTHER.name), pipelineOf(r, ACT_ONLY.name)];
    await tick(r);
    assert.deepEqual(noop.seen.map((t) => t.id).sort((x, y) => x - y), [n1, n2].sort((x, y) => x - y));
    assert.deepEqual(other.seen.map((t) => t.id), [o1]);
    for (const t of [n1, o1, n2]) assert.equal(task(r, t).state, 'done');
  });

  it('no runner for the name: left ready with the reason', async () => {
    const r = setup({ scripts: {} });
    await r.s.start();
    const t = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    assert.equal(task(r, t).state, 'ready');
    assert.equal(task(r, t).state_reason, 'no runner for script:noop');
  });

  for (const [what, answer] of [['null', null], ['a throw', new Error('git exploded')]] as const) {
    it(`an act answering ${what} leaves its task running, stalled: run again after the backoff, which doubles`, async () => {
      const noop = act(answer);
      const r = setup({ scripts: { noop: noop.fn } });
      await r.s.start();
      const t = pipelineOf(r, ACT_ONLY.name);
      await tick(r);
      await tick(r);
      await r.clock.advanceAsync(SCHEDULER_TICK_MS);
      await r.s.idle();
      assert.equal(task(r, t).state, 'running');
      assert.equal(noop.seen.length, 1, 'not again before the backoff');
      await r.clock.advanceAsync(STALL_MIN_MS);
      await r.s.idle();
      assert.equal(noop.seen.length, 2, 'again after STALL_MIN_MS');
      await r.clock.advanceAsync(STALL_MIN_MS);
      await r.s.idle();
      assert.equal(noop.seen.length, 2, 'the second wait is twice as long');
      await r.clock.advanceAsync(STALL_MIN_MS);
      await r.s.idle();
      assert.equal(noop.seen.length, 3);
    });
  }

  it('retryStalled runs a stalled act at once; once it delivers, it is no longer retried', async () => {
    let answer: EngineEvent | null = null;
    const noop = act((t) => answer ?? ({ kind: 'script', task: t.id, ok: true }));
    const seen: TaskRow[] = [];
    const fn: ScriptAct = async (t) => { seen.push(t); return answer === null ? null : noop.fn(t); };
    const r = setup({ scripts: { noop: fn } });
    await r.s.start();
    const t = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    assert.equal(seen.length, 1);
    r.s.retryStalled();
    await r.s.idle();
    assert.equal(seen.length, 2, 'at once, no backoff wait');
    answer = { kind: 'script', task: t, ok: true };
    r.s.retryStalled();
    await r.s.idle();
    assert.equal(task(r, t).state, 'done');
    await r.clock.advanceAsync(STALL_MAX_MS);
    await r.s.idle();
    assert.equal(seen.length, 3, 'delivered: no further run');
  });

  it('an act that requeues its task (an outage) runs again when it is ready, never left assigned', async () => {
    let n = 0;
    const fn: ScriptAct = async (t) => (++n === 1 ? { kind: 'outage', task: t.id, reason: 'waiting' } : { kind: 'script', task: t.id, ok: true });
    const r = setup({ scripts: { noop: fn } });
    await r.s.start();
    const t = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    await tick(r);
    assert.equal(n, 2);
    assert.equal(task(r, t).state, 'done');
  });

  it('a stalled act whose task was cancelled is dropped, not run again', async () => {
    const noop = act(null);
    const r = setup({ scripts: { noop: noop.fn } });
    await r.s.start();
    const t = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    await r.engine.handle({ kind: 'cancel', task: task(r, t).root });
    r.s.retryStalled();
    await r.s.idle();
    assert.equal(noop.seen.length, 1);
  });

  it("a child pipeline's act waits out a pending bootstrap ask on its parent pipeline's root (a card's spec)", async () => {
    const noop = act();
    const r = setup({ scripts: { noop: noop.fn } });
    await r.s.start();
    const spec = pipelineOf(r, ACT_ONLY.name);
    r.s.stop();                                          // the parent's own act stays ready: only the child is under test
    const child = pipelineOf(r, ACT_ONLY.name);
    r.store.db.prepare('UPDATE pipelines SET parent_task = ? WHERE root = ?').run(spec, task(r, child).root);
    const ask = r.store.asks.create({ task: task(r, spec).root, tool: BOOTSTRAP_TOOL, input: {}, input_key: 'k', scope_key: 'npm: x', reason: 'r', routed_to: 'owner' });
    r.s.resume();
    await tick(r);
    assert.equal(task(r, child).state, 'ready', 'held');
    assert.match(task(r, child).state_reason ?? '', new RegExp(`bootstrap ask ${ask}`));
    r.store.asks.answer(ask, { state: 'approved', scope: 'once', by: 'owner' });
    await tick(r);
    assert.equal(task(r, child).state, 'done');
  });

  it('acts run while the router is down, and not while stopped', async () => {
    const noop = act();
    const r = setup({ scripts: { noop: noop.fn } });
    await r.s.start();
    r.monitor.down();
    const t1 = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    assert.equal(task(r, t1).state, 'done');
    r.monitor.up();
    r.s.stop();
    const t2 = pipelineOf(r, ACT_ONLY.name);
    await tick(r);
    assert.equal(task(r, t2).state, 'ready');
    r.s.resume();
    await tick(r);
    assert.equal(task(r, t2).state, 'done');
  });
});

// =============================================================================================
describe('S: startup', () => {
  it('a row running at the restart is replaced: same row, its handoff, no attempt used; then normal ticks', async () => {
    const r = setup({ plan: launchReady });
    await r.s.start();
    const [t1, t2] = [direct(r, 'implementer'), direct(r, 'implementer')];
    await tick(r);
    const [a1, a2] = [runningRow(r, t1), runningRow(r, t2)];
    r.store.attempts.setHandoff(a2.id, 'left by a /fleet stop');

    const r2 = await r.restart({ plan: launchReady });
    await r2.s.start();
    const by = new Map(r2.specInputs.map((i) => [i.task.id, i]));
    assert.deepEqual([by.get(t1)?.replacement, by.get(t1)?.attemptId, by.get(t1)?.handoff], [true, a1.id, undefined],
      'no session ever started: no transcript, no handoff (5a R1)');
    assert.deepEqual([by.get(t2)?.replacement, by.get(t2)?.attemptId, by.get(t2)?.handoff], [true, a2.id, 'left by a /fleet stop']);
    for (const t of [t1, t2]) {
      assert.equal(r2.store.attempts.byTask(t).length, 1);
      assert.equal(task(r2, t).failed_attempts, 0);
      assert.equal(task(r2, t).state, 'running');
    }
    const n = r2.inputs.length;
    await r2.clock.advanceAsync(SCHEDULER_TICK_MS);
    await r2.s.idle();
    assert.equal(r2.inputs.length, n + 1, 'the timer runs after start()');
  });

  it('an assigned task is requeued and launched: fresh with no row, a replacement with one', async () => {
    const r = setup({ plan: canned([]) });
    const [fresh, rowed] = [direct(r, 'implementer'), direct(r, 'implementer')];
    r.engine.promote();
    r.engine.claim(fresh);
    r.engine.claim(rowed);
    const a = r.store.attempts.start({
      task: rowed, endpoint: 'llama-router', model: IMPLEMENT, account: 'owner', agent_type_def: null, template_def: null,
    });
    const r2 = await r.restart({ plan: launchReady });
    await r2.s.start();
    const by = new Map(r2.specInputs.map((i) => [i.task.id, i]));
    assert.deepEqual([by.get(fresh)?.replacement, by.get(fresh)?.attemptN], [false, 1]);
    assert.deepEqual([by.get(rowed)?.replacement, by.get(rowed)?.attemptId], [true, a]);
    assert.equal(task(r2, fresh).state, 'running');
    assert.equal(task(r2, rowed).state, 'running');
  });

  it('an assigned task no worker performs is left alone at start()', async () => {
    const r = setup({ plan: canned([]) });
    const root = r.store.tasks.get(direct(r, 'implementer'))!.root;
    const check = r.store.tasks.insert({
      template: '@task', node: 'approve', fn: 'check', root, performer: { kind: 'user' }, state: 'queued',
      max_attempts: 2, budget_active_ms: null, created_by: 'test',
    });
    r.store.db.prepare("UPDATE tasks SET state = 'assigned' WHERE id = ?").run(check);
    const r2 = await r.restart({ plan: canned([]) });
    await r2.s.start();
    assert.equal(task(r2, check).state, 'assigned', 'only worker tasks (isWorker) are requeued');
  });

  it('a script act running at the restart runs again, once', async () => {
    const r = setup({ scripts: {} });
    const t = pipelineOf(r, ACT_ONLY.name);
    r.engine.promote();
    const { attempt } = r.engine.claim(t);
    await r.engine.handle({ kind: 'started', task: t, attempt });
    const noop = act();
    const r2 = await r.restart({ scripts: { noop: noop.fn } });
    await r2.s.start();
    await tick(r2);
    assert.equal(noop.seen.length, 1);
    assert.equal(task(r2, t).state, 'done');
  });

  it('S2 a stop survives a restart: nothing launches and no act runs until resume, which replaces from the handoff (G385)', async () => {
    const p = switchable(canned([]));
    const r = setup({ plan: p.fn });
    await r.s.start();
    const t1 = direct(r, 'implementer');
    p.use(canned([{ launch: [t1] }]));
    await tick(r);
    const a1 = runningRow(r, t1).id;
    const h1 = r.esa.handle(a1)!;
    r.s.stop();
    await r.s.idle();
    // A script act left running at the restart (claimed, started, never settled).
    const t2 = pipelineOf(r, ACT_ONLY.name);
    r.engine.promote();
    const { attempt } = r.engine.claim(t2);
    await r.engine.handle({ kind: 'started', task: t2, attempt });

    const noop = act();
    const unlessPaused = (i: Parameters<typeof launchReady>[0]) =>
      (i.paused ? { launch: [], hold: [], release: [], waitMessages: [], turn: i.turn } : launchReady(i));
    const r2 = await r.restart({ plan: unlessPaused, scripts: { noop: noop.fn } });
    assert.equal(r2.s.state(), 'stopped', 'comes up stopped');
    await r2.s.start();
    await tick(r2);
    assert.equal(r2.specInputs.length, 0, 'nothing launched while stopped');
    assert.equal(noop.seen.length, 0, 'the act waits for resume');
    assert.equal(task(r2, t2).state, 'running');
    r2.s.pause();
    assert.equal(r2.s.state(), 'stopped', 'pause does not undo a stop');

    r2.s.resume();
    await tick(r2);
    const i = r2.specInputs.find((s) => s.task.id === t1);
    assert.deepEqual([i?.replacement, i?.attemptId, i?.handoff], [true, a1, h1.stopHandoff]);
    assert.equal(noop.seen.length, 1);
    assert.equal(task(r2, t2).state, 'done');
    const r3 = await r2.restart({ plan: canned([]) });
    assert.equal(r3.s.state(), 'running', 'resume cleared it');
  });

  it('S2 a pause ends at a restart', async () => {
    const r = setup({ plan: canned([]) });
    await r.s.start();
    r.s.pause();
    const r2 = await r.restart({ plan: canned([]) });
    assert.equal(r2.s.state(), 'running');
  });
});
