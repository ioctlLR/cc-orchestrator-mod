// G423: the bootstrap's asks over the policy gate (src/runners/bootstrap/asks.ts; its header has the rules).
// A real PolicyGate on an in-memory store; approve and deny go through the gate as the inbox's buttons do.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../../helpers/clock.ts';
import { T0, memoryStore, seedPipeline } from '../../helpers/store.ts';
import { BASIC_CONFIG, loadDeps } from '../../helpers/config-tree.ts';
import { loadConfig } from '../../../src/config/load.ts';
import { createCitationValidator } from '../../../src/policy/citations.ts';
import { GateError, PolicyGate } from '../../../src/policy/gate.ts';
import { bootstrapAsks } from '../../../src/runners/bootstrap/asks.ts';
import type { BootstrapAsk } from '../../../src/runners/bootstrap/index.ts';
import { ASK_SCOPES, BOOTSTRAP_TOOL } from '../../../src/runners/bootstrap/policy.ts';

function setup() {
  const store = memoryStore(new FakeClock(T0));
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, []);
  const gate = new PolicyGate({ store, config: () => cfg, clock: new FakeClock(T0), engine: { async handle() {} }, citations: createCitationValidator(), tree: () => { throw new Error('unused'); } });
  const root = seedPipeline(store, { account: 'owner' });
  const ticks: (() => void)[] = [];
  const asks = bootstrapAsks({ store, gate, sleep: async () => { const f = ticks.shift(); if (f === undefined) throw new Error('waited with nothing to answer'); f(); } });
  const ask = (pkg = 'settings.gradle.kts', detail = 'changed'): BootstrapAsk => ({
    root, task: root, routedTo: 'owner', tool: BOOTSTRAP_TOOL, scopes: ASK_SCOPES,
    input: { ecosystem: 'gradle', packages: [pkg], findings: [{ kind: 'config', package: pkg, detail }] },
  });
  return { store, gate, root, asks, ask, ticks };
}

describe('bootstrap asks (G423)', () => {
  it('raises one ask with its issue, routed to the answerer; no wait answers pending', async () => {
    const h = setup();
    const r = await h.asks.decide(h.ask(), { wait: false });
    assert.equal(r.state, 'pending');
    const row = h.store.asks.get(r.ask)!;
    assert.deepEqual([row.tool, row.routed_to, row.state, row.scope_key], [BOOTSTRAP_TOOL, 'owner', 'pending', 'gradle: settings.gradle.kts']);
    assert.ok(row.issue_raised_at !== null, 'its issue (and push) is raised with it');
    const again = await h.asks.decide(h.ask('settings.gradle.kts', 'other wording'), { wait: false });
    assert.equal(again.ask, r.ask, 'a pending ask for the same findings is reused, whatever their wording');
    assert.notEqual((await h.asks.decide(h.ask('app/build.gradle.kts'), { wait: false })).ask, r.ask, 'other findings: another ask');
  });

  it('wait: returns once the person approves or denies through the gate', async () => {
    const h = setup();
    const first = await h.asks.decide(h.ask(), { wait: false });
    h.ticks.push(() => h.gate.approve(first.ask, 'once', 'owner'));
    assert.deepEqual(await h.asks.decide(h.ask(), { wait: true }), { state: 'approved', ask: first.ask });
    const second = await h.asks.decide(h.ask(), { wait: false });
    assert.notEqual(second.ask, first.ask, 'once: the next bootstrap asks again');
    h.ticks.push(() => h.gate.deny(second.ask, 'no', 'owner'));
    assert.deepEqual(await h.asks.decide(h.ask(), { wait: true }), { state: 'denied', ask: second.ask, reason: 'no' });
  });

  it('approved for the task: later bootstraps pass at once; a type scope is refused', async () => {
    const h = setup();
    const r = await h.asks.decide(h.ask(), { wait: false });
    assert.throws(() => h.gate.approve(r.ask, 'type', 'owner'), (e: unknown) => e instanceof GateError && /bootstrap ask/.test(e.message));
    h.gate.approve(r.ask, 'task', 'owner');
    assert.deepEqual(await h.asks.decide(h.ask(), { wait: true }), { state: 'approved', ask: r.ask });
  });

  it('a withdrawn ask is not reused, and one withdrawn while waited on reads as denied', async () => {
    const h = setup();
    const r = await h.asks.decide(h.ask(), { wait: false });
    h.store.asks.withdraw(r.ask);
    h.ticks.push(() => h.store.asks.withdraw(h.store.asks.pending()[0]!.id));
    const w = await h.asks.decide(h.ask(), { wait: true });
    assert.notEqual(w.ask, r.ask, 'a new ask');
    assert.deepEqual(w, { state: 'denied', ask: w.ask, reason: 'the ask was withdrawn' });
  });
});
