// Sub-item 9b: fleetd's full wiring (STEP-2-PLAN §1 "FleetPorts", "The outbox", §3 9b "main"; DESIGN §4 Commits
// and snapshots, Cleanup, §4a, §5 Paused, §11a; G46, G54, G59, G75, G240, G243, G311, G313, G328, G334, G353, G370,
// G380, R22; loop-tick.test.ts's "9b wires"). In process, on temp dirs: the stack config (test/helpers/
// stack-config.ts), a RouterFake, a fleetd-shaped bare clone of the scratch repo, the real ESA engine (no job runs:
// the EsaBackend's launch is replaced before the scheduler starts, wiring-rig.ts fakeEsaLaunch).
//
// Seam (the implementer's): main.ts becomes a thin caller (args, paths, socket length, state dir, lock, gitconfig,
// the ESA_ROUTER_API_KEY scrub, signals, process.exit) of
//   src/daemon/wire.ts
//     export interface WireDeps { args: Args; paths: Paths; clock?: Clock }      // clock: realClock by default
//     export interface FleetdParts {
//       store: Store; engine: TemplateEngine; ports: FleetPorts; subPorts: SubPorts; gate: PolicyGate;
//       esa: Engine; leases: LeasePool; monitor: RouterMonitor; esaBackend: EsaBackend; scripted?: ScriptedBackend;
//       egress: EgressProxy; cleanup: Cleanup; external: ExternalChecks; merge: Merge;
//       scripts: Record<string, ScriptAct>; launchSpec: (i: LaunchSpecInput) => Promise<LaunchSpec>;
//       scheduler: Scheduler; server: SocketServer;
//     }
//     export interface Fleetd {
//       readonly components: Component[];      // the very objects registered with Lifecycle, in order (a test
//       readonly parts: Partial<FleetdParts>;  // may wrap their start/stop); each part set when its component starts
//       start(): Promise<void>; stop(): Promise<void>;   // Lifecycle's
//     }
//     export function wireFleetd(d: WireDeps): Fleetd;
//   LaunchSpec gains `namedPaths?: string[]` (G311: 7a's namedPaths(card), for the evaluator's ctx.task).
//
// Rules pinned here [sources]:
//   W1 ports: a FleetPorts whose sub-ports are 2c's git (GitSnapshots' ownsRef: 'gate' is owned), 5a's
//      workersPort, 6d's ExternalChecks, StoreIssues, DiskArtifacts (the engine's input artifact is a file, G47),
//      and the first-candidate chooser [§1 "FleetPorts ... main.ts swaps StepOnePorts for it in 9b"].
//   W2 parts: LeasePool, EsaBackend (its required treeHash dep, G328/G329, is type-checked, not observed here),
//      EgressProxy whose refusals main persists under <state>/egress/ (G75: JSONL, each line the Refusal as JSON;
//      the file name is the implementer's), Cleanup, ExternalChecks,
//      Merge, the Scheduler; a ScriptedBackend only under --dev, and without it (and with no token, 4k) a card's
//      facts waits `ready` with the no-token reason and no attempts row [G54, G440].
//   W3 scripts: exactly test, integrate, land, merge (the loop dispatches the acts, G380). Unrouted outcomes
//      resolve null (the task left running, the runner's issue stands): a pre-judge on a project with no merge.json
//      is null and one engineer issue (G334's decision for 9b; G241's and G370's nulls likewise). Each act calls
//      its own runner's run(): test TestRun, integrate Integrate, land Land, merge Merge.
//   W4 startup (10b review: Cleanup.startup(), G46, runs once in the background after listen, bounded at shutdown):
//      engine.resumeEffects(), ExternalChecks.resume() (G243) and Merge.start() (the forge poll, 6d) each run once,
//      all before Scheduler.start(): when the scheduler starts, a pending effect from the last run has settled. The
//      startup pass cleans only the ended pipelines snapshotted before listen; a later close is its effect's [§1 "before the scheduler starts, engine.resumeEffects()"; §11a].
//   W5 the launch path under --dev: a software card's facts runs on the ScriptedBackend through the gate's git
//      tree; its attempt end is snapshotted under refs/fleet/<root>/<task>/<attempt>/ (DESIGN §4 "Every attempt's
//      end ... is also snapshotted"; nothing called snapshot('end') before 9b: G400); tests is launched on the
//      EsaBackend with launchSpec's LaunchSpec: the 2b card worktree, the task's artifact dir, the exchange dir
//      <tasks>/<task>/exchange/<attempt row id>-1 holding the fact sheet at <facts task>/fact-sheet.md (7a's D-rules), a
//      first turn that names it and the card's
//      file but quotes neither (§4a In), namedPaths (G311).
//   W6 shutdown: Scheduler.close() first; then each live local job is stopped with a handoff (/fleet stop's path,
//      5a's stopAttempt) by the component started just before the scheduler's, before any other component stops, its attempts row left running with
//      that handoff (so the next start replaces it, G59); then the other components in exact reverse of start.
//      Merge.stop() and ExternalChecks.stop() are called. stop() resolves within 15 s.
//   W7 R22: with fleetd's lease force-revoked (ESA's requeue timer pending, revoked_backoff_s 300 by default),
//      stop() still resolves within 10 s: shutdown does not wait on the pool (the test sets the backoff to 12 s).
//   W8 src/templates/step1-ports.ts is gone and nothing in src/ names it.
//   W9 3j (STEP-3-PLAN §3 3j; orchestrator ruling, 3j test review): parts.digester is one Digester
//      (src/wakes/digester.ts); the socket's poll_wakes renders with its render (BuiltinDeps.wakeRenderer), so a fresh
//      told change polls as { wakes: [] } (a plain renderer would cut a wake); the daemon ticks it on
//      clock.setInterval with a period of at most 1 s (below policy.haiku.digest_quiet_ms; review 2), so once the change is quiet a tick makes
//      one purpose 'digest' Haiku call within that period and the next poll serves its text. WireDeps gains
//      `haikuCall?: typeof haiku` (tests only), used in place of haiku() by every Haiku caller (the chooser too).
// Cancel, cleanup on close, G99 and the gate's git tree: wiring-close.test.ts. Not observed (deps are private):
// Cleanup's streamOpen (G353: GitStreams' open clones) and gitBusy (G313: fleetd's git acts in flight).
//
// Rig: wiring-rig.ts. Until src/daemon/wire.ts and src/backends/scripted.ts exist this file fails to import.

import { after, describe, it, afterEach } from 'node:test';
import { SocketServer } from '../../src/socket/server.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Config } from 'external-subagents/core';
import type { LaunchSpec } from '../../src/backends/types.ts';
import { ScriptedBackend } from '../../src/backends/scripted.ts';
import { EgressProxy } from '../../src/egress/proxy.ts';
import { EsaBackend } from '../../src/esa/backend.ts';
import { LeasePool } from '../../src/esa/leases.ts';
import { exchangeDir } from '../../src/exchange/dirs.ts';
import { namedPaths } from '../../src/exchange/first-turn.ts';
import { artifactDir, artifactFile, DiskArtifacts } from '../../src/ports/artifacts.ts';
import { FleetPorts } from '../../src/ports/fleet-ports.ts';
import { StoreIssues } from '../../src/ports/issues.ts';
import { Cleanup } from '../../src/runners/cleanup.ts';
import { ExternalChecks } from '../../src/runners/external.ts';
import { Integrate } from '../../src/runners/integrate.ts';
import { Land } from '../../src/runners/land.ts';
import { Merge } from '../../src/runners/merge.ts';
import { TestRun } from '../../src/runners/test-run.ts';
import { Scheduler } from '../../src/scheduler/loop.ts';
import type { Store } from '../../src/store/store.ts';
import type { EffectOp } from '../../src/templates/plan.ts';
import { TemplateEngine } from '../../src/templates/engine.ts';
import { sh } from '../helpers/git-repo.ts';
import { CARD, FACT_SHEET, LOCAL_MODEL, STACK_CONFIG } from '../helpers/stack-config.ts';
import { seedPipeline, seedTask } from '../helpers/store.ts';
import type { HaikuInput, HaikuResult } from '../../src/anthropic/haiku.ts';
import { PROTOCOL } from '../../src/socket/protocol.ts';
import { realClock, type Clock, type TimerHandle } from '../../src/util/clock.ts';
import { call } from '../helpers/socket-client.ts';
import { KEY, NOMERGE, closeWorlds, fakeEsaLaunch, part, refs, spy, stub, until, world } from './wiring-rig.ts';

const SRC = path.resolve(import.meta.dirname, '..', '..', 'src');

afterEach(closeWorlds);

describe('fleetd wiring (9b)', () => {
  it('W1, W2: FleetPorts with every sub-port; the backends, pool, proxy, runners and scheduler', async () => {
    const w = await world();
    await w.d.start();
    const ports = part(w, 'ports');
    assert.ok(ports instanceof FleetPorts);
    const sub = part(w, 'subPorts');
    assert.ok(sub.external instanceof ExternalChecks, 'external: 6d');
    assert.equal(sub.external, part(w, 'external'));
    assert.ok(sub.issues instanceof StoreIssues);
    assert.ok(sub.artifacts instanceof DiskArtifacts);
    for (const k of ['git', 'workers', 'chooser'] as const) assert.ok(sub[k], `sub-port ${k}`);
    assert.equal(ports.ownsRef(7, 'gate'), true, 'git: 2c\'s ownsRef (step 1\'s owned nothing)');
    assert.equal(ports.ownsRef(7, 'refs/fleet/7/8/9/1'), false, 'no such snapshot row');
    assert.equal(await ports.chooseType(['implementer', 'fixer'], { id: 1 } as never), 'implementer');

    const engine = part(w, 'engine');
    assert.ok(engine instanceof TemplateEngine);
    const root = engine.assign({ account: 'owner', project: KEY, template: 'software', input: CARD, created_by: 'chat' });
    assert.deepEqual(JSON.parse(fs.readFileSync(artifactFile(w.p, root, 'card'), 'utf8')), CARD, 'the engine writes through DiskArtifacts');

    assert.ok(part(w, 'leases') instanceof LeasePool);
    assert.ok(part(w, 'esaBackend') instanceof EsaBackend);
    assert.ok(part(w, 'scripted') instanceof ScriptedBackend, 'dev: ScriptedBackend');
    assert.ok(part(w, 'cleanup') instanceof Cleanup);
    assert.ok(part(w, 'merge') instanceof Merge);
    assert.ok(part(w, 'scheduler') instanceof Scheduler);

    const egress = part(w, 'egress');
    assert.ok(egress instanceof EgressProxy);
    const box = await egress.open('wiring-probe', ['registry.npmjs.org:443']);
    const answer = await new Promise<string>((resolve, reject) => {
      const s = net.createConnection(box.socket);
      let got = '';
      s.on('data', (b) => { got += b.toString(); });
      s.on('end', () => resolve(got));
      s.on('close', () => resolve(got));
      s.on('error', reject);
      s.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n');
    });
    assert.match(answer, /^HTTP\/1\.[01] 403/);
    await box.close();
    const dir = path.join(w.p.stateDir, 'egress');
    const lines = await until('the refusal persisted (G75)', () => {
      const all = fs.existsSync(dir) ? fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) : [];
      const hit = all.filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.sandbox === 'wiring-probe');
      return hit.length > 0 ? hit : undefined;
    }, 5000);
    assert.equal(lines[0]!.reason, 'ip-literal');
  });

  it('W2: without --dev there is no ScriptedBackend, and with no token facts waits ready with the no-token reason (4k)', async () => {
    const w = await world({ dev: false });
    await w.d.start();
    assert.equal(w.d.parts.scripted, undefined);
    assert.ok(part(w, 'scheduler') instanceof Scheduler);
    const store: Store = part(w, 'store');
    const cardRoot = part(w, 'engine').assign({ account: 'owner', project: KEY, template: 'software', input: CARD, created_by: 'chat' });
    part(w, 'scheduler').kick();
    const facts = await until('facts left ready with the reason', () => {
      const t = store.tasks.byRoot(cardRoot).find((x) => x.node === 'facts');
      return t !== undefined && t.state === 'ready' && t.state_reason === 'no Anthropic token for account owner: run `fleet token set owner`' ? t : undefined;
    }, 10_000);
    await part(w, 'scheduler').idle();
    assert.deepEqual(store.attempts.byTask(facts.id), [], 'no attempts row');
    assert.equal(store.tasks.get(facts.id)?.state, 'ready');
  });

  it('W3: the script acts are test, integrate, land, build, deploy and merge; an unrouted pre-judge resolves null', async () => {
    const w = await world();
    await w.d.start();
    const scripts = part(w, 'scripts');
    assert.deepEqual(Object.keys(scripts).sort(), ['build', 'deploy', 'integrate', 'land', 'merge', 'test']);
    for (const f of Object.values(scripts)) assert.equal(typeof f, 'function');
    const store: Store = part(w, 'store');
    const before = store.issues.open('owner').length;
    const root = seedPipeline(store, { account: 'owner', template: 'software', project: NOMERGE });
    const t = seedTask(store, root, { node: 'pre-judge', fn: 'check', state: 'running' });
    assert.equal(await scripts.test!(store.tasks.get(t)!), null, 'G334: no event for the config\'s fault');
    assert.equal(store.issues.open('owner').length, before + 1, 'the engineer\'s one issue');
  });

  it('W3: each script act runs its own runner (test TestRun, integrate Integrate, land Land, merge Merge)', async () => {
    const w = await world();
    const log: string[] = [];
    stub(log, TestRun.prototype, 'run', 'TestRun.run');
    stub(log, Integrate.prototype, 'run', 'Integrate.run');
    stub(log, Land.prototype, 'run', 'Land.run');
    stub(log, Merge.prototype, 'run', 'Merge.run');
    await w.d.start();
    const scripts = part(w, 'scripts');
    const store: Store = part(w, 'store');
    const root = seedPipeline(store, { account: 'owner', template: 'software', project: KEY });
    const want: Record<string, string> = { test: 'TestRun.run', integrate: 'Integrate.run', land: 'Land.run', merge: 'Merge.run' };
    for (const [name, runner] of Object.entries(want)) {
      const t = seedTask(store, root, { node: `act-${name}`, fn: 'act', state: 'running' });
      log.length = 0;
      await scripts[name]!(store.tasks.get(t)!).catch(() => undefined);
      assert.deepEqual(log, [runner], `script:${name}`);
    }
  });

  it('W4: resumeEffects and the polls before the scheduler; startup cleanup after listen, in the background, and start does not wait on it', async () => {
    let root = 0;
    let head = '';
    const w = await world({
      seed: (store, s) => {
        root = seedPipeline(store, { account: 'owner', template: 'software', project: KEY });
        store.db.prepare("UPDATE pipelines SET state = 'cancelled' WHERE root = ?").run(root);
        store.db.prepare("UPDATE tasks SET state = 'cancelled' WHERE id = ?").run(root);
        const op = { op: 'raise-issue', issue: { account: 'owner', kind: 'escalation', root, title: 'seeded', text: 'left pending' } };
        store.effects.add(op as unknown as EffectOp, undefined, root);
        head = sh(s.clone, ['rev-parse', 'refs/heads/main']).trim();
        sh(s.clone, ['update-ref', `refs/heads/fleet/${root}`, head]);
        sh(s.clone, ['update-ref', `refs/fleet/${root}/9/9/1`, head]);
      },
    });
    assert.equal(refs(w.clone, `refs/fleet/${root}/`, `refs/heads/fleet/${root}`).length, 2, 'the leftovers are planted');
    const seen: { pending: number; refs: string[] }[] = [];
    spy(w.log, TemplateEngine.prototype, 'resumeEffects', 'resumeEffects');
    const listen = SocketServer.prototype.listen;
    SocketServer.prototype.listen = async function (this: SocketServer, ...a: Parameters<typeof listen>) {
      const r = await listen.apply(this, a);
      w.log.push('server.listen:done');
      return r;
    };
    after(() => { SocketServer.prototype.listen = listen; });
    spy(w.log, Cleanup.prototype, 'startup', 'cleanup.startup');
    spy(w.log, ExternalChecks.prototype, 'resume', 'external.resume');
    spy(w.log, Merge.prototype, 'start', 'merge.start');
    spy(w.log, Scheduler.prototype, 'start', 'scheduler.start', () => {
      seen.push({ pending: (part(w, 'store') as Store).effects.pending().length, refs: refs(w.clone, `refs/fleet/${root}/`, `refs/heads/fleet/${root}`) });
    });
    await w.d.start();
    const calls = w.log.filter((l) => !l.includes(':'));
    for (const c of ['resumeEffects', 'external.resume', 'merge.start', 'scheduler.start']) {
      assert.equal(calls.filter((x) => x === c).length, 1, `${c} once: ${JSON.stringify(calls)}`);
      if (c !== 'scheduler.start') assert.ok(calls.indexOf(c) < calls.indexOf('scheduler.start'), `${c} before the scheduler`);
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.pending, 0, 'at the scheduler\'s start the effect settled');
    await until('the leftovers cleaned in the background', () => refs(w.clone, `refs/fleet/${root}/`, `refs/heads/fleet/${root}`).length === 0);
    assert.equal(w.log.filter((l) => l === 'cleanup.startup').length, 1);
    const at = (l: string): number => w.log.indexOf(l);
    assert.ok(at('resumeEffects') >= 0 && at('resumeEffects') < at('cleanup.startup'), `after resumeEffects: ${JSON.stringify(w.log)}`);
    assert.ok(at('server.listen:done') >= 0 && at('server.listen:done') < at('cleanup.startup'), `after listen: ${JSON.stringify(w.log)}`);
    assert.ok((part(w, 'store') as Store).issues.open('owner').some((i) => i.title === 'seeded'), 'the resumed effect raised its issue');
  });

  it('W4: a pipeline closing after the snapshot taken before listen is not touched by the startup pass', async () => {
    let early = 0;
    let late = 0;
    const w = await world({
      seed: (store, s) => {
        const head = sh(s.clone, ['rev-parse', 'refs/heads/main']).trim();
        early = seedPipeline(store, { account: 'owner', template: 'software', project: KEY });
        store.db.prepare("UPDATE pipelines SET state = 'cancelled' WHERE root = ?").run(early);
        store.db.prepare("UPDATE tasks SET state = 'cancelled' WHERE id = ?").run(early);
        late = seedPipeline(store, { account: 'owner', template: 'software', project: KEY });
        for (const r of [early, late]) sh(s.clone, ['update-ref', `refs/heads/fleet/${r}`, head]);
      },
    });
    // Committed closed once the pass has begun, its cleanup effect not issued: as engine.ts leaves it between effects.
    spy(w.log, Cleanup.prototype, 'startup', 'cleanup.startup', () => {
      (part(w, 'store') as Store).db.prepare("UPDATE pipelines SET state = 'cancelled' WHERE root = ?").run(late);
    });
    await w.d.start();
    await until('the snapshot\'s pipeline cleaned', () => refs(w.clone, `refs/heads/fleet/${early}`).length === 0);
    assert.equal((part(w, 'store') as Store).pipelines.get(late)!.state, 'cancelled', 'it did close meanwhile');
    await w.d.stop();
    assert.equal(refs(w.clone, `refs/heads/fleet/${late}`).length, 1, 'left to its own cleanup effect');
  });

  it('W4: a startup cleanup that never ends holds neither start nor stop', async () => {
    const orig = Cleanup.prototype.startup;
    Cleanup.prototype.startup = () => new Promise<never>(() => {});
    try {
      const w = await world();
      await w.d.start();
      assert.ok(part(w, 'scheduler') instanceof Scheduler, 'the scheduler started');
      const t0 = Date.now();
      await w.d.stop();
      assert.ok(Date.now() - t0 < 15_000, 'bounded');
    } finally {
      Cleanup.prototype.startup = orig;
    }
  });

  it('W5, W6: facts scripted, tests launched with its LaunchSpec; shutdown stops the job with a handoff after the scheduler', async () => {
    const w = await world();
    const { launched } = fakeEsaLaunch(w);
    spy(w.log, Scheduler.prototype, 'close', 'scheduler.close');
    spy(w.log, Merge.prototype, 'stop', 'merge.stop');
    spy(w.log, ExternalChecks.prototype, 'stop', 'external.stop');
    await w.d.start();
    const store: Store = part(w, 'store');
    const cardRoot = part(w, 'engine').assign({ account: 'owner', project: KEY, template: 'software', input: CARD, created_by: 'chat' });
    part(w, 'scheduler').kick();
    const spec = await until('tests launched on the EsaBackend', () => launched[0], 30_000);

    const facts = store.tasks.byRoot(cardRoot).find((t) => t.node === 'facts')!;
    assert.equal(facts.state, 'done', 'facts answered by the ScriptedBackend');
    const factsAtt = store.attempts.byTask(facts.id).at(-1)!;
    const snaps = await until('the facts attempt\'s end snapshot (G400)', () => {
      const r = store.db.prepare('SELECT ref FROM snapshots WHERE attempt = ?').all(factsAtt.id) as { ref: string }[];
      return r.length > 0 ? r : undefined;
    });
    assert.ok(snaps[0]!.ref.startsWith(`refs/fleet/${cardRoot}/${facts.id}/${factsAtt.id}/`), snaps[0]!.ref);
    assert.deepEqual(refs(w.clone, snaps[0]!.ref), [snaps[0]!.ref]);

    assert.equal(spec.task.node, 'tests');
    assert.equal(spec.type.name, 'test-writer');
    assert.equal(spec.account, 'owner');
    assert.equal(spec.replacement, false);
    assert.equal(fs.realpathSync(spec.worktree), fs.realpathSync(path.join(w.p.worktrees, ...KEY.split('/'), String(cardRoot))));
    assert.equal(spec.artifactDir, artifactDir(w.p, spec.task.id));
    assert.equal(spec.exchangeDir, exchangeDir(w.p, spec.task.id, spec.attemptId, 1), 'the attempts row id, session 1');
    assert.deepEqual(fs.readFileSync(path.join(spec.exchangeDir, String(facts.id), 'fact-sheet.md')), fs.readFileSync(FACT_SHEET),
      '7a delivered the sender\'s artifact-dir file to <exchange>/<sender>/');
    assert.ok(spec.firstTurn.includes('fact-sheet.md') && spec.firstTurn.includes('src/add.mjs'), spec.firstTurn);
    assert.ok(!spec.firstTurn.includes('return a + b') && !spec.firstTurn.includes('returns `a + b`'), 'a manifest, never content');
    assert.deepEqual((spec as LaunchSpec & { namedPaths?: string[] }).namedPaths, namedPaths(CARD), 'G311');
    const row = store.attempts.get(spec.attemptId)!;
    assert.deepEqual([row.task, row.state, row.endpoint, row.model], [spec.task.id, 'running', 'llama-router', LOCAL_MODEL]);

    const starts = w.log.filter((l) => l.startsWith('start:')).map((l) => l.slice(6));
    const t0 = Date.now();
    await w.d.stop();
    assert.ok(Date.now() - t0 < 15_000, 'stop() resolves promptly');
    const at = w.log.findIndex((l) => l.startsWith('handle.stop:'));
    assert.ok(at >= 0, `the live job was stopped: ${JSON.stringify(w.log)}`);
    assert.equal(w.log.filter((l) => l.startsWith('handle.stop:')).length, 1);
    assert.ok(w.log.indexOf('scheduler.close') >= 0 && w.log.indexOf('scheduler.close') < at, 'the scheduler is closed first');
    const begunBefore = w.log.slice(0, at).filter((l) => l.startsWith('begin:'));
    assert.deepEqual(begunBefore, [`begin:${starts.at(-1)}`, `begin:${starts.at(-2)}`],
      `only the scheduler's component and the next (the one stopping the jobs) had begun: ${JSON.stringify(w.log)}`);
    const stops = w.log.filter((l) => l.startsWith('begin:')).map((l) => l.slice(6));
    assert.deepEqual(stops, [...starts].reverse(), 'the components stop in exact reverse of start');
    for (const c of ['merge.stop', 'external.stop']) assert.ok(w.log.includes(c), c);

    const db = new DatabaseSync(w.p.db, { readOnly: true });
    try {
      const r = db.prepare('SELECT state, handoff FROM attempts WHERE id = ?').get(spec.attemptId) as { state: string; handoff: string };
      assert.equal(r.state, 'running', 'left for the next start\'s replacement (G59)');
      assert.equal(JSON.parse(r.handoff), 'the shutdown handoff');
    } finally {
      db.close();
    }
  });

  it('W7 (R22): stop() resolves within 10 s with ESA\'s requeue timer pending after a forced revoke', async () => {
    const w = await world();
    await w.d.start();
    // ESA's requeue sleeps revoked_backoff_s on a timer close() leaves (R22); 12 s, past the 10 s bound, keeps a
    // regression visible without holding npm test for the default 300 s.
    (part(w, 'esa').cfg as Config).router.revoked_backoff_s = 12;
    const leases = part(w, 'leases');
    const lease = leases.for(LOCAL_MODEL);
    await lease.need('probe');
    const holder = `fleetd/shared:${LOCAL_MODEL}`;
    const id = await until('fleetd\'s lease granted', () => w.front.router.granted().find((l) => l.holder === holder)?.id);
    w.front.router.revoke(id, 'force', 'operator reload');
    await lease.keeper.renewOnce();
    await until('the pool saw it lost', () => leases.heldSince(LOCAL_MODEL) === null, 5000);
    const t0 = Date.now();
    await w.d.stop();
    assert.ok(Date.now() - t0 < 10_000, `stop() took ${Date.now() - t0} ms`);
  });

  it('W8: StepOnePorts is gone', () => {
    assert.equal(fs.existsSync(path.join(SRC, 'templates', 'step1-ports.ts')), false);
    const hits: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (f.endsWith('.ts') && /step1-ports|StepOnePorts/.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(SRC, f));
      }
    };
    walk(SRC);
    assert.deepEqual(hits, []);
  });
});

// =================================================================================================================
/** realClock with a settable skew on now() (store timestamps follow it), recording every setInterval period. */
class SkewClock implements Clock {
  skew = 0;
  readonly periods: number[] = [];
  now(): number { return Date.now() + this.skew; }
  setTimeout(fn: () => void, ms: number): TimerHandle { return realClock.setTimeout(fn, ms); }
  setInterval(fn: () => void, ms: number): TimerHandle { this.periods.push(ms); return realClock.setInterval(fn, ms); }
  clearTimeout(h: TimerHandle): void { realClock.clearTimeout(h); }
  clearInterval(h: TimerHandle): void { realClock.clearInterval(h); }
}

describe('W9: Haiku digests wired (3j)', () => {
  it('one Digester; the poll waits on it; a tick within the quiet period calls Haiku once and the poll serves it', async () => {
    const clock = new SkewClock();
    const calls: HaikuInput[] = [];
    const haikuCall = async (_d: unknown, i: HaikuInput): Promise<HaikuResult> => {
      calls.push(i);
      return { ok: true, text: 'HAIKU-DIGEST-TEXT', usage: [] };
    };
    const w = await world({ clock, haikuCall: haikuCall as never });
    await w.d.start();
    // Imported here, not at the top, so the rest of this file runs before src/wakes/digester.ts exists.
    const { Digester } = await import('../../src/wakes/digester.ts');
    assert.ok(part(w, 'digester') instanceof Digester, 'parts.digester');
    const store = part(w, 'store');

    const a = await call(w.p.socket, 'attach', { session_id: 'wiring-3j', cwd: w.root, account: 'owner', protocol: PROTOCOL });
    assert.equal(a.status, 200, a.text);
    const attachment = a.json.data.attachment as string;
    const root = seedPipeline(store, { account: 'owner', project: KEY });
    const task = seedTask(store, root, { node: 'implement', state: 'running' });
    store.tasks.setState(task, 'done');

    const p1 = await call(w.p.socket, 'poll_wakes', { attachment });
    assert.equal(p1.status, 200, p1.text);
    assert.deepEqual(p1.json.data.wakes, [], 'the digester\'s render: wait (a plain renderer would cut a wake now)');

    const quietMs = 5_000;   // policy.haiku.digest_quiet_ms's default; the stack config does not set it
    clock.skew += quietMs;
    // Poll as the mod does (it keeps the attachment live) until the digest wake comes. The tick period is pinned
    // at <= 1 s (test review 2), so the wake comes within one period plus the call: bound at 1 s + 2 s.
    const tickMs = 1_000;
    const started = Date.now();
    let wakes: { text: string; roots: number[] }[] = [];
    while (wakes.length === 0 && Date.now() - started < tickMs + 2_000) {
      await new Promise((r) => setTimeout(r, 200));
      const p = await call(w.p.socket, 'poll_wakes', { attachment });
      assert.equal(p.status, 200, p.text);
      wakes = p.json.data.wakes;
    }
    assert.ok(Date.now() - started < tickMs + 2_000, 'ticked within one period of the quiet time passing');
    assert.ok(clock.periods.some((ms) => ms <= tickMs), 'the digester ticks every 1 s or less');
    const digests = calls.filter((c) => c.purpose === 'digest');
    assert.equal(digests.length, 1, 'one stubbed digest call');
    assert.equal(digests[0]!.account, 'owner');
    assert.ok(digests[0]!.system.startsWith(fs.readFileSync(path.join(STACK_CONFIG, 'prompts', 'haiku.md'), 'utf8').trim()), 'the haiku prompt heads the call');
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]!.text, 'HAIKU-DIGEST-TEXT', 'the poll serves the prepared text');
    assert.deepEqual(wakes[0]!.roots, [root]);
  });
});
