// Sub-item 5b, integration: the event recorder, R9, R12 and R16 against the real ESA engine, real pi and ESA's
// FakeRouter (behind fleetd's RouterFake front), in a real 2b card worktree (STEP-2-PLAN §3 5b "R9, R12, R16 are
// asserted end to end in the integration file"; DESIGN §2a X1, X2, X11, R7, R9, R12, R16; §5 Conversation id; §8).
// The seam and the rules are in the header of test/esa/events.test.ts (S, T, L, A); this file checks them where the
// unit tests' fake ESA could be wrong. The world is test/integration/esa-backend.int.test.ts's (1c), repeated here
// so that file stays 1c's.
//
// Run by the orchestrator: `npm run test:int` from fleetd/. Rows that start a job skip with the reason when pi is
// missing (a local-model job's sandbox has no pi); FLEET_PI_BIN optionally names the binary. The sandbox is off,
// retries off; nothing reaches llama-router.
//
// Pinned here:
//   V1 (R9) The engine's router reads (`router.status()` → GET /router, `serverStatus()` → GET /status) carry the
//      key from paths.routerKey (buildEsaConfig's api_key_cmd), with ESA_ROUTER_API_KEY unset; every request either
//      server saw carried it. Needs no pi.
//   V2 (X2, X11, G184, R7) A read then a handoff: a sessions row with ESA's conversation id, ended by the job's end;
//      the read's tool_calls row (the gate's) carries ESA's call_id, its result, is_error false and the session; a
//      ledger request row per model_request (purpose worker, [started_at, + duration_ms]) and a tool row for the read
//      (call_id, duration_ms); activeMs is exactly the sum of those durations; no span open after the ending.
//   V3 (R12) A grey call held on an ask past policy.park_after_ms (300 ms here) is a park span; cancelling the job
//      fires the hook's signal: the ask is withdrawn, the task no longer needs-approval, the park span closed. Seen
//      against ESA 0475dfa with a prototype: the cancel's terminal snapshot arrives before policy_withdrawn, which
//      the backend then drops (the attempt has ended), so the span closes by end() (closed_by 'end'; G217); either
//      close is accepted.
//   V4 (R16) A `.esa/config.json` in the worktree changes nothing: it sets a key outside ESA's PROJECT_KEYS, which
//      an engine with project_config true refuses (the control: configFor(worktree) rejects), and fleetd's engine
//      (project_config false) runs the job to its handoff on the profile's own model.
//
// Left open: a spill end to end (it needs ESA's spill rule to fire on FakeRouter's usage numbers; A1 is pinned
// with the fake engine); a relay end to end (S1's second row; ESA's own tests relay).

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Engine, type Config, type JobEvent } from 'external-subagents/core';
import { EsaBackend } from '../../src/esa/backend.ts';
import { ResyncWatcher } from '../../src/runners/bootstrap/resync.ts';
import type { LaunchSpec, WorkerEvent } from '../../src/backends/types.ts';
import { LeasePool } from '../../src/esa/leases.ts';
import { buildEsaConfig } from '../../src/router/esa-config.ts';
import { GitWorktrees } from '../../src/git/worktrees.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths } from '../../src/daemon/paths.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { RouterMonitor } from '../../src/router/monitor.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { LedgerRepo, type LedgerRow } from '../../src/store/ledger.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { copyBasic } from '../helpers/config-tree.ts';
import { fleetClone } from '../helpers/git-repo.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { treeHashStub } from '../helpers/tree-hash.ts';
import { cardAt, latest, setup } from '../templates/harness-4d.ts';
import { FakeMonitor, MODEL, SpyGate } from '../esa/backend-rig.ts';

const KEY = ['local', 'afward', 'scratch'];
const FILE = 'src/a.ts';
const GREY = { command: 'npm publish' };   // grey for the basic implementer type

function piSkip(): string | false {
  const bin = process.env.FLEET_PI_BIN;
  if (bin) {
    try { fs.accessSync(bin, fs.constants.X_OK); return false; } catch { return `FLEET_PI_BIN=${bin} is not an executable file`; }
  }
  const cur = path.join(os.homedir(), '.pi', 'agent', 'install', 'current-version');
  return fs.existsSync(cur) ? false : `pi is not installed (no ${cur}; set FLEET_PI_BIN to a pi binary)`;
}
const SKIP = piSkip();
if (SKIP) process.stdout.write(`SKIP esa-events (rows that start a job): ${SKIP}\n`);

const fronts = new Set<RouterFake>();
const engines = new Set<Engine>();
const pools = new Set<LeasePool>();
after(async () => {
  for (const l of pools) await l.close();
  for (const e of engines) await e.shutdown();
  for (const f of fronts) await f.stop();
});

async function waitFor(what: string, ms: number, ok: () => boolean, why: () => string = () => ''): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${why()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function world(o: { parkAfterMs?: number; implementer?: boolean; onWorker?: (e: WorkerEvent) => void } = {}) {
  const front = new RouterFake();
  fronts.add(front);
  const key = crypto.randomBytes(16).toString('hex');
  front.router.apiKey = key;
  front.router.models = [{ id: MODEL, context_length: 100_000 }];
  front.router.resident = MODEL;
  await front.start();

  const root = fs.realpathSync(tmpDir('fleetd-esa-events-int-'));
  const configDir = copyBasic(path.join(root, 'config'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir, socket: path.join(root, 'run', 'fleetd.sock') });
  fs.writeFileSync(p.routerKey, key, { mode: 0o600 });
  ensureGitconfig(p);
  fleetClone(path.join(p.projects, ...KEY), path.join(root, 'src'), { files: { 'README.md': '# scratch\n', [FILE]: 'one\ntwo\nthree\n' } });

  const h = setup();
  h.cfg.endpoints['llama-router'].base_url = `${front.url}/v1`;
  delete process.env.ESA_ROUTER_API_KEY;
  const config: Config = buildEsaConfig(h.cfg, p);
  config.sandbox.enabled = false;
  config.pi.settings = { ...(config.pi.settings ?? {}), retry: { enabled: false } };
  if (o.parkAfterMs !== undefined) config.policy.park_after_ms = o.parkAfterMs;
  if (process.env.FLEET_PI_BIN) config.pi.bin = process.env.FLEET_PI_BIN;
  assert.equal(config.router.url, front.url);
  const esa = new Engine({ config, project_config: false, requester: 'fleetd' });
  engines.add(esa);
  const events: JobEvent[] = [];
  esa.on('event', (e) => events.push(e));

  const cardRoot = await cardAt(h, 'tests');
  const wt = await new GitWorktrees({ paths: p, store: h.store, config: () => h.cfg }).ensureCard(cardRoot);
  const task = latest(h.store, cardRoot, 'tests');
  const att = h.store.attempts.byTask(task.id).at(-1)!;
  const artifactDir = path.join(p.tasks, String(task.id), 'artifacts');
  const exchangeDir = path.join(p.tasks, String(task.id), 'exchange', `${att.n}-1`);
  for (const d of [artifactDir, exchangeDir]) fs.mkdirSync(d, { recursive: true });

  const handled: EngineEvent[] = [];
  const handle = h.engine.handle.bind(h.engine);
  h.engine.handle = async (ev: EngineEvent): Promise<void> => { handled.push(structuredClone(ev)); await handle(ev); };
  const gate = new SpyGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: createCitationValidator(),
    tree: () => fsTreeView(wt.worktree, 'rev1'),
  });
  const pool = new LeasePool({ esa, clock: h.clock });
  pools.add(pool);
  const worker: WorkerEvent[] = [];
  const backend = new EsaBackend({
    esa, leases: pool, gate, engine: h.engine, store: h.store, monitor: new FakeMonitor() as unknown as RouterMonitor,
    config: () => h.cfg, paths: p, clock: h.clock, emit: (e: WorkerEvent) => { worker.push(e); o.onWorker?.(e); }, ...treeHashStub(),
  });
  const base = h.cfg.agents.get(o.implementer ? 'implementer' : 'test-writer')!;
  const type = o.implementer ? { ...base, profile: 'flash' } : base;
  const spec: LaunchSpec = {
    task, attemptId: att.id, attemptN: att.n, type, account: 'owner', worktree: wt.worktree, gitDir: wt.gitDir,
    artifactDir, exchangeDir, firstTurn: `Read ${FILE}, then hand off.`, replacement: false,
  };
  const why = () => `\nESA jobs: ${JSON.stringify(esa.list().map((j) => ({ id: j.id, state: j.state, error: j.error })))}`;
  return { front, key, p, h, config, esa, events, wt, task, att, handled, gate, backend, spec, why, worker, ledger: new LedgerRepo(h.store) };
}

const HANDOFF = {
  outcome: 'done', summary: `Read ${FILE}.`, citations: [{ header: 'the file read', citations: [{ path: FILE, lines: [[1, 2]] }] }],
};
const readThenHandoff = (_req: unknown, n: number) => (n === 0
  ? { tools: [{ name: 'read', arguments: { path: FILE } }] }
  : { tools: [{ name: 'fleet_handoff', arguments: HANDOFF }] });

describe('the recorder, R9, R12, R16 with real ESA', () => {
  it('V1 (R9): the engine\'s router reads carry the key from the key file', { timeout: 30_000 }, async () => {
    const w = await world();
    await w.esa.router.status();
    await w.esa.router.serverStatus();
    const reads = w.front.credentials.filter((c) => c.path === '/router' || c.path === '/status');
    assert.deepEqual([...new Set(reads.map((c) => c.path))].sort(), ['/router', '/status']);
    for (const c of w.front.credentials) {
      assert.ok(c.authorization === `Bearer ${w.key}` || c.xApiKey === w.key, `${c.method} ${c.path} carried the file's key`);
    }
  });

  it('V2: sessions, the gate\'s rows filled by call id, the ledger and activeMs from a real job', { skip: SKIP, timeout: 180_000 }, async () => {
    const w = await world();
    w.front.router.script = readThenHandoff;
    const handle = await w.backend.launch(w.spec);
    await waitFor('the handoff', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), w.why);
    await waitFor('the handle to end', 10_000, () => handle.state() === 'ended');

    const start = w.events.find((e) => e.type === 'session_start');
    const s = w.h.store.attempts.sessions(w.att.id);
    assert.deepEqual(s.map((x) => [x.esa_job, x.conversation_id]), [[handle.jobId, start?.type === 'session_start' ? start.conversation_id : 'none']]);
    assert.notEqual(s[0]!.ended_at, null);

    const readCall = w.events.find((e) => e.type === 'tool_call' && e.tool === 'read');
    const readResult = w.events.find((e) => e.type === 'tool_result' && e.tool === 'read');
    assert.ok(readCall?.type === 'tool_call' && readResult?.type === 'tool_result');
    const ids = (w.h.store.db.prepare('SELECT call_id FROM tool_calls WHERE attempt = ? ORDER BY seq').all(w.att.id) as { call_id: string }[]).map((x) => x.call_id);
    const rows = w.h.store.attempts.toolCalls(w.att.id);
    const row = rows[ids.indexOf(readCall.call_id)];
    assert.ok(row, 'the read\'s row carries ESA\'s call_id');
    assert.deepEqual([row.verdict, row.is_error, row.session, row.ended_at], ['allow', false, s[0]!.id, Date.parse(readResult.at)]);
    assert.deepEqual(row.result, readResult.result);

    const reqs = w.events.filter((e) => e.type === 'model_request');
    const ledgerReqs = w.ledger.forAttempt(w.att.id, ['request']);
    assert.equal(ledgerReqs.length, reqs.length);
    for (const [i, e] of reqs.entries()) {
      if (e.type !== 'model_request') continue;
      const start = Date.parse(e.started_at);
      assert.deepEqual([ledgerReqs[i]!.started_at, ledgerReqs[i]!.ended_at, ledgerReqs[i]!.detail.purpose], [start, start + e.duration_ms, e.purpose]);
    }
    const tools = w.ledger.forAttempt(w.att.id, ['tool']);
    assert.ok(tools.some((x: LedgerRow) => x.call_id === readCall.call_id && x.ended_at === Date.parse(readResult.at)));
    const sum = reqs.reduce((a, e) => a + (e.type === 'model_request' ? e.duration_ms : 0), 0)
      + w.events.reduce((a, e) => a + (e.type === 'tool_result' ? e.duration_ms ?? 0 : 0), 0);
    assert.equal(w.ledger.activeMs(w.att.id), sum);
    assert.ok(w.ledger.forAttempt(w.att.id).every((x: LedgerRow) => x.ended_at !== null), 'nothing open after the ending');
  });

  it('V3 (R12): a parked grey call, then a cancel: the ask withdrawn, the task unparked, the park span closed', { skip: SKIP, timeout: 180_000 }, async () => {
    const w = await world({ parkAfterMs: 300, implementer: true });
    w.front.router.script = (_req: unknown, n: number) => (n === 0
      ? { tools: [{ name: 'bash', arguments: GREY }] }
      : { text: 'Waiting.' });
    const handle = await w.backend.launch(w.spec);
    await waitFor('the ask', 150_000, () => w.h.store.asks.pending().some((a) => a.task === w.task.id), w.why);
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'needs-approval');
    await waitFor('policy_parked', 10_000, () => w.events.some((e) => e.type === 'policy_parked'), w.why);
    const ask = w.h.store.asks.pending().find((a) => a.task === w.task.id)!;
    await handle.cancel();
    await waitFor('the ask withdrawn', 15_000, () => w.h.store.asks.get(ask.id)?.state === 'withdrawn', w.why);
    await waitFor('the handle to end', 15_000, () => handle.state() === 'ended');
    assert.notEqual(w.h.store.tasks.get(w.task.id)?.state, 'needs-approval');
    const parked = w.events.find((e) => e.type === 'policy_parked');
    const parks = w.ledger.forAttempt(w.att.id, ['park']);
    assert.equal(parks.length, 1);
    assert.equal(parks[0]!.call_id, parked?.type === 'policy_parked' ? parked.call_id : 'none');
    assert.notEqual(parks[0]!.ended_at, null);
    assert.ok(parks[0]!.detail.outcome === 'withdrawn' || parks[0]!.detail.closed_by === 'end', JSON.stringify(parks[0]!.detail));
  });

  it('V5 (G422): a worker\'s write to a bootstrap input holds the job, resyncs, tells the worker, and releases it', { skip: SKIP, timeout: 180_000 }, async () => {
    let watcher: ResyncWatcher | undefined;
    const w = await world({ implementer: true, onWorker: (e) => watcher?.feed(e) });
    const calls: { root: number; task: number }[] = [];
    watcher = new ResyncWatcher({
      bootstrap: {
        inputs: () => ['package.json'],
        resync: async (o) => { calls.push(o); return { ok: false, reason: 'an install script needs approval', ask: 7, pending: true, reports: [] }; },
      },
      worktree: () => w.wt.worktree,
    });
    const seen: string[] = [];
    w.front.router.script = (req: unknown, n: number) => {
      seen.push(JSON.stringify(req));
      if (n === 0) return { tools: [{ name: 'write', arguments: { path: 'package.json', content: '{"name":"x"}\\n' } }] };
      // Until the reply arrives, keep working (a hold lands at a tool boundary); then hand off.
      if (!seen.at(-1)!.includes('fleetd re-synced') && n < 6) return { tools: [{ name: 'read', arguments: { path: FILE } }] };
      return { tools: [{ name: 'fleet_handoff', arguments: HANDOFF }] };
    };
    const handle = await w.backend.launch(w.spec);
    watcher.watch({ attemptId: w.att.id, root: w.task.root, task: w.task.id, handle, backend: 'esa' });
    await waitFor('the handoff', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), w.why);
    await watcher.idle();
    assert.deepEqual(calls, [{ root: w.task.root, task: w.task.id }], 'one resync, for the card root');
    const told = seen.findIndex((s) => s.includes('fleetd re-synced') && s.includes('ask 7'));
    assert.ok(told > 0, `the worker was told, ask included (requests: ${seen.length}; worker events: ${JSON.stringify(w.worker.map((e) => e.type))})`);
    watcher.unwatch(w.att.id);
  });

  it('V4 (R16): a worktree\'s .esa/config.json is not read by fleetd\'s engine', { skip: SKIP, timeout: 180_000 }, async () => {
    const w = await world();
    fs.mkdirSync(path.join(w.wt.worktree, '.esa'));
    fs.writeFileSync(path.join(w.wt.worktree, '.esa', 'config.json'),
      JSON.stringify({ policy: { park_after_ms: 1 }, profiles: { flash: { model: 'Qwen3.8-27B' } } }));
    const control = new Engine({ config: w.config, project_config: true, requester: 'fleetd' });
    engines.add(control);
    await assert.rejects(control.configFor(w.wt.worktree), 'control: an engine that reads project config refuses this file');
    await assert.doesNotReject(w.esa.configFor(w.wt.worktree));
    w.front.router.script = readThenHandoff;
    const handle = await w.backend.launch(w.spec);
    await waitFor('the handoff', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), w.why);
    assert.equal(w.esa.list().find((j) => j.id === handle.jobId)?.model, MODEL);
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'done');
  });
});
