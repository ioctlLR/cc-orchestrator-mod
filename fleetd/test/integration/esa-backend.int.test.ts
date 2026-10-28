// Sub-item 1c, integration: EsaBackend against the real ESA engine, real pi and ESA's FakeRouter (behind fleetd's
// RouterFake front), in a real 2b card worktree (STEP-2-PLAN §3 1c; DESIGN §2a X1, X2, X4, X5, X6, X8, X11, R5,
// R12; BUILD-STATUS "Plan amendment (1d review)"). The seam and rules are in the headers of
// test/esa/backend.test.ts (B, P, E) and test/esa/backend-endings.test.ts (N, Q); this file checks them where the
// unit tests' fake ESA could be wrong, and pins the order of events that fake assumes.
//
// Run by the orchestrator: `node --import tsx --test test/integration/esa-backend.int.test.ts` from fleetd/ (or
// `npm run test:int`). A local-model job cannot run it (its sandbox's HOME is an empty tmpfs: no pi); every test
// skips with the reason when pi is missing. FLEET_PI_BIN optionally names the pi binary (else ESA's own resolution
// of ~/.pi/agent/install, as fleetd will). The sandbox is off (esa-smoke covers the sandboxed run); retries off.
// Nothing reaches llama-router: the engine's router URL is asserted to be the front.
//
// World: the 4d harness (store, real TemplateEngine, FakePorts, the basic config tree) with a card walked to its
// `tests` node (test-writer, profile flash) held running; the project's bare clone made by fleetClone under
// paths.projects and the card's worktree made by 2b's GitWorktrees.ensureCard; a copy of the basic tree as the
// config dir (prompts) with the router key; makeEngine's options (project_config false, requester 'fleetd') over
// buildEsaConfig (step 1 + 1a's overrides); a real LeasePool, a real PolicyGate (SpyGate), FakeMonitor.
//
// Pinned here:
//   I1 One job, in the 2b worktree: ESA lists exactly one job, its worktree the card's. Per call, ESA emits
//      tool_call, then policy_check, then policy_verdict, then tool_result (pi runs its beforeToolCall hook between
//      tool_execution_start and _end), a denied call included (its tool_result is an error) — the order
//      backend-rig.ts's FakeEsaEngine drives. One tool_calls row per call, the gate's verdict; recordResult with
//      denied for the denied one (E2, E3). A sessions row with esa_job and the session_start's conversation id
//      (E1). The handoff reaches the engine with the gate's pinned citations (N3) and the task is done. Nothing
//      committed, no `.esa/` in the worktree, result.json in jobDirFor(<esa>, task, n) (X5).
//   I2 The lease chain (1d plan amendment), through a launched job: the router grants fleetd's lease with the
//      holder `fleetd/shared:<model>` (ESA's engine.ts from requester 'fleetd'; 8a P10 filters fleetd's own
//      holders by it); the pool emits `granted` and heldSince is set; another client queued on another model
//      (FakeRouter.queueOther) shows in the next renewal (`keeper.renewOnce()`) as `wanted`, the job not yielding
//      by itself (R5); after the job ends with no other needer the pool emits `released`. A forced revoke
//      (FakeRouter.revoke) shows at the next renewal as `lost` and heldSince null.
//   I3 A question end to end: ask_parent → waiting_input → the engine's question (task needs-input) → the engine's
//      answer → deliverAnswer → esa.reply → the job resumes with the answer as its next message and hands off.
//
// The amendment names `queueLeaseFor` and `revokeLease`; the vendored FakeRouter (0475dfa) has queueOther(model,
// holder), revoke(id, revokedBy, reason) and releaseLease(id), used here.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Engine, type Config, type JobEvent } from 'external-subagents/core';
import { EsaBackend } from '../../src/esa/backend.ts';
import type { LaunchSpec, WorkerEvent } from '../../src/backends/types.ts';
import { LeasePool } from '../../src/esa/leases.ts';
import { jobDirFor } from '../../src/esa/delegate-spec.ts';
import { buildEsaConfig } from '../../src/router/esa-config.ts';
import { GitWorktrees } from '../../src/git/worktrees.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths } from '../../src/daemon/paths.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { RouterMonitor } from '../../src/router/monitor.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { copyBasic } from '../helpers/config-tree.ts';
import { fleetClone } from '../helpers/git-repo.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { treeHashStub } from '../helpers/tree-hash.ts';
import { cardAt, latest, setup } from '../templates/harness-4d.ts';
import { FakeMonitor, MODEL, SpyGate } from '../esa/backend-rig.ts';

const OTHER = 'Qwen3.8-27B';
const KEY = ['local', 'afward', 'scratch'];   // the basic tree's project, merge target main
const FILE = 'src/a.ts';

function piSkip(): string | false {
  const bin = process.env.FLEET_PI_BIN;
  if (bin) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return false;
    } catch {
      return `FLEET_PI_BIN=${bin} is not an executable file`;
    }
  }
  const cur = path.join(os.homedir(), '.pi', 'agent', 'install', 'current-version');
  return fs.existsSync(cur) ? false : `pi is not installed (no ${cur}; set FLEET_PI_BIN to a pi binary)`;
}
const SKIP = piSkip();
if (SKIP) process.stdout.write(`SKIP esa-backend: ${SKIP}\n`);

const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();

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

async function world() {
  const front = new RouterFake();
  fronts.add(front);
  const key = crypto.randomBytes(16).toString('hex');
  front.router.apiKey = key;
  front.router.models = [{ id: MODEL, context_length: 100_000 }, { id: OTHER, context_length: 100_000 }];
  front.router.resident = MODEL;
  await front.start();

  const root = fs.realpathSync(tmpDir('fleetd-esa-backend-int-'));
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
  // ESA waits revoked_backoff_s (300) after a forced revoke before queueing again; I2's revoke would hold the
  // process open that long.
  config.router.revoked_backoff_s = 1;
  if (process.env.FLEET_PI_BIN) config.pi.bin = process.env.FLEET_PI_BIN;
  assert.equal(config.router.url, front.url, "the engine's router is the RouterFake front");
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
  h.engine.handle = async (ev: EngineEvent): Promise<void> => {
    handled.push(structuredClone(ev));
    await handle(ev);
  };
  const gate = new SpyGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: createCitationValidator(),
    tree: () => fsTreeView(wt.worktree, 'rev1'),
  });
  const pool = new LeasePool({ esa, clock: h.clock });
  pools.add(pool);
  const poolEvents: string[] = [];
  for (const ev of ['granted', 'wanted', 'waiting', 'lost', 'released'] as const) pool.on(ev, (m: string) => poolEvents.push(`${ev}:${m}`));
  const monitor = new FakeMonitor();
  const worker: WorkerEvent[] = [];
  const backend = new EsaBackend({
    esa, leases: pool, gate, engine: h.engine, store: h.store, monitor: monitor as unknown as RouterMonitor,
    config: () => h.cfg, paths: p, clock: h.clock, emit: (e: WorkerEvent) => { worker.push(e); }, ...treeHashStub(),
  });
  const type = h.cfg.agents.get('test-writer')!;
  const spec: LaunchSpec = {
    task, attemptId: att.id, attemptN: att.n, type, account: 'owner', worktree: wt.worktree, gitDir: wt.gitDir,
    artifactDir, exchangeDir, firstTurn: `Read ${FILE}, then hand off.`, replacement: false,
  };
  const why = () => `\nESA jobs: ${JSON.stringify(esa.list().map((j) => ({ id: j.id, state: j.state, error: j.error, q: j.question })))}`;
  return { front, p, h, esa, events, wt, task, att, handled, gate, pool, poolEvents, monitor, worker, backend, spec, why };
}

const HANDOFF = {
  outcome: 'done', summary: `Read ${FILE}.`, citations: [{ header: 'the file read', citations: [{ path: FILE, lines: [[1, 2]] }] }],
};

describe('EsaBackend with real ESA, pi and FakeRouter', () => {
  it('I1: one job in the 2b worktree; every call through the gate in ESA\'s order; the handoff to the engine', { skip: SKIP, timeout: 180_000 }, async () => {
    const w = await world();
    w.front.router.script = (_req: unknown, n: number) => {
      if (n === 0) return { tools: [{ name: 'bash', arguments: { command: 'git commit -am x' } }, { name: 'read', arguments: { path: FILE } }] };
      return { tools: [{ name: 'fleet_handoff', arguments: HANDOFF }] };
    };
    const headBefore = git(w.wt.worktree, 'rev-parse', 'HEAD');
    const handle = await w.backend.launch(w.spec);
    await waitFor('the handoff', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), w.why);

    assert.equal(w.esa.list().length, 1, 'one delegate for the attempt');
    assert.equal(w.esa.list()[0]?.id, handle.jobId);
    assert.equal(fs.realpathSync(w.esa.list()[0]?.worktree ?? ''), fs.realpathSync(w.wt.worktree));

    const ids = new Map<string, string>();
    for (const e of w.events) if (e.type === 'tool_call') ids.set(e.tool, e.call_id);
    for (const tool of ['bash', 'read']) {
      const id = ids.get(tool);
      assert.ok(id, `a tool_call for ${tool}`);
      const order = w.events.filter((e) => 'call_id' in e && e.call_id === id && ['tool_call', 'policy_check', 'policy_verdict', 'tool_result'].includes(e.type)).map((e) => e.type);
      assert.deepEqual(order, ['tool_call', 'policy_check', 'policy_verdict', 'tool_result'], `${tool}'s events`);
    }
    const bashResult = w.events.find((e) => e.type === 'tool_result' && e.tool === 'bash');
    assert.equal(bashResult?.type === 'tool_result' && bashResult.is_error, true, 'a denied call is an error result');

    assert.deepEqual(w.h.store.attempts.toolCalls(w.att.id).map((r) => [r.tool, r.verdict]),
      [['bash', 'deny'], ['read', 'allow'], ['fleet_handoff', 'allow']]);
    assert.deepEqual(w.gate.results.slice(0, 2).map((x) => x.r),
      [{ tool: 'bash', isError: true, denied: true }, { tool: 'read', isError: false, denied: false }]);
    const start = w.events.find((e) => e.type === 'session_start');
    assert.deepEqual(w.h.store.attempts.sessions(w.att.id).map((s) => [s.esa_job, s.conversation_id]),
      [[handle.jobId, start?.type === 'session_start' ? start.conversation_id : 'none']]);
    assert.ok(w.worker.some((e) => e.type === 'call' && e.tool === 'read' && e.attemptId === w.att.id));

    const pinned = w.gate.checks.find((c) => c.call.tool === 'fleet_handoff')?.result;
    assert.ok(pinned?.allow && pinned.pinned);
    const ev = w.handled.find((e) => e.kind === 'handoff');
    assert.deepEqual(ev && ev.kind === 'handoff' ? ev.citations : null, pinned.pinned);
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'done');
    await waitFor('the handle to end', 10_000, () => handle.state() === 'ended');
    assert.deepEqual(w.backend.live(), []);

    assert.equal(git(w.wt.worktree, 'rev-parse', 'HEAD'), headBefore, 'nothing committed');
    assert.ok(!fs.existsSync(path.join(w.wt.worktree, '.esa')), 'no .esa/ in the worktree');
    const result = path.join(jobDirFor(w.p.esaState, w.task.id, w.att.n), 'result.json');
    assert.equal(JSON.parse(fs.readFileSync(result, 'utf8')).result_tool, 'fleet_handoff');
  });

  it('I2: the lease chain: fleetd\'s holder label, granted, wanted from another client, released, lost', { skip: SKIP, timeout: 180_000 }, async () => {
    const w = await world();
    w.front.router.script = (_req: unknown, n: number) => (n === 0
      ? { tools: [{ name: 'read', arguments: { path: FILE } }], delayMs: 1500 }
      : { tools: [{ name: 'fleet_handoff', arguments: HANDOFF }] });
    const handle = await w.backend.launch(w.spec);
    const holder = `fleetd/shared:${MODEL}`;
    await waitFor('fleetd\'s lease granted', 30_000, () => w.front.router.granted().some((l) => l.holder === holder), w.why);
    await waitFor('the pool\'s granted', 5000, () => w.poolEvents.includes(`granted:${MODEL}`));
    assert.notEqual(w.pool.heldSince(MODEL), null);

    const otherId = w.front.router.queueOther(OTHER, 'pi:owner');
    await w.pool.for(MODEL).keeper.renewOnce();
    assert.ok(w.poolEvents.includes(`wanted:${MODEL}`));
    assert.deepEqual(w.pool.wanted(MODEL).map((x) => x.holder), ['pi:owner']);
    assert.ok(w.front.router.granted().some((l) => l.holder === holder), 'R5: the job does not yield by itself');
    w.front.router.releaseLease(otherId);

    await waitFor('the handoff', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), w.why);
    await waitFor('the handle to end', 10_000, () => handle.state() === 'ended');
    await waitFor('the pool\'s released', 15_000, () => w.poolEvents.includes(`released:${MODEL}`));
    assert.equal(w.pool.heldSince(MODEL), null);

    // A forced revoke while the lease is held (a probe need()s it, as a job would) is `lost` at the next renewal.
    const lease = w.pool.for(MODEL);
    await lease.need('probe');
    await waitFor('granted again', 10_000, () => w.pool.heldSince(MODEL) !== null);
    const id = w.front.router.granted().find((l) => l.holder === holder)?.id;
    assert.ok(id);
    w.front.router.revoke(id, 'force', 'operator reload');
    await lease.keeper.renewOnce();
    await waitFor('the pool\'s lost', 5000, () => w.poolEvents.includes(`lost:${MODEL}`));
    assert.equal(w.pool.heldSince(MODEL), null);
    lease.idle('probe');
    await w.pool.close();
  });

  it('I3: a question through the engine and back: deliverAnswer replies, the job resumes and hands off', { skip: SKIP, timeout: 180_000 }, async () => {
    const w = await world();
    const ANSWER = 'Cover the empty input too.';
    w.h.ports.deliverAnswer = (t, a, key?: number) => w.backend.deliverAnswer(t, a, key);
    w.front.router.script = (req: { lastUserText: string }, n: number) => {
      if (req.lastUserText.includes(ANSWER)) return { tools: [{ name: 'fleet_handoff', arguments: HANDOFF }] };
      if (n === 0) return { tools: [{ name: 'ask_parent', arguments: { question: 'Cover the empty input?', citations: [{ path: FILE, lines: '1-2' }] } }] };
      return { text: 'Waiting for the answer.' };
    };
    await w.backend.launch(w.spec);
    await waitFor('the engine\'s question', 150_000, () => w.handled.some((e) => e.kind === 'question'), w.why);
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'needs-input');
    const q = w.h.store.questions.open(w.task.id)[0];
    assert.ok(q);
    await w.h.engine.handle({ kind: 'answer', question: q.id, answer: ANSWER, by: 'judge' });
    await waitFor('the handoff after the answer', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), w.why);
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'done');
  });
});
