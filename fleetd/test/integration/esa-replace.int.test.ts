// Sub-item 5a, integration: stop with a handoff, the handoff from a job's transcripts, a replacement, and a harness
// question, against the real ESA engine, real pi and ESA's FakeRouter (behind fleetd's RouterFake front) in a real 2b
// card worktree (STEP-2-PLAN §3 5a; DESIGN §2a X9, X10, R6, R11, R15; §5 Paused; §6 Replacement; G39, G59). The
// seam and the rules are in the header of test/esa/replace.test.ts; this file checks them where the unit tests' fake
// ESA could be wrong. The world is test/integration/esa-backend.int.test.ts's, rebuilt here (a test file cannot be
// imported without running it).
//
// Run by the orchestrator: `node --import tsx --test test/integration/esa-replace.int.test.ts` from fleetd/ (or
// `npm run test:int`). J1 and J2 need pi and skip with the reason when it is missing (FLEET_PI_BIN names a binary,
// else ESA's ~/.pi/agent/install); J3 needs no pi (a stand-in that exits 1). The sandbox is off; nothing reaches
// llama-router.
//
// Pinned here:
//   J1 A 'model' stop of a job running on a resident model (S1) runs a model turn after the stop in which the worker
//      writes its note to the file ESA's stop prompt names (its job's handoff.md, allowed by the gate: G204, W1 in
//      test/esa/handoff-write.test.ts); the handoff returned is that note, written to the attempts row, and the engine
//      gets nothing (the task stays running). After a restart
//      (a new ESA engine, pool, gate and backend over the same store and state dir) replaceAfterRestart keeps that
//      handoff and requeues the task; the replacement (replacementFor, replacement: true) is a second ESA job on the
//      same attempts row whose first prompt carries the handoff (X10); it hands off and the task is done, with one
//      attempts row and no failed attempt.
//   J2 A 'file' stop of a job waiting on a question makes no model request (R6: a stop never swaps a model in); its
//      handoff is on the attempts row. handoffFromJob over that real job is ESA's buildFallbackHandoff of the last
//      transcript job.json lists (G59), naming the call the job made.
//   J3 A harness question (R15) from a pi that never starts: fleetd replies 'cancel' (repeated until ESA takes it,
//      G203), no person is asked, and the attempt fails 'harness' and is retried (G39).

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Engine, type Config } from 'external-subagents/core';
import { EsaBackend } from '../../src/esa/backend.ts';
import type { LaunchSpec } from '../../src/backends/types.ts';
import { LeasePool } from '../../src/esa/leases.ts';
import { replaceAfterRestart, replacementFor, stopAttempt } from '../../src/esa/replace.ts';
import { RESTART_WHY, handoffFromJob } from '../../src/esa/handoff-file.ts';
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
import { cardAt, latest, run, setup, type H } from '../templates/harness-4d.ts';
import { FakeMonitor, MODEL, SpyGate } from '../esa/backend-rig.ts';

const KEY = ['local', 'afward', 'scratch'];
const FILE = 'src/a.ts';
const HANDOFF = { outcome: 'done', summary: `Read ${FILE}.`, citations: [{ header: 'the file read', citations: [{ path: FILE, lines: [[1, 2]] }] }] };
const ESA_HANDOFF_JS = pathToFileURL(path.resolve(import.meta.dirname, '../../../node_modules/external-subagents/dist/handoff.js')).href;

function piSkip(): string | false {
  const bin = process.env.FLEET_PI_BIN;
  if (bin) {
    try { fs.accessSync(bin, fs.constants.X_OK); return false; } catch { return `FLEET_PI_BIN=${bin} is not an executable file`; }
  }
  const cur = path.join(os.homedir(), '.pi', 'agent', 'install', 'current-version');
  return fs.existsSync(cur) ? false : `pi is not installed (no ${cur}; set FLEET_PI_BIN to a pi binary)`;
}
const SKIP = piSkip();
if (SKIP) process.stdout.write(`SKIP esa-replace J1, J2: ${SKIP}\n`);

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

/** One fleetd "process": an ESA engine (with every stop and reply recorded), pool, gate and backend over `h`'s store. */
function fleetd(h: H, config: Config, wt: string, p: ReturnType<typeof paths>) {
  const esa = new Engine({ config, project_config: false, requester: 'fleetd' });
  engines.add(esa);
  const acts: { m: 'stop' | 'reply'; id: string; arg: unknown }[] = [];
  const stop = esa.stop.bind(esa);
  esa.stop = (id, o) => { acts.push({ m: 'stop', id, arg: o?.handoff }); return stop(id, o); };
  const reply = esa.reply.bind(esa);
  esa.reply = (id, text) => { acts.push({ m: 'reply', id, arg: text }); return reply(id, text); };
  const gate = new SpyGate({ store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine,
    citations: createCitationValidator(), tree: () => fsTreeView(wt, 'rev1') });
  const pool = new LeasePool({ esa, clock: h.clock });
  pools.add(pool);
  const backend = new EsaBackend({ esa, leases: pool, gate, engine: h.engine, store: h.store,
    monitor: new FakeMonitor() as unknown as RouterMonitor, config: () => h.cfg, paths: p, clock: h.clock, emit: () => {}, ...treeHashStub() });
  const why = () => `\nESA jobs: ${JSON.stringify(esa.list().map((j) => ({ id: j.id, state: j.state, error: j.error, q: j.question })))}`;
  return { esa, acts, gate, backend, why };
}

async function world(o: { fakePi?: string } = {}) {
  const front = new RouterFake();
  fronts.add(front);
  const key = crypto.randomBytes(16).toString('hex');
  front.router.apiKey = key;
  front.router.models = [{ id: MODEL, context_length: 100_000 }];
  front.router.resident = MODEL;
  await front.start();
  const root = fs.realpathSync(tmpDir('fleetd-esa-replace-int-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: copyBasic(path.join(root, 'config')), socket: path.join(root, 'run', 'fleetd.sock') });
  fs.writeFileSync(p.routerKey, key, { mode: 0o600 });
  ensureGitconfig(p);
  fleetClone(path.join(p.projects, ...KEY), path.join(root, 'src'), { files: { 'README.md': '# scratch\n', [FILE]: 'one\ntwo\nthree\n' } });

  const h = setup();
  h.cfg.endpoints['llama-router'].base_url = `${front.url}/v1`;
  delete process.env.ESA_ROUTER_API_KEY;
  const config: Config = buildEsaConfig(h.cfg, p);
  config.sandbox.enabled = false;
  config.pi.settings = { ...(config.pi.settings ?? {}), retry: { enabled: false } };
  if (o.fakePi !== undefined) { config.pi.bin = o.fakePi; config.pi.start_retry_s = 0; } else if (process.env.FLEET_PI_BIN) config.pi.bin = process.env.FLEET_PI_BIN;
  const cardRoot = await cardAt(h, 'tests');
  const wt = await new GitWorktrees({ paths: p, store: h.store, config: () => h.cfg }).ensureCard(cardRoot);
  const task = latest(h.store, cardRoot, 'tests');
  const att = h.store.attempts.byTask(task.id).at(-1)!;
  const artifactDir = path.join(p.tasks, String(task.id), 'artifacts');
  const exchangeDir = path.join(p.tasks, String(task.id), 'exchange', `${att.n}-1`);
  for (const d of [artifactDir, exchangeDir]) fs.mkdirSync(d, { recursive: true });
  // Recorded from here: what the engine is told about the launched attempt only.
  const handled: EngineEvent[] = [];
  const handle = h.engine.handle.bind(h.engine);
  h.engine.handle = async (ev: EngineEvent): Promise<void> => { handled.push(structuredClone(ev)); await handle(ev); };
  const spec: LaunchSpec = {
    task, attemptId: att.id, attemptN: att.n, type: h.cfg.agents.get('test-writer')!, account: 'owner', worktree: wt.worktree,
    gitDir: wt.gitDir, artifactDir, exchangeDir, firstTurn: `Read ${FILE}, then hand off.`, replacement: false,
  };
  return { front, p, h, config, wt, task, att, handled, spec, first: fleetd(h, config, wt.worktree, p) };
}

describe('5a with real ESA, pi and FakeRouter', () => {
  it('J1: a model stop, a restart, and the replacement from the stored handoff', { skip: SKIP, timeout: 300_000 }, async () => {
    const w = await world();
    let phase: 'first' | 'stopping' | 'replacement' = 'first';
    let handoff = '';
    const NOTE = `WORKER-NOTE-${crypto.randomBytes(4).toString('hex')}: read ${FILE}; the tests are next.`;
    let wrote = false;
    w.front.router.script = (req: { allText: string }, n: number) => {
      // The replacement's prompt must carry the worker's own note (its body, not a heading ESA or a summarizer adds).
      if (phase === 'replacement') {
        return req.allText.includes(NOTE) ? { tools: [{ name: 'fleet_handoff', arguments: HANDOFF }] } : { text: 'I see no handoff.' };
      }
      if (req.allText.includes('Stop working')) {
        const m = [...req.allText.matchAll(/handoff note to (\/\S+?)(?: \(at most|, then)/g)].at(-1);
        if (!wrote && m) {
          wrote = true;
          return { tools: [{ name: 'write', arguments: { path: m[1], content: `${NOTE}\n` } }] };
        }
        return { text: 'Stopped.' };
      }
      return { tools: [{ name: 'read', arguments: { path: FILE } }], delayMs: n === 0 ? 0 : 3000 };
    };
    const handle = await w.first.backend.launch(w.spec);
    await waitFor('a second model request', 120_000, () => w.front.router.chatRequests.length >= 2, w.first.why);
    const before = w.front.router.chatRequests.length;
    phase = 'stopping';
    handoff = (await stopAttempt({ store: w.h.store, resident: () => true }, handle)) ?? '';
    assert.deepEqual(w.first.acts.filter((a) => a.m === 'stop').map((a) => a.arg), ['model']);
    assert.ok(wrote, 'harness: the stop prompt named the handoff file');
    assert.ok(handoff.includes(NOTE), `the worker's own note is the handoff: ${handoff}`);
    const write = w.first.gate.checks.find((c) => c.call.tool === 'write');
    assert.equal(write?.result?.allow, true, 'the gate allowed the note\'s write');
    assert.ok(w.front.router.chatRequests.length > before, 'the model wrote it: a request after the stop');
    assert.equal(w.h.store.attempts.get(w.att.id)?.handoff, handoff);
    await waitFor('the handle to end', 30_000, () => handle.state() === 'ended');
    assert.equal(w.handled.filter((e) => 'task' in e && e.task === w.task.id).length, 0, 'the engine got nothing');
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'running');
    const oldJob = handle.jobId;

    // fleetd restarts.
    const second = fleetd(w.h, w.config, w.wt.worktree, w.p);
    assert.deepEqual(await replaceAfterRestart({ store: w.h.store, engine: w.h.engine, paths: w.p }), [w.task.id]);
    assert.equal(w.h.store.attempts.get(w.att.id)?.handoff, handoff, 'the stored handoff kept');
    assert.deepEqual(await run(w.h, w.task.id), { attempt: w.att.n, replacement: true });
    const f = replacementFor(w.h.store, w.task.id);
    assert.equal(f.attemptId, w.att.id);
    phase = 'replacement';
    const h2 = await second.backend.launch({ ...w.spec, task: w.h.store.tasks.get(w.task.id)!, replacement: true, handoff: f.handoff ?? '' });
    await waitFor('the replacement\'s handoff', 150_000, () => w.handled.some((e) => e.kind === 'handoff'), second.why);
    assert.notEqual(h2.jobId, oldJob);
    assert.equal(w.h.store.tasks.get(w.task.id)?.state, 'done');
    assert.equal(w.h.store.attempts.byTask(w.task.id).length, 1);
    assert.equal(w.h.store.tasks.get(w.task.id)?.failed_attempts, 0);
    assert.deepEqual(w.h.store.attempts.sessions(w.att.id).flatMap((s) => (s.esa_job === null ? [] : [s.esa_job])), [oldJob, h2.jobId]);
  });

  it('J2: a file stop of a waiting job makes no model request; the handoff from its transcripts', { skip: SKIP, timeout: 300_000 }, async () => {
    const w = await world();
    w.front.router.script = (_req: unknown, n: number) => (n === 0
      ? { tools: [{ name: 'read', arguments: { path: FILE } }] }
      : n === 1 ? { tools: [{ name: 'ask_parent', arguments: { question: 'Cover the empty input?', citations: [{ path: FILE, lines: '1-2' }] } }] }
        : { text: 'Waiting.' });
    const handle = await w.first.backend.launch(w.spec);
    await waitFor('the engine\'s question', 150_000, () => w.handled.some((e) => e.kind === 'question'), w.first.why);
    await waitFor('the parked handle', 10_000, () => handle.state() === 'parked');
    const before = w.front.router.chatRequests.length;
    const h = await stopAttempt({ store: w.h.store, resident: () => true }, handle);
    assert.deepEqual(w.first.acts.filter((a) => a.m === 'stop').map((a) => a.arg), ['file']);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(w.front.router.chatRequests.length, before, 'no model request for a file handoff');
    assert.ok(h !== undefined && h.trim().length > 0);
    assert.equal(w.h.store.attempts.get(w.att.id)?.handoff, h);

    const job = handle.jobId!;
    const last = w.first.esa.list().find((j) => j.id === job)?.transcripts.at(-1);
    assert.ok(last, 'harness: the job lists a transcript');
    const esa = (await import(ESA_HANDOFF_JS)) as { readMessages(f: string): unknown[]; buildFallbackHandoff(m: unknown[], why: string): string };
    const built = await handoffFromJob(w.p.esaState, job, RESTART_WHY);
    assert.equal(built, esa.buildFallbackHandoff(esa.readMessages(last), RESTART_WHY));
    assert.ok(built?.includes(`read: ${FILE}`), `names the call: ${built}`);
  });

  it('J3: a pi that never starts: the harness question is answered cancel and the attempt fails harness', { timeout: 120_000 }, async () => {
    const dir = fs.realpathSync(tmpDir('fleetd-fake-pi-'));
    const fake = path.join(dir, 'pi');
    fs.writeFileSync(fake, '#!/bin/sh\necho "fake pi: refusing to start" >&2\nexit 1\n', { mode: 0o755 });
    const w = await world({ fakePi: fake });
    await w.first.backend.launch(w.spec);
    await waitFor('the attempt failure', 90_000, () => w.handled.some((e) => e.kind === 'attempt-failed'), w.first.why);
    const replies = w.first.acts.filter((a) => a.m === 'reply').map((a) => a.arg);
    assert.ok(replies.length >= 1 && replies.every((x) => x === 'cancel'), `only cancel replies: ${JSON.stringify(replies)}`);
    assert.equal(w.handled.filter((e) => e.kind === 'question').length, 0, 'no person asked');
    const failed = w.handled.find((e) => e.kind === 'attempt-failed');
    assert.equal(failed?.kind === 'attempt-failed' ? failed.failure : null, 'harness');
    const t = w.h.store.tasks.get(w.task.id)!;
    assert.deepEqual([t.failed_attempts, t.state], [1, 'queued']);
  });
});
