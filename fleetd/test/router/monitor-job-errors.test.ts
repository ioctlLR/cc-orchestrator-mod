// Sub-item 1a (STEP-2-PLAN §3 "1a"): the monitor told of a local job's router or auth error.
// DESIGN §5 "Endpoint outage" (a 401 is a config error: stop local launches, tell the owner naming the key
// file), §4 Escalation (error/router|auth uses no attempt), §2a X6/R3/R11 (JobError classes), §8 router.key.
// Kept apart from monitor.test.ts (969 lines) so a local implementer can hold it; its rig is a trimmed copy.
//
// Seams the implementer adds to src/router/monitor.ts (RouterMonitor, otherwise as step 1 built it):
//   reportJobError(e: { class: 'router' | 'auth' | 'harness'; message: string }): void
//       (ESA's JobError; EsaBackend, 1c, calls it for an ending with error.class router|auth.)
//   canLaunch(): boolean       true exactly when view().health.state === 'up'.
//
// Rules pinned here (the plan's 1a bullet made exact):
//   - 'auth': at once health { state: 'config_error', reason: 'auth', message }, endpoint_state written,
//     'health' emitted once, the owner issue (standalone_key 'router-key', the engineer account) raised
//     with the key file named in its title or text. A second report, or a poll that also gets
//     RouterAuthError, adds no 'health' emit, no second issue and no issue event.
//   - The auth issue text (job-reported or polled, so monitor.ts's polled-auth message changes too) names
//     `fleet router-key set` and a restart of fleetd, and never mentions ESA_ROUTER_API_KEY (ruling
//     2026-10-20: ESA caches the key once read, so a wrong key stays until fleetd restarts, as DESIGN §8's
//     rotation; fleetd deletes that variable, so naming it would mislead).
//   - 'router': counts toward down_after exactly like a failed poll (STEP-2-PLAN:311): one report adds one
//     failure to every read kind (router, status, models). So with down_after 2, two reports, or one report
//     and one poll in which any one read kind fails, make health 'down' with the report's message (reason
//     not pinned).
//   - 'harness' changes nothing (not an endpoint fault).
//   - A job-reported auth clears once every read kind (router, status, models) has succeeded since the
//     report, not before: a /status-only success does not clear it. Clearing covers a router-side fix (the
//     owner adds fleetd's key to the router) and the first poll after a restart, not a key-file edit (ESA
//     keeps the cached key). A 'router' report clears on the next good poll: health 'up', counts reset (a
//     later single 'router' report leaves it up). On clearing, the issue resolves.
//   - A report makes no router (HTTP) read and arms no timer (reading the key file to redact is allowed):
//     polling keeps its normal cadence, never faster (§5).
//   - Neither health messages nor issue text ever contain the key file's contents, even when ESA's
//     message does (the monitor redacts with the key it reads from keyFile).
//   - No engineer account: no issue, nothing throws.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RouterAuthError, RouterError, type RouterStatus, type ServerModel } from 'external-subagents/core';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { makeConfig } from './fixtures.ts';
import { RouterMonitor, type RouterReads } from '../../src/router/monitor.ts';
import type { ResolvedAccount } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';

const E = 'llama-router';
const KEY = 'sk-router-fleetd-1a-77d0e2';
const FIX = path.join(import.meta.dirname, '..', 'fixtures');
const json = (rel: string): any => JSON.parse(fs.readFileSync(path.join(FIX, rel), 'utf8'));
const OWNER = { ...json('config/basic/accounts/owner.json'), name: 'owner' } as ResolvedAccount;

/** ESA's messages as job.ts builds them for an auth and a router ending (one carrying the key, as a worst case). */
const AUTH_MSG = 'the router refused the model request (401 invalid_api_key); check router.api_key_cmd or ESA_ROUTER_API_KEY';
const ROUTER_MSG = `router unreachable at http://127.0.0.1:11434: connect ECONNREFUSED (Bearer ${KEY})`;

class StubReads {
  calls = { status: 0, serverStatus: 0, models: 0 };
  /** Every read kind fails with this (null: none). */
  error: Error | null = null;
  /** Only serverStatus() fails with this. */
  serverStatusError: Error | null = null;
  /** Only status() (the /router read) fails with this. */
  routerError: Error | null = null;
  reads: RouterReads = {
    status: async () => {
      this.calls.status++;
      if (this.error ?? this.routerError) throw this.error ?? this.routerError;
      return { status: 'idle', gpu_status: { '0': 'ready' }, instances: {}, num_gpus: 1, model_gpus: {} } as unknown as RouterStatus;
    },
    serverStatus: async () => {
      this.calls.serverStatus++;
      if (this.error ?? this.serverStatusError) throw this.error ?? this.serverStatusError;
      return json('router/status-basic.json');
    },
    models: async () => {
      this.calls.models++;
      if (this.error) throw this.error;
      return json('router/models.json').data as ServerModel[];
    },
  } as RouterReads;
}

interface Rig { clock: FakeClock; store: Store; stub: StubReads; monitor: RouterMonitor; keyFile: string; health: any[] }

function rig(opts: { owner?: boolean } = {}): Rig {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const keyFile = path.join(tmpDir(), 'config', 'router.key');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, KEY + '\n', { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const cfg = makeConfig();
  cfg.accounts = opts.owner === false ? new Map() : new Map([['owner', OWNER]]);
  cfg.endpoints['llama-router'].monitor = { router_poll_ms: 15_000, status_poll_ms: 5_000, down_after: 2 };
  const stub = new StubReads();
  const monitor = new RouterMonitor({ reads: stub.reads, keyFile, config: () => cfg, store, clock });
  const r: Rig = { clock, store, stub, monitor, keyFile, health: [] };
  monitor.on('health', (h) => r.health.push(structuredClone(h)));
  after(async () => {
    await monitor.stop();
    store.close();
  });
  return r;
}

const keyIssues = (s: Store) => s.issues.open('owner').filter((i) => i.standalone_key === 'router-key');
function issueText(s: Store, id: number): string {
  const i = s.issues.get(id)!;
  return [i.title, ...s.issues.events(id).map((e) => e.text)].join('\n');
}

/** The one open router-key issue names the fix (router-key set, then a fleetd restart), not the env variable. */
function assertAuthIssueText(r: Rig): void {
  const issues = keyIssues(r.store);
  assert.equal(issues.length, 1);
  const text = issueText(r.store, issues[0]!.id);
  assert.ok(text.includes('fleet router-key set'), text);
  assert.match(text, /\brestart/i);
  assert.match(text, /\bfleetd\b/);
  assert.equal(text.includes('ESA_ROUTER_API_KEY'), false, text);
  assert.ok(text.includes(r.keyFile), text);
}

/** A rig that has had one good poll: health up, canLaunch true. */
async function upRig(opts: { owner?: boolean } = {}): Promise<Rig> {
  const r = rig(opts);
  await r.monitor.refresh();
  assert.deepEqual(r.monitor.view().health, { state: 'up' });
  return r;
}

describe('canLaunch', () => {
  it('is false before the first poll and true once it is up', async () => {
    const r = rig();
    assert.equal(r.monitor.canLaunch(), false);
    await r.monitor.refresh();
    assert.equal(r.monitor.canLaunch(), true);
  });
});

describe("reportJobError: 'auth' (a 401 on a job's calls)", () => {
  it('is config_error auth at once: state written, one health emit, launches stopped', async () => {
    const r = await upRig();
    const before = r.health.length;
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    const h = r.monitor.view().health;
    assert.equal(h.state === 'config_error' && h.reason, 'auth');
    assert.equal(r.store.endpoints.state(E)?.state, 'config_error');
    assert.equal(r.store.endpoints.state(E)?.reason, 'auth');
    assert.equal(r.health.length, before + 1);
    assert.equal(r.monitor.canLaunch(), false);
  });

  it('raises one owner issue naming the key file, never the key', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'auth', message: `${AUTH_MSG} [${KEY}]` });
    const issues = keyIssues(r.store);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.account, 'owner');
    const text = issueText(r.store, issues[0]!.id);
    assert.ok(text.includes(r.keyFile), text);
    assert.equal(text.includes(KEY), false, 'the issue holds the key');
    assert.equal(JSON.stringify(r.monitor.view().health).includes(KEY), false, 'the health message holds the key');
  });

  it('a second report and a polled 401 add no emit, no issue and no issue event', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    const emits = r.health.length;
    const id = keyIssues(r.store)[0]!.id;
    const events = r.store.issues.events(id).length;
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    r.stub.error = new RouterAuthError('rejected the API key (401 invalid_api_key)', 401);
    await r.monitor.refresh();
    assert.equal(r.health.length, emits);
    assert.deepEqual(keyIssues(r.store).map((i) => i.id), [id]);
    assert.equal(r.store.issues.events(id).length, events);
  });

  it('the issue tells the owner: fleet router-key set, then restart fleetd; never ESA_ROUTER_API_KEY', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    assertAuthIssueText(r);
  });

  it('the polled 401 (step 1 path) gives the same instructions', async () => {
    const r = await upRig();
    r.stub.error = new RouterAuthError('router at http://127.0.0.1:11434 rejected the API key from router.api_key_cmd (401 invalid_api_key); check router.api_key_cmd or ESA_ROUTER_API_KEY', 401);
    await r.monitor.refresh();
    assertAuthIssueText(r);
  });

  it('clears on the next poll whose reads all succeed; the issue resolves', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    await r.monitor.refresh();
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.equal(r.monitor.canLaunch(), true);
    assert.deepEqual(keyIssues(r.store), []);
  });

  it('at the real cadence it clears only once all three read kinds succeeded since the report', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);                     // t=0: both polls, all good
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    r.clock.advance(1_000);
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    await r.clock.advanceAsync(4_000);                 // t=5 s: /status only
    assert.equal(r.monitor.view().health.state, 'config_error', 'a /status-only success cleared it');
    await r.clock.advanceAsync(5_000);                 // t=10 s: /status only
    assert.equal(r.monitor.view().health.state, 'config_error');
    assert.equal(r.monitor.canLaunch(), false);
    assert.equal(keyIssues(r.store).length, 1);
    await r.clock.advanceAsync(5_000);                 // t=15 s: /router and /v1/models too
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.equal(r.monitor.canLaunch(), true);
    assert.deepEqual(keyIssues(r.store), []);
  });

  it('with no engineer account: config_error, no issue, nothing throws', async () => {
    const r = await upRig({ owner: false });
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    assert.equal(r.monitor.view().health.state, 'config_error');
    assert.deepEqual(keyIssues(r.store), []);
  });
});

describe("reportJobError: 'router' (unreachable or failing after ESA's retries)", () => {
  it('one report alone stays up (down_after 2)', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.equal(r.monitor.canLaunch(), true);
  });

  it('two reports make it down with the message, the key redacted; launches stop', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    const h = r.monitor.view().health;
    assert.equal(h.state, 'down');
    assert.ok(h.state === 'down' && h.message.includes('ECONNREFUSED'), JSON.stringify(h));
    assert.equal(JSON.stringify(h).includes(KEY), false, 'the health message holds the key');
    assert.equal(r.store.endpoints.state(E)?.state, 'down');
    assert.equal(r.monitor.canLaunch(), false);
  });

  it('one report and one failed poll make it down (a report counts like a failed poll)', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    r.stub.error = new RouterError('router unreachable at http://127.0.0.1:11434: fetch failed');
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'down');
  });

  it('a report counts on every read kind: one report, then a poll where only serverStatus fails → down', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    r.stub.serverStatusError = new RouterError('router unreachable at http://127.0.0.1:11434: fetch failed');
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'down');
    assert.equal(r.monitor.canLaunch(), false);
  });

  it('a good poll clears it and resets the count', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    await r.monitor.refresh();
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    assert.deepEqual(r.monitor.view().health, { state: 'up' }, 'the count was not reset');
  });
});

describe('reportJobError: regressions (review of 1a)', () => {
  it("a 'router' report does not clear a polled auth error", async () => {
    const r = await upRig();
    r.stub.routerError = new RouterAuthError('router rejected the API key (403 insufficient_scope)', 403);
    await r.monitor.refresh();
    const h = r.monitor.view().health;
    assert.equal(h.state === 'config_error' && h.reason, 'auth');
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    const after = r.monitor.view().health;
    assert.equal(after.state === 'config_error' && after.reason, 'auth', JSON.stringify(after));
    assert.equal(r.monitor.canLaunch(), false);
    assert.equal(keyIssues(r.store).length, 1);
  });

  it('a polled 401 of a kind that already succeeded since a job-reported auth makes it wait for that kind again', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);                     // t=0: both polls, all good
    r.clock.advance(1_000);
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    const emits = r.health.length;
    await r.clock.advanceAsync(4_000);                 // t=5 s: /status succeeds
    r.stub.serverStatusError = new RouterAuthError('router rejected the API key (401 invalid_api_key)', 401);
    await r.clock.advanceAsync(5_000);                 // t=10 s: /status 401
    await r.clock.advanceAsync(5_000);                 // t=15 s: /router and /v1/models succeed, /status 401
    assert.equal(r.monitor.view().health.state, 'config_error');
    assert.equal(r.monitor.canLaunch(), false);
    assert.equal(r.health.slice(emits).some((h) => h.state === 'up'), false, 'it cleared while /status was refused');
    assert.equal(keyIssues(r.store).length, 1);
    r.stub.serverStatusError = null;
    await r.clock.advanceAsync(5_000);                 // t=20 s: /status succeeds
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.deepEqual(keyIssues(r.store), []);
  });

  it('a key-file error replaces a job-reported auth: a later polled auth clears by its own kind, as in step 1', async () => {
    const r = await upRig();
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    fs.chmodSync(r.keyFile, 0o644);
    await r.monitor.refresh();
    const h = r.monitor.view().health;
    assert.equal(h.state === 'config_error' && h.reason, 'key_mode');
    fs.chmodSync(r.keyFile, 0o600);
    r.stub.routerError = new RouterError('router unreachable at http://127.0.0.1:11434: fetch failed');
    r.stub.serverStatusError = new RouterAuthError('router rejected the API key (401 invalid_api_key)', 401);
    await r.monitor.refresh();                         // /router fails (1), /v1/models ok, /status 401
    const h2 = r.monitor.view().health;
    assert.equal(h2.state === 'config_error' && h2.reason, 'auth');
    r.stub.serverStatusError = null;
    await r.monitor.refresh();                         // /router fails (2), /status ok: the /status auth clears
    assert.equal(r.monitor.view().health.state, 'down', JSON.stringify(r.monitor.view().health));
  });
});

describe('reportJobError: what it does not do', () => {
  it("'harness' changes nothing", async () => {
    const r = await upRig();
    const emits = r.health.length;
    r.monitor.reportJobError({ class: 'harness', message: 'pi exited before its first request' });
    r.monitor.reportJobError({ class: 'harness', message: 'pi exited before its first request' });
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.equal(r.health.length, emits);
    assert.deepEqual(keyIssues(r.store), []);
  });

  it('makes no router (HTTP) read and arms no timer; polling keeps its cadence (never faster)', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);
    const calls = { ...r.stub.calls };
    const pending = r.clock.pending;
    r.monitor.reportJobError({ class: 'auth', message: AUTH_MSG });
    r.monitor.reportJobError({ class: 'router', message: ROUTER_MSG });
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(r.stub.calls, calls, 'a report triggered a read');
    assert.equal(r.clock.pending, pending, 'a report armed a timer');
    await r.clock.advanceAsync(60_000);
    // The normal schedule over 0..60 s: /router (+ /v1/models) at 0, 15, 30, 45, 60; /status every 5 s.
    assert.deepEqual(r.stub.calls, { status: 5, serverStatus: 13, models: 5 });
  });
});
