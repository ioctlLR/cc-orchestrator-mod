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
  const asks = bootstrapAsks({ store, gate });
  const ask = (pkg = 'settings.gradle.kts', detail = 'changed'): BootstrapAsk => ({
    root, task: root, routedTo: 'owner', tool: BOOTSTRAP_TOOL, scopes: ASK_SCOPES,
    input: { ecosystem: 'gradle', packages: [pkg], findings: [{ kind: 'config', package: pkg, detail }] },
  });
  const decide = (a = ask()) => asks.decide(a, { wait: true });
  return { store, gate, root, asks, ask, decide };
}

describe('bootstrap asks (G423)', () => {
  it('raises one ask with its issue, routed to the answerer, and never blocks, even with wait', async () => {
    const h = setup();
    const r = await h.decide();
    assert.equal(r.state, 'pending');
    const row = h.store.asks.get(r.ask)!;
    assert.deepEqual([row.tool, row.routed_to, row.state, row.scope_key], [BOOTSTRAP_TOOL, 'owner', 'pending', 'gradle: settings.gradle.kts']);
    assert.ok(row.issue_raised_at !== null, 'its issue (and push) is raised with it');
    assert.equal(h.store.asks.pendingFor(h.root, BOOTSTRAP_TOOL)?.id, r.ask, 'what the scheduler checks');
    assert.equal((await h.decide(h.ask('settings.gradle.kts', 'other wording'))).ask, r.ask, 'reused, whatever the wording');
    assert.notEqual((await h.decide(h.ask('app/build.gradle.kts'))).ask, r.ask, 'other findings: another ask');
  });

  it('an answer is taken once: approved once or denied is the next bootstrap\'s answer, then it asks again', async () => {
    const h = setup();
    const first = await h.decide();
    h.gate.approve(first.ask, 'once', 'owner');
    assert.equal(h.store.asks.pendingFor(h.root, BOOTSTRAP_TOOL), undefined, 'the scheduler launches again');
    assert.deepEqual(await h.decide(), { state: 'approved', ask: first.ask });
    const second = await h.decide();
    assert.equal(second.state, 'pending');
    assert.notEqual(second.ask, first.ask);
    h.gate.deny(second.ask, 'no', 'owner');
    assert.deepEqual(await h.decide(), { state: 'denied', ask: second.ask, reason: 'no' });
    const third = await h.decide();
    assert.equal(third.state, 'pending', 'a retry after the denial asks again');
  });

  it('approved for the task passes every time; a type scope is refused', async () => {
    const h = setup();
    const r = await h.decide();
    assert.throws(() => h.gate.approve(r.ask, 'type', 'owner'), (e: unknown) => e instanceof GateError && /bootstrap ask/.test(e.message));
    h.gate.approve(r.ask, 'task', 'owner');
    for (let i = 0; i < 2; i++) assert.deepEqual(await h.decide(), { state: 'approved', ask: r.ask });
  });

  it('keyed on the root: a resync under another task finds the same ask and its answer', async () => {
    const h = setup();
    const r = await h.decide();
    const other = { ...h.ask(), task: h.root + 100 };
    assert.equal((await h.asks.decide(other, { wait: false })).ask, r.ask);
    h.gate.approve(r.ask, 'once', 'owner');
    assert.deepEqual(await h.asks.decide({ ...h.ask(), task: h.root + 101 }, { wait: false }), { state: 'approved', ask: r.ask });
  });

  it('a withdrawn ask is not reused', async () => {
    const h = setup();
    const r = await h.decide();
    h.store.asks.withdraw(r.ask);
    const again = await h.decide();
    assert.equal(again.state, 'pending');
    assert.notEqual(again.ask, r.ask);
  });
});
