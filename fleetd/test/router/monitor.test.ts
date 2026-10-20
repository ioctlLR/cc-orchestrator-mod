// Sub-item 7b: the router monitor (DESIGN §5 "llama-router", "Swap log", "Endpoint outage", §8 router.key;
// STEP-1-PLAN §0 "Router key behaviour", "engine.router surface (R9)", §2.7, §3 7b "health", "monitor
// scheduling", "against ESA's fake", and the 7b Gate; §7 G23, G24, G27, G28).
//
// Contract this file relies on, from ../../src/router/monitor.ts (STEP-1-PLAN §2.7):
//   export type RouterReads = Pick<RouterClient, 'status' | 'serverStatus' | 'models'>;
//   export type EndpointHealth, EndpointView, ModelView as §2.7.
//   export class RouterMonitor extends EventEmitter<{ change: [EndpointView]; health: [EndpointHealth]; swap: [SwapRow] }> {
//     constructor(deps: { reads: RouterReads; keyFile: string; config: () => FleetConfig; store: Store; clock: Clock });
//     start(): void; stop(): Promise<void>; refresh(): Promise<EndpointView>; view(): EndpointView;
//   }
// It builds its views with discovery.buildViews, validates /status with status-types.parseStatus, and feeds
// swaps.SwapTracker (see those files' headers).
//
// Rules pinned here that DESIGN.md and the plan leave implicit:
//   Gate (7a's final review): before every read, the monitor calls readRouterKey(keyFile); on any failure
//     it makes no read at all (no HTTP request, so a malformed key never reaches ESA's Authorization header)
//     and health is { state: 'config_error', reason: <readRouterKey's reason>, message } at once (not after
//     down_after). The key file is read on every poll, so a key written later is used by the next poll with
//     no restart.
//   Polls: a /router poll reads status() and models() (so /v1/models rides the slow poll); a /status poll
//     reads serverStatus(). start() runs both polls at once, then a /router poll every router_poll_ms and a
//     /status poll every status_poll_ms (endpoints.json `monitor`; defaults 15000, 5000, down_after 2). A
//     poll kind does not start again while its previous read is still in flight. refresh() reads both kinds
//     at once and resolves with the view; it never rejects. A refresh() made while a poll kind's read is in
//     flight joins that read instead of starting a second one (the other kinds are read afresh). stop()
//     clears every timer at once (clock.pending is 0), is safe twice or before start(), and a read in flight at
//     stop() re-arms nothing when it settles; its promise resolves once that read has settled (never rejects).
//     The monitor uses only the injected Clock for time and timers.
//   Health: before the first poll, an in-memory placeholder { state: 'down', reason: 'unreachable' } and no
//     models; the placeholder is not an assessment and is never written. Failures are counted per read kind
//     (router = status(), status = serverStatus() with parseStatus, models = models()): a kind's failure
//     adds one to its own count and its success resets only its own count (a refresh() adds at most one per
//     kind). Health is down while any kind's count is >= down_after, with the reason of the latest failed
//     read of such a kind: RouterError with no status → 'unreachable'; RouterError with a status, or a body
//     parseStatus rejects → 'bad_response'. Otherwise, once any read has succeeded, it is up. So the first
//     success → up, and after an outage it is up once every kind that reached down_after has succeeded.
//     RouterAuthError → config_error 'auth' at once. Polling goes on at the normal cadence in every state
//     (never faster). A config_error lasts only while its cause does (7b implementation review): a key reason
//     ends once readRouterKey succeeds, and 'auth' ends at any read outcome that is not an auth error, so a
//     fixed key with the router unreachable goes down after down_after, not config_error. Any throw while
//     turning a read's body into state (a hostile body) is a 'bad_response' failure of that read kind, and a
//     body of any depth is stored and viewed without overflowing (status-types.ts keeps only what fleetd reads).
//   The first real assessment (up, down or config_error) always writes endpoint_state and emits 'health',
//     even when it equals the placeholder, so a start with the router down replaces a previous run's 'up'.
//   Each health transition: endpoint_state('llama-router') is set (state, reason, message), view().since =
//     clock.now(), and 'health' is emitted once with the new health. A poll that does not change the
//     health emits no 'health'.
//   Owner issue: entering config_error (key_missing, key_mode or auth) raises one issue for the account
//     with engineer: true, standalone_key 'router-key' (kind not pinned); its title or event text names the
//     key file and never contains the key file's contents. Staying in config_error adds no event; a new
//     reason within it (key_missing → auth) updates the same issue with one event. Returning to up resolves it. With no engineer account no issue is raised (and nothing throws). Health messages
//     never contain the key file's contents either.
//   View: observedAt = clock.now() at the last read; gpus = gpu_status of the latest successful read of
//     either kind; after a refresh() resolves, the last 'change' payload deep-equals view().
//   Observations: after a successful refresh, the store has observations of kinds 'router', 'status' and
//     'models' at clock.now() (per-read frequency not pinned). The 'status' body is compact: it keeps
//     `gpu_status` and `models` and drops `replicas` (per-slot stats). Polls prune observations older than
//     policy.json retention_days, the first poll always and then at most once an hour.
//   Swaps (G23 as ruled at the 7b test review): only /status reads feed the SwapTracker, one snapshot per
//     successful read: gpu_status, and each model in state 'ready' with its `gpus`. /router reads feed no
//     snapshot, so /router and /status disagreeing makes no swap. A swap that ends is emitted once as 'swap'.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RouterAuthError, RouterError, type RouterStatus, type ServerModel } from 'external-subagents/core';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { makeConfig, makePaths, withEnv } from './fixtures.ts';
import { RouterMonitor, type RouterReads } from '../../src/router/monitor.ts';
import { makeEngine } from '../../src/router/esa-config.ts';
import type { FleetConfig, ResolvedAccount } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';

const E = 'llama-router';
const FLASH = 'Qwen3.8-Flash-Next';
const Q27 = 'Qwen3.8-27B';
const KEY = 'sk-router-fleetd-7b-4c1e9a';
const DAY = 86_400_000;

const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'router');
function fixture(name: string): any {
  return JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
}
const OWNER_JSON = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'config', 'basic', 'accounts', 'owner.json'), 'utf8'));
const OWNER = { ...OWNER_JSON, name: 'owner' } as ResolvedAccount;

function routerBody(instances: Record<string, string>, gpu = 'ready'): RouterStatus {
  return { status: 'idle', gpu_status: { '0': gpu }, instances, num_gpus: 1, model_gpus: { [FLASH]: [0], [Q27]: [0] } } as RouterStatus;
}

/** status-basic with Flash-Next unloaded and the 27B ready on GPU 0 (the end of a swap). */
function status27Ready(): any {
  const b = fixture('status-basic.json');
  Object.assign(b.models[FLASH], { state: 'unloaded', gpus: [], ports: [], inflight: 0, recent: null });
  Object.assign(b.models[Q27], { state: 'ready', gpus: [0], ports: [8102] });
  b.replicas = [];
  return b;
}

function writeKey(file: string, contents: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
  fs.chmodSync(file, mode);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Stubbed router reads: counted, settable bodies and errors, optional holds; throwIfCalled for the gate. */
class StubReads {
  calls = { status: 0, serverStatus: 0, models: 0 };
  routerBody: unknown = routerBody({ '8101': FLASH });
  statusBody: unknown = fixture('status-basic.json');
  modelsBody: ServerModel[] = fixture('models.json').data;
  routerError: Error | null = null;
  statusError: Error | null = null;
  modelsError: Error | null = null;
  statusHold: Promise<void> | null = null;
  throwIfCalled = false;

  /** Every read fails with this error (null restores them). */
  failAll(err: Error | null): void {
    this.routerError = err;
    this.statusError = err;
    this.modelsError = err;
  }

  get total(): number {
    return this.calls.status + this.calls.serverStatus + this.calls.models;
  }

  reads: RouterReads = {
    status: async () => {
      this.calls.status++;
      if (this.throwIfCalled) throw new Error('the gate let status() through');
      if (this.routerError) throw this.routerError;
      return structuredClone(this.routerBody) as RouterStatus;
    },
    serverStatus: async () => {
      this.calls.serverStatus++;
      if (this.throwIfCalled) throw new Error('the gate let serverStatus() through');
      if (this.statusHold) await this.statusHold;
      if (this.statusError) throw this.statusError;
      return structuredClone(this.statusBody) as Record<string, unknown>;
    },
    models: async () => {
      this.calls.models++;
      if (this.throwIfCalled) throw new Error('the gate let models() through');
      if (this.modelsError) throw this.modelsError;
      return structuredClone(this.modelsBody);
    },
  } as RouterReads;
}

interface Rig {
  clock: FakeClock; store: Store; stub: StubReads; monitor: RouterMonitor; keyFile: string; cfg: FleetConfig;
  health: unknown[]; changes: unknown[]; swaps: any[];
}

/** A monitor over stubbed reads, a FakeClock, an in-memory store and a 0600 key file (unless key is null). */
function rig(opts: { key?: string | null; keyMode?: number; monitor?: Record<string, number> | null; owner?: boolean } = {}): Rig {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const keyFile = path.join(tmpDir(), 'config', 'router.key');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  if (opts.key !== null) writeKey(keyFile, opts.key ?? KEY, opts.keyMode ?? 0o600);
  const cfg = makeConfig();
  cfg.accounts = opts.owner === false ? new Map() : new Map([['owner', OWNER]]);
  if (opts.monitor === null) delete cfg.endpoints['llama-router'].monitor;
  else if (opts.monitor) cfg.endpoints['llama-router'].monitor = opts.monitor;
  const stub = new StubReads();
  const monitor = new RouterMonitor({ reads: stub.reads, keyFile, config: () => cfg, store, clock });
  const r: Rig = { clock, store, stub, monitor, keyFile, cfg, health: [], changes: [], swaps: [] };
  monitor.on('health', (h) => r.health.push(structuredClone(h)));
  monitor.on('change', (v) => r.changes.push(structuredClone(v)));
  monitor.on('swap', (s) => r.swaps.push(structuredClone(s)));
  after(() => {
    monitor.stop();
    store.close();
  });
  return r;
}

function keyIssues(store: Store) {
  return store.issues.open('owner').filter((i) => i.standalone_key === 'router-key');
}

function issueText(store: Store, id: number): string {
  const i = store.issues.get(id)!;
  return [i.title, ...store.issues.events(id).map((e) => e.text)].join('\n');
}

describe('monitor scheduling (FakeClock)', () => {
  it('start() polls both kinds at once', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);
    assert.deepEqual(r.stub.calls, { status: 1, serverStatus: 1, models: 1 });
  });

  it('/router (with /v1/models) every 15 s and /status every 5 s by the basic config', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(15_000);
    assert.deepEqual(r.stub.calls, { status: 2, serverStatus: 4, models: 2 });
    await r.clock.advanceAsync(15_000);
    assert.deepEqual(r.stub.calls, { status: 3, serverStatus: 7, models: 3 });
  });

  it('the intervals come from endpoints.json monitor', async () => {
    const r = rig({ monitor: { router_poll_ms: 1_000, status_poll_ms: 400, down_after: 2 } });
    r.monitor.start();
    await r.clock.advanceAsync(2_000);
    assert.deepEqual(r.stub.calls, { status: 3, serverStatus: 6, models: 3 });
  });

  it('with no monitor block the defaults are 15 s and 5 s (G23)', async () => {
    const r = rig({ monitor: null });
    r.monitor.start();
    await r.clock.advanceAsync(15_000);
    assert.deepEqual(r.stub.calls, { status: 2, serverStatus: 4, models: 2 });
  });

  it('a poll kind does not start again while its previous read is in flight', async () => {
    const r = rig();
    const hold = deferred();
    r.stub.statusHold = hold.promise;
    r.monitor.start();
    await r.clock.advanceAsync(20_000);
    assert.equal(r.stub.calls.serverStatus, 1);
    assert.equal(r.stub.calls.status, 2);             // the other kind keeps its cadence
    r.stub.statusHold = null;
    hold.resolve();
    await new Promise((res) => setImmediate(res));
    await r.clock.advanceAsync(5_000);
    assert.equal(r.stub.calls.serverStatus, 2);
  });

  it('refresh() reads both at once and resolves with the new view', async () => {
    const r = rig();
    const v1 = await r.monitor.refresh();
    assert.deepEqual(r.stub.calls, { status: 1, serverStatus: 1, models: 1 });
    assert.deepEqual(v1.health, { state: 'up' });
    assert.equal(v1.endpoint, E);
    assert.equal(v1.models[FLASH]!.resident, true);
    assert.equal(v1.observedAt, T0);
    assert.deepEqual(v1, r.monitor.view());
    assert.deepEqual(r.changes.at(-1), r.monitor.view());

    r.clock.advance(1_000);
    r.stub.routerBody = routerBody({ '8102': Q27 });
    r.stub.statusBody = status27Ready();
    const v2 = await r.monitor.refresh();
    assert.deepEqual(r.stub.calls, { status: 2, serverStatus: 2, models: 2 });
    assert.equal(v2.models[FLASH]!.resident, false);
    assert.equal(v2.models[Q27]!.resident, true);
    assert.equal(v2.models[Q27]!.state, 'ready');
    assert.equal(v2.observedAt, T0 + 1_000);
    assert.deepEqual(v2, r.monitor.view());
  });

  it('stop() leaves no timer and no further reads', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(15_000);
    r.monitor.stop();
    assert.equal(r.clock.pending, 0);
    const before = { ...r.stub.calls };
    await r.clock.advanceAsync(60_000);
    assert.deepEqual(r.stub.calls, before);
    assert.doesNotThrow(() => r.monitor.stop());
  });

  it('stop() before start() is a no-op', () => {
    const r = rig();
    assert.doesNotThrow(() => r.monitor.stop());
    assert.equal(r.clock.pending, 0);
  });

  it('refresh() joins a /status read already in flight (no second read); the other kinds are read afresh', async () => {
    const r = rig();
    const hold = deferred();
    r.stub.statusHold = hold.promise;
    r.monitor.start();
    await r.clock.advanceAsync(0);
    assert.deepEqual(r.stub.calls, { status: 1, serverStatus: 1, models: 1 });
    let settled = false;
    const p = r.monitor.refresh().then((v) => {
      settled = true;
      return v;
    });
    await new Promise((res) => setImmediate(res));
    assert.equal(r.stub.calls.serverStatus, 1, 'no second /status read');
    assert.equal(r.stub.calls.status, 2);
    assert.equal(r.stub.calls.models, 2);
    assert.equal(settled, false, 'refresh() waits for the joined read');
    r.stub.statusHold = null;
    hold.resolve();
    const v = await p;
    assert.equal(r.stub.calls.serverStatus, 1);
    assert.deepEqual(v.health, { state: 'up' });
    assert.equal(v.models[FLASH]!.state, 'ready');
  });

  it('a read in flight at stop() re-arms nothing when it settles', async () => {
    const r = rig();
    const hold = deferred();
    r.stub.statusHold = hold.promise;
    r.monitor.start();
    await r.clock.advanceAsync(0);
    r.monitor.stop();
    r.stub.statusHold = null;
    hold.resolve();
    for (let i = 0; i < 3; i++) await new Promise((res) => setImmediate(res));
    assert.equal(r.clock.pending, 0);
    const before = { ...r.stub.calls };
    await r.clock.advanceAsync(60_000);
    assert.deepEqual(r.stub.calls, before);
  });
});

describe('the key gate: no read without a good key file', () => {
  const cases: Array<{ name: string; key: string | null; mode?: number; reason: 'key_missing' | 'key_mode'; secret?: string }> = [
    { name: 'no key file', key: null, reason: 'key_missing' },
    { name: 'an empty key file', key: '  \n', reason: 'key_missing' },
    { name: 'a malformed key (spaces)', key: 'sk bad key with spaces\n', reason: 'key_missing', secret: 'sk bad key with spaces' },
    { name: 'a malformed key (a newline inside)', key: 'sk-line-one\nsk-line-two\n', reason: 'key_missing', secret: 'sk-line-one' },
    { name: 'a group-readable key file (0640)', key: KEY, mode: 0o640, reason: 'key_mode', secret: KEY },
    { name: 'an other-readable key file (0604)', key: KEY, mode: 0o604, reason: 'key_mode', secret: KEY },
  ];
  for (const c of cases) {
    it(`${c.name} → config_error ${c.reason}, no read, an owner issue naming the file`, async () => {
      const r = rig({ key: c.key, keyMode: c.mode });
      r.stub.throwIfCalled = true;
      const v = await r.monitor.refresh();
      r.monitor.start();
      await r.clock.advanceAsync(30_000);
      assert.equal(r.stub.total, 0, 'no router read may be made');
      assert.equal(v.health.state, 'config_error');
      assert.equal(v.health.state === 'config_error' && v.health.reason, c.reason);
      const msg = v.health.state === 'config_error' ? v.health.message : '';
      assert.ok(msg.includes(r.keyFile), `message names the key file: ${msg}`);
      if (c.secret) assert.equal(msg.includes(c.secret), false, 'message carries the key');
      const st = r.store.endpoints.state(E);
      assert.equal(st?.state, 'config_error');
      assert.equal(st?.reason, c.reason);
      const issues = keyIssues(r.store);
      assert.equal(issues.length, 1);
      const text = issueText(r.store, issues[0]!.id);
      assert.ok(text.includes(r.keyFile), `issue names the key file: ${text}`);
      if (c.secret) assert.equal(text.includes(c.secret), false, 'issue carries the key');
      assert.equal(r.store.issues.events(issues[0]!.id).length, 1, 'staying in config_error adds no event');
      assert.equal(r.health.length, 1, 'one transition, one health event');
    });
  }

  it('a key written later is used by the next poll, no restart; the issue resolves', async () => {
    const r = rig({ key: null });
    r.monitor.start();
    await r.clock.advanceAsync(0);
    assert.equal(r.stub.total, 0);
    assert.equal(r.monitor.view().health.state, 'config_error');
    writeKey(r.keyFile, KEY);
    await r.clock.advanceAsync(5_000);
    assert.ok(r.stub.calls.serverStatus >= 1);
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.equal(r.store.endpoints.state(E)?.state, 'up');
    assert.deepEqual(keyIssues(r.store), []);
    assert.deepEqual(r.health.map((h: any) => h.state), ['config_error', 'up']);
  });

  it('a key file made group-readable after a good start stops reads at the next poll', async () => {
    const r = rig();
    await r.monitor.refresh();
    const before = r.stub.total;
    fs.chmodSync(r.keyFile, 0o640);
    const v = await r.monitor.refresh();
    assert.equal(r.stub.total, before);
    assert.equal(v.health.state === 'config_error' && v.health.reason, 'key_mode');
  });

  it('with no engineer account, config_error is still set and no issue is raised', async () => {
    const r = rig({ key: null, owner: false });
    const v = await r.monitor.refresh();
    assert.equal(v.health.state, 'config_error');
    assert.deepEqual(r.store.issues.open(), []);
  });
});

describe('health', () => {
  it('before the first poll: down unreachable, no models', () => {
    const r = rig();
    const v = r.monitor.view();
    assert.equal(v.health.state, 'down');
    assert.equal(v.health.state === 'down' && v.health.reason, 'unreachable');
    assert.deepEqual(v.models, {});
    assert.equal(v.endpoint, E);
  });

  it('the first success → up, written to endpoint_state and emitted once', async () => {
    const r = rig();
    r.clock.advance(250);
    await r.monitor.refresh();
    await r.monitor.refresh();
    assert.deepEqual(r.health, [{ state: 'up' }]);
    const st = r.store.endpoints.state(E);
    assert.equal(st?.state, 'up');
    assert.equal(st?.reason, null);
    assert.equal(r.monitor.view().since, T0 + 250);
  });

  it('router unreachable → down after down_after (2) consecutive failed polls, up on the first success', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);
    assert.equal(r.monitor.view().health.state, 'up');
    r.stub.failAll(new RouterError('router unreachable at http://127.0.0.1:1: fetch failed'));
    await r.clock.advanceAsync(5_000);                 // /status poll 1 fails
    assert.equal(r.monitor.view().health.state, 'up');
    await r.clock.advanceAsync(5_000);                 // /status poll 2 fails
    const h = r.monitor.view().health;
    assert.equal(h.state, 'down');
    assert.equal(h.state === 'down' && h.reason, 'unreachable');
    assert.equal(r.monitor.view().since, T0 + 10_000);
    const st = r.store.endpoints.state(E);
    assert.equal(st?.state, 'down');
    assert.equal(st?.reason, 'unreachable');
    await r.clock.advanceAsync(4_000);
    r.stub.failAll(null);
    await r.clock.advanceAsync(1_000);                 // t = 15 s: both polls succeed
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.equal(r.monitor.view().since, T0 + 15_000);
    assert.deepEqual(r.health.map((x: any) => x.state), ['up', 'down', 'up']);
    assert.deepEqual(keyIssues(r.store), [], 'an outage is not a key issue');
  });

  it('a start with the router down replaces a previous run\'s up: the first assessment is written and emitted', async () => {
    const r = rig();
    r.store.endpoints.setState(E, 'up');               // the previous run's row
    r.stub.failAll(new RouterError('router unreachable at http://127.0.0.1:1: fetch failed'));
    r.monitor.start();
    await r.clock.advanceAsync(10_000);
    const st = r.store.endpoints.state(E);
    assert.equal(st?.state, 'down');
    assert.equal(st?.reason, 'unreachable');
    assert.deepEqual(r.health.map((h: any) => [h.state, h.reason]), [['down', 'unreachable']]);
  });

  it('failures count per read kind: a /router that always fails goes down while /status succeeds', async () => {
    const r = rig();
    r.stub.routerError = new RouterError('GET /router: 500', 500);
    r.monitor.start();
    await r.clock.advanceAsync(0);                     // t0: /router fails (1), /status succeeds
    assert.equal(r.monitor.view().health.state, 'up');
    await r.clock.advanceAsync(15_000);                // t15: /router fails (2); /status succeeded at 5, 10, 15
    const h = r.monitor.view().health;
    assert.equal(h.state, 'down');
    assert.equal(h.state === 'down' && h.reason, 'bad_response');
    await r.clock.advanceAsync(10_000);                // more /status successes do not bring it up
    assert.equal(r.monitor.view().health.state, 'down');
    r.stub.routerError = null;
    await r.clock.advanceAsync(5_000);                 // t30: /router succeeds
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.deepEqual(r.health.map((x: any) => x.state), ['up', 'down', 'up']);
  });

  it('failures count per read kind: /v1/models failing alone also goes down', async () => {
    const r = rig();
    r.stub.modelsError = new RouterError('router unreachable at http://127.0.0.1:1: fetch failed');
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'up');
    await r.monitor.refresh();
    const h = r.monitor.view().health;
    assert.equal(h.state === 'down' && h.reason, 'unreachable');
  });

  it('a success between failures resets the count', async () => {
    const r = rig();
    await r.monitor.refresh();
    r.stub.failAll(new RouterError('router unreachable'));
    await r.monitor.refresh();
    r.stub.failAll(null);
    await r.monitor.refresh();
    r.stub.failAll(new RouterError('router unreachable'));
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'up');
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'down');
  });

  it('down_after comes from endpoints.json monitor', async () => {
    const r = rig({ monitor: { router_poll_ms: 15_000, status_poll_ms: 5_000, down_after: 3 } });
    await r.monitor.refresh();
    r.stub.failAll(new RouterError('router unreachable'));
    await r.monitor.refresh();
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'up');
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'down');
  });

  it('a /status body parseStatus rejects → down bad_response after down_after', async () => {
    const r = rig();
    await r.monitor.refresh();
    r.stub.statusBody = { slots: { 'local-a': { busy: 0, total: 1 } }, queue_depth: 0 };
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'up');
    await r.monitor.refresh();
    const h = r.monitor.view().health;
    assert.equal(h.state === 'down' && h.reason, 'bad_response');
  });

  it('a non-200 from the router → down bad_response', async () => {
    const r = rig();
    await r.monitor.refresh();
    r.stub.statusError = new RouterError('GET /status: 500', 500);
    await r.monitor.refresh();
    await r.monitor.refresh();
    const h = r.monitor.view().health;
    assert.equal(h.state === 'down' && h.reason, 'bad_response');
  });

  it('a wrong key (RouterAuthError) → config_error auth at once, an owner issue naming the key file', async () => {
    const r = rig();
    r.stub.failAll(new RouterAuthError('router at http://127.0.0.1:11434 rejected the API key (401 invalid_api_key)', 401));
    const v = await r.monitor.refresh();
    assert.equal(v.health.state, 'config_error');
    assert.equal(v.health.state === 'config_error' && v.health.reason, 'auth');
    assert.equal(r.store.endpoints.state(E)?.reason, 'auth');
    const issues = keyIssues(r.store);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.account, 'owner');
    assert.ok(issueText(r.store, issues[0]!.id).includes(r.keyFile));
    assert.equal(issueText(r.store, issues[0]!.id).includes(KEY), false);
  });

  it('a wrong key is never retried faster than the poll', async () => {
    const r = rig();
    r.stub.failAll(new RouterAuthError('rejected the API key (401 invalid_api_key)', 401));
    r.monitor.start();
    await r.clock.advanceAsync(60_000);
    // The normal schedule over 0..60 s: /router (+ /v1/models) at 0, 15, 30, 45, 60; /status every 5 s.
    assert.deepEqual(r.stub.calls, { status: 5, serverStatus: 13, models: 5 });
    assert.equal(r.monitor.view().health.state, 'config_error');
    const issues = keyIssues(r.store);
    assert.equal(issues.length, 1);
    assert.equal(r.store.issues.events(issues[0]!.id).length, 1);
    assert.equal(r.health.length, 1);
  });

  it('config_error auth → up once the reads succeed; the issue resolves', async () => {
    const r = rig();
    r.stub.failAll(new RouterAuthError('rejected (401 invalid_api_key)', 401));
    await r.monitor.refresh();
    assert.equal(keyIssues(r.store).length, 1);
    r.stub.failAll(null);
    await r.monitor.refresh();
    assert.deepEqual(r.monitor.view().health, { state: 'up' });
    assert.deepEqual(keyIssues(r.store), []);
  });
});

describe('the view', () => {
  it('per-model views after a refresh (basic fixtures and config)', async () => {
    const r = rig();
    const v = await r.monitor.refresh();
    const f = v.models[FLASH]!;
    assert.equal(f.state, 'ready');
    assert.equal(f.slots, 4);
    assert.equal(f.maxParallel, 1);
    assert.equal(f.n_ctx, 131072);
    assert.ok(v.models['Qwen3.6-35B-A3B']!.limitError?.includes('not on the router'));
  });

  it('gpus: the gpu_status of the latest read of either kind ("loading" per GPU)', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);
    assert.deepEqual(r.monitor.view().gpus, { '0': 'ready' });
    r.stub.statusBody = fixture('status-loading.json');
    await r.clock.advanceAsync(5_000);                 // only a /status poll
    assert.deepEqual(r.monitor.view().gpus, { '0': 'loading' });
    assert.equal(r.monitor.view().models[Q27]!.state, 'loading');
  });
});

describe('observations', () => {
  it('a refresh keeps an observation of each read kind', async () => {
    const r = rig();
    r.clock.advance(777);
    await r.monitor.refresh();
    const obs = r.store.endpoints.observations(E);
    for (const kind of ['router', 'status', 'models']) {
      assert.ok(obs.some((o) => o.kind === kind && o.at === T0 + 777), `an observation of kind ${kind}`);
    }
    const st = obs.find((o) => o.kind === 'status')?.body as Record<string, unknown> | undefined;
    assert.ok(st && typeof st === 'object');
    assert.ok('models' in st && 'gpu_status' in st, 'the status body keeps models and gpu_status');
    assert.equal('replicas' in st, false, 'the status body drops replicas');
  });

  it('every poll prunes observations older than retention_days', async () => {
    const r = rig();
    r.clock.advance(40 * DAY);
    const now = r.clock.now();
    const ins = r.store.db.prepare('INSERT INTO observations (endpoint, at, kind, body) VALUES (?, ?, ?, ?)');
    ins.run(E, now - 31 * DAY, 'status', '{}');
    ins.run(E, now - 29 * DAY, 'status', '{"kept":true}');
    await r.monitor.refresh();
    const obs = r.store.endpoints.observations(E);
    assert.equal(obs.some((o) => o.at === now - 31 * DAY), false, 'the 31-day-old row is pruned');
    assert.ok(obs.some((o) => o.at === now - 29 * DAY), 'the 29-day-old row is kept');
  });
});

describe('swaps through the monitor', () => {
  it('resident A, a /status poll showing loading, then B ready → one swap emitted once', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);                     // t0: Flash-Next resident
    r.stub.statusBody = fixture('status-loading.json');
    await r.clock.advanceAsync(5_000);                 // t5: GPU loading
    r.stub.statusBody = status27Ready();
    r.stub.routerBody = routerBody({ '8102': Q27 });
    await r.clock.advanceAsync(5_000);                 // t10: 27B ready, GPU not loading
    await r.clock.advanceAsync(10_000);                // t15 /router agrees, t20 /status: nothing new
    assert.equal(r.swaps.length, 1);
    const s = r.swaps[0];
    assert.equal(s.model_left, FLASH);
    assert.equal(s.model_loaded, Q27);
    assert.equal(s.started_at, T0 + 5_000);
    assert.equal(s.ended_at, T0 + 10_000);
    assert.deepEqual(s.held, []);
    assert.deepEqual(s.waiting, []);
    assert.equal(r.store.endpoints.modelStats(Q27)?.load_ms_ewma, 5_000);
    assert.equal(s.gpu, '0');
  });

  it('/router and /status disagreeing over several polls makes no swap (only /status feeds the tracker)', async () => {
    const r = rig();
    r.stub.statusBody = fixture('status-basic.json');  // /status: Flash-Next ready on GPU 0 throughout
    r.stub.routerBody = routerBody({ '8102': Q27 });    // /router: the 27B
    r.monitor.start();
    for (let i = 0; i < 4; i++) {
      await r.clock.advanceAsync(15_000);
      r.stub.routerBody = routerBody(i % 2 === 0 ? { '8101': FLASH } : { '8102': Q27 });
    }
    assert.equal(r.stub.calls.status, 5);
    assert.equal(r.swaps.length, 0);
    assert.equal((r.store.db.prepare('SELECT COUNT(*) AS n FROM swaps').get() as { n: number }).n, 0);
  });

  it('two GPUs: a swap on GPU 0 while GPU 1 (the iGPU) keeps its model → one row, gpu "0"', async () => {
    const r = rig();
    const withIgpu = (b: any, gpu0: string) => {
      b.gpu_status = { '0': gpu0, '1': 'ready' };
      b.num_gpus = 2;
      b.models.tiny = { state: 'ready', engine: 'llama-server', gpus: [1], ports: [8201], inflight: 0, slots: 1, queued: 0, idle_s: 0, leases: [], recent: null, footprint: {} };
      return b;
    };
    r.stub.statusBody = withIgpu(fixture('status-basic.json'), 'ready');
    r.monitor.start();
    await r.clock.advanceAsync(0);
    r.stub.statusBody = withIgpu(fixture('status-loading.json'), 'loading');
    await r.clock.advanceAsync(5_000);
    r.stub.statusBody = withIgpu(status27Ready(), 'ready');
    await r.clock.advanceAsync(10_000);
    assert.equal(r.swaps.length, 1);
    assert.equal(r.swaps[0].gpu, '0');
    assert.equal(r.swaps[0].model_left, FLASH);
    assert.equal(r.swaps[0].model_loaded, Q27);
  });
});

describe('swaps through the monitor: missed /status polls (0c re-review)', () => {
  // A /status poll that yields no snapshot (key gate, read or body failure) is reported to the tracker
  // (SwapTracker.missedPoll); a swap that spanned one takes no load_ms_ewma sample (swaps.test.ts header).
  // The other read kinds failing does not cost a sample: the tracker saw the whole swap.
  it('key missing for 60 s mid-swap, then restored: the swap ends but takes no sample', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);                     // t0: Flash-Next resident
    r.stub.statusBody = fixture('status-loading.json');
    await r.clock.advanceAsync(5_000);                 // t5: the row opens
    fs.rmSync(r.keyFile);
    await r.clock.advanceAsync(60_000);                // t10..t65: the gate stops every read
    assert.equal(r.monitor.view().health.state, 'config_error');
    writeKey(r.keyFile, KEY);
    r.stub.statusBody = status27Ready();
    r.stub.routerBody = routerBody({ '8102': Q27 });
    await r.clock.advanceAsync(10_000);                // t75: /router and /status due on the same tick
    assert.equal(r.monitor.view().health.state, 'up');
    assert.equal(r.swaps.length, 1);
    assert.equal(r.swaps[0].model_loaded, Q27);
    const st = r.store.endpoints.modelStats(Q27);
    assert.ok(st === undefined || st.load_ms_ewma === null, `load_ms_ewma ${st?.load_ms_ewma}`);
  });

  it('a /status read failing mid-swap: the swap ends but takes no sample', async () => {
    const r = rig();
    r.monitor.start();
    await r.clock.advanceAsync(0);
    r.stub.statusBody = fixture('status-loading.json');
    await r.clock.advanceAsync(5_000);
    r.stub.statusError = new RouterError('router unreachable at http://127.0.0.1:1: fetch failed');
    await r.clock.advanceAsync(5_000);                 // t10: missed
    r.stub.statusError = null;
    r.stub.statusBody = status27Ready();
    await r.clock.advanceAsync(5_000);                 // t15: ends
    assert.equal(r.swaps.length, 1);
    const st = r.store.endpoints.modelStats(Q27);
    assert.ok(st === undefined || st.load_ms_ewma === null, `load_ms_ewma ${st?.load_ms_ewma}`);
  });

  it('only /v1/models failing (health down): a swap seen whole by /status keeps its sample', async () => {
    const r = rig();
    r.stub.modelsError = new RouterError('router unreachable at http://127.0.0.1:1: fetch failed');
    r.monitor.start();
    await r.clock.advanceAsync(15_000);                // models failed at t0 and t15: down
    assert.equal(r.monitor.view().health.state, 'down');
    r.stub.statusBody = fixture('status-loading.json');
    await r.clock.advanceAsync(5_000);                 // t20: the row opens
    r.stub.statusBody = status27Ready();
    await r.clock.advanceAsync(5_000);                 // t25: ends
    assert.equal(r.monitor.view().health.state, 'down');
    assert.equal(r.swaps.length, 1);
    assert.equal(r.store.endpoints.modelStats(Q27)?.load_ms_ewma, 5_000);
  });
});

describe('7b implementation review', () => {
  function deep(n: number): unknown {
    let d: unknown = { leaf: 1 };
    for (let i = 0; i < n; i++) d = { d };
    return d;
  }

  it('deeply nested bodies of every kind: up, an observation of each kind, a view that clones', async () => {
    const r = rig();
    const st = fixture('status-basic.json');
    st.extra = deep(200_000);
    st.models[FLASH].footprint = deep(200_000);
    st.models[FLASH].leases = [{ holder: 'esa', id: 'l-1', nested: deep(200_000) }];
    const rb = { ...routerBody({ '8101': FLASH }), extra: deep(200_000), models: { [FLASH]: { slots: 4, deep: deep(200_000) } } };
    const md = fixture('models.json').data;
    md[0].architecture.deep = deep(200_000);
    r.stub.reads.serverStatus = async () => st;
    r.stub.reads.status = async () => rb as unknown as RouterStatus;
    r.stub.reads.models = async () => md;
    const v = await r.monitor.refresh();
    assert.deepEqual(v.health, { state: 'up' });
    assert.doesNotThrow(() => structuredClone(v));
    assert.deepEqual(v.models[FLASH]!.leases, [{ holder: 'esa', id: 'l-1' }]);
    const kinds = new Set(r.store.endpoints.observations(E).map((o) => o.kind));
    assert.deepEqual([...kinds].sort(), ['models', 'router', 'status']);
    assert.deepEqual(r.changes.at(-1), r.monitor.view());
  });

  it('a body that throws while it is read → bad_response for that kind, down after down_after', async () => {
    const r = rig();
    await r.monitor.refresh();
    const hostile = { status: 'idle', get gpu_status(): never { throw new Error('getter exploded'); }, instances: {} };
    r.stub.reads.status = async () => hostile as unknown as RouterStatus;
    await r.monitor.refresh();
    assert.equal(r.monitor.view().health.state, 'up');
    const h = (await r.monitor.refresh()).health;
    assert.equal(h.state, 'down');
    assert.equal(h.state === 'down' && h.reason, 'bad_response');
  });

  it('config_error auth ends when the reads fail otherwise: a fixed key with the router unreachable goes down', async () => {
    const r = rig();
    r.stub.failAll(new RouterAuthError('rejected (401 invalid_api_key)', 401));
    assert.equal((await r.monitor.refresh()).health.state, 'config_error');
    r.stub.failAll(new RouterError('router unreachable'));
    await r.monitor.refresh();
    const h = (await r.monitor.refresh()).health;
    assert.equal(h.state, 'down');
    assert.equal(h.state === 'down' && h.reason, 'unreachable');
    assert.equal(r.store.endpoints.state(E)?.state, 'down');
  });

  it('config_error key_missing ends once the key file reads: a key written with the router unreachable goes down', async () => {
    const r = rig({ key: null });
    assert.equal((await r.monitor.refresh()).health.state, 'config_error');
    writeKey(r.keyFile, KEY);
    r.stub.failAll(new RouterError('router unreachable'));
    await r.monitor.refresh();
    const h = (await r.monitor.refresh()).health;
    assert.equal(h.state === 'down' && h.reason, 'unreachable');
    assert.deepEqual(r.health.map((x: any) => [x.state, x.reason]), [['config_error', 'key_missing'], ['down', 'unreachable']]);
  });

  it('key_missing → auth updates the same issue with one event naming the file, never the key', async () => {
    const r = rig({ key: null });
    await r.monitor.refresh();
    const [first] = keyIssues(r.store);
    assert.ok(first);
    assert.equal(r.store.issues.events(first.id).length, 1);
    writeKey(r.keyFile, KEY);
    r.stub.failAll(new RouterAuthError('rejected (401 invalid_api_key)', 401));
    await r.monitor.refresh();
    await r.monitor.refresh();
    const issues = keyIssues(r.store);
    assert.deepEqual(issues.map((i) => i.id), [first.id]);
    const events = r.store.issues.events(first.id);
    assert.equal(events.length, 2);
    assert.ok(events[1]!.text.includes(r.keyFile));
    assert.ok(events[1]!.text.includes('rejected'));
    assert.equal(issueText(r.store, first.id).includes(KEY), false);
    assert.deepEqual(r.health.map((x: any) => x.reason), ['key_missing', 'auth']);
  });

  it('stop() resolves only once a read in flight has settled', async () => {
    const r = rig();
    const hold = deferred();
    r.stub.statusHold = hold.promise;
    r.monitor.start();
    await r.clock.advanceAsync(0);
    let done = false;
    const p = r.monitor.stop().then(() => (done = true));
    assert.equal(r.clock.pending, 0);
    await new Promise((res) => setImmediate(res));
    assert.equal(done, false, 'stop() waits for the /status read');
    r.stub.statusHold = null;
    hold.resolve();
    await p;
    assert.equal(done, true);
    assert.equal(r.clock.pending, 0);
  });

  it('observations are pruned at most once an hour', async () => {
    const r = rig();
    r.clock.advance(40 * DAY);
    await r.monitor.refresh();                         // the first poll prunes
    const ins = r.store.db.prepare('INSERT INTO observations (endpoint, at, kind, body) VALUES (?, ?, ?, ?)');
    const old = r.clock.now() - 31 * DAY;
    ins.run(E, old, 'status', '{}');
    r.clock.advance(30 * 60_000);
    await r.monitor.refresh();
    assert.ok(r.store.endpoints.observations(E).some((o) => o.at === old), 'kept within the hour');
    r.clock.advance(31 * 60_000);
    await r.monitor.refresh();
    assert.equal(r.store.endpoints.observations(E).some((o) => o.at === old), false, 'pruned after the hour');
  });
});

// ---- end to end: makeEngine(...).router against ESA's FakeRouter behind RouterFake

interface E2E { fake: RouterFake; monitor: RouterMonitor; store: Store; keyFile: string; clock: FakeClock }

async function e2e(opts: { key?: string | null; keyMode?: number } = {}): Promise<E2E> {
  const fake = new RouterFake();
  fake.router.apiKey = KEY;
  fake.router.models = [
    { id: 'local-a', context_length: 100_000 },
    { id: 'local-b', context_length: 32_768 },
  ];
  fake.router.resident = 'local-a';
  await fake.start();
  const root = tmpDir();
  const paths = makePaths(path.join(root, 'state'), path.join(root, 'config'), path.join(root, 'run', 'fleetd.sock'));
  fs.mkdirSync(paths.configDir, { recursive: true });
  if (opts.key !== null) writeKey(paths.routerKey, opts.key ?? KEY, opts.keyMode ?? 0o600);
  const cfg = makeConfig({
    baseUrl: fake.url,
    esaProfiles: { a: { model: 'local-a' }, b: { model: 'local-b' }, z: { model: 'local-z' } },
  });
  cfg.endpoints['llama-router'].models = {};
  cfg.accounts = new Map([['owner', OWNER]]);
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const engine = makeEngine(cfg, paths);
  const monitor = new RouterMonitor({ reads: engine.router, keyFile: paths.routerKey, config: () => cfg, store, clock });
  after(async () => {
    monitor.stop();
    store.close();
    await fake.stop();
  });
  return { fake, monitor, store, keyFile: paths.routerKey, clock };
}

/** A /status body in the real shape with the given per-model entries. */
function realStatus(models: Record<string, Record<string, unknown>>): Record<string, unknown> {
  const full: Record<string, unknown> = {};
  for (const [id, m] of Object.entries(models)) {
    full[id] = { state: 'unloaded', engine: 'llama-server', gpus: [], ports: [], inflight: 0, slots: 1, queued: 0, idle_s: 0, leases: [], recent: null, footprint: {}, ...m };
  }
  return {
    status: 'ok', lifecycle: 'running', gpu_status: { '0': 'ready' }, num_gpus: 1, queue: { depth: 0 },
    models: full, lease_queue: [], footprint: {}, replicas: [], time: '2026-10-20T00:00:00Z',
  };
}

const env = (home: string) => ({ HOME: home, XDG_CONFIG_HOME: undefined, ESA_ROUTER_API_KEY: undefined });

describe('end to end through makeEngine(...).router and RouterFake (FakeRouter apiKey set)', () => {
  it('discovery, residency and a null slots on /status', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e();
      t.fake.status = realStatus({
        'local-a': { state: 'ready', gpus: [0], ports: [30000], inflight: 1, slots: null },
        'local-b': { state: 'unloaded', slots: 2 },
      });
      const v = await t.monitor.refresh();
      assert.deepEqual(v.health, { state: 'up' });
      const a = v.models['local-a']!;
      assert.equal(a.resident, true);
      assert.equal(a.state, 'ready');
      assert.equal(a.n_ctx, 100_000);
      assert.equal(a.slots, null);
      assert.equal(a.maxParallel, null);
      assert.ok(a.limitError?.includes('set max_parallel in endpoints.json for local-a'));
      const b = v.models['local-b']!;
      assert.equal(b.resident, false);
      assert.equal(b.n_ctx, 32_768);
      assert.equal(b.maxParallel, 1);
      assert.ok(v.models['local-z']!.limitError?.includes('not on the router'));
      const paths = new Set(t.fake.credentials.map((c) => c.path));
      for (const p of ['/router', '/status', '/v1/models']) assert.ok(paths.has(p), `GET ${p} was made`);
      for (const c of t.fake.credentials) assert.equal(c.authorization, `Bearer ${KEY}`, `${c.path} carried the file's key`);
    });
  });

  it('FakeRouter\'s own /router models (modelFacts) with slots null are read', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e();
      t.fake.status = realStatus({});
      t.fake.router.modelFacts = { 'local-a': { slots: 3 }, 'local-b': { slots: null as unknown as number } };
      const v = await t.monitor.refresh();
      assert.deepEqual(v.health, { state: 'up' });
      assert.equal(v.models['local-a']!.slots, 3);
      assert.equal(v.models['local-a']!.maxParallel, 2);
      assert.equal(v.models['local-b']!.slots, null);
      assert.equal(v.models['local-b']!.maxParallel, null);
      assert.ok(v.models['local-b']!.limitError?.includes('set max_parallel in endpoints.json for local-b'));
    });
  });

  it('router.key missing → config_error key_missing, no HTTP request; written later → up with no restart', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e({ key: null });
      const v = await t.monitor.refresh();
      assert.equal(v.health.state === 'config_error' && v.health.reason, 'key_missing');
      assert.equal(t.fake.credentials.length, 0, 'no HTTP request');
      const issues = keyIssues(t.store);
      assert.equal(issues.length, 1);
      assert.ok(issueText(t.store, issues[0]!.id).includes(t.keyFile));
      writeKey(t.keyFile, KEY);
      const up = await t.monitor.refresh();
      assert.deepEqual(up.health, { state: 'up' });
      assert.ok(t.fake.credentials.length > 0);
      for (const c of t.fake.credentials) assert.equal(c.authorization, `Bearer ${KEY}`);
    });
  });

  it('a malformed key file → no HTTP request (the key never reaches a header)', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e({ key: 'sk bad\tkey\n' });
      const v = await t.monitor.refresh();
      assert.equal(v.health.state === 'config_error' && v.health.reason, 'key_missing');
      assert.equal(t.fake.credentials.length, 0, 'no HTTP request');
    });
  });

  it('a group-readable key file → config_error key_mode, no HTTP request', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e({ keyMode: 0o640 });
      const v = await t.monitor.refresh();
      assert.equal(v.health.state === 'config_error' && v.health.reason, 'key_mode');
      assert.equal(t.fake.credentials.length, 0, 'no HTTP request');
    });
  });

  it('a wrong key → config_error auth, an owner issue naming the key file, the key in neither', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const wrong = 'sk-wrong-key-55aa01';
      const t = await e2e({ key: wrong });
      const v = await t.monitor.refresh();
      assert.equal(v.health.state === 'config_error' && v.health.reason, 'auth');
      assert.equal(v.health.state === 'config_error' && v.health.message.includes(wrong), false);
      assert.ok(t.fake.credentials.length > 0);
      assert.ok(t.fake.credentials.every((c) => c.authorization === `Bearer ${wrong}`));
      const issues = keyIssues(t.store);
      assert.equal(issues.length, 1);
      const text = issueText(t.store, issues[0]!.id);
      assert.ok(text.includes(t.keyFile));
      assert.equal(text.includes(wrong), false);
    });
  });

  it('router unreachable → down after 2 failed polls, up on the first success (same URL)', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e();
      assert.deepEqual((await t.monitor.refresh()).health, { state: 'up' });
      t.fake.unreachable = true;
      assert.equal((await t.monitor.refresh()).health.state, 'up');
      const down = (await t.monitor.refresh()).health;
      assert.equal(down.state === 'down' && down.reason, 'unreachable');
      t.fake.unreachable = false;
      assert.deepEqual((await t.monitor.refresh()).health, { state: 'up' });
      assert.equal(t.store.endpoints.state(E)?.state, 'up');
    });
  });

  it('router stopped → down unreachable after 2 failed polls', async () => {
    await withEnv(env(tmpDir('fleetd-home-')), async () => {
      const t = await e2e();
      await t.monitor.refresh();
      await t.fake.stop();
      await t.monitor.refresh();
      const h = (await t.monitor.refresh()).health;
      assert.equal(h.state === 'down' && h.reason, 'unreachable');
      assert.equal(t.store.endpoints.state(E)?.reason, 'unreachable');
    });
  });
});
