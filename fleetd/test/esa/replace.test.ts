// Sub-item 5a: harness questions, stop with a handoff, replacements (STEP-2-PLAN §2.1, §3 5a bullets 2–4; DESIGN §0
// attempt; §2a X9, X10, R6, R11, R15; §4 Escalation, Loop detection; §5 Paused, Endpoint outage; §6 Replacement;
// §11a local worker; G29, G39, G59; BUILD-STATUS G96). Questions (bullet 1) are in questions.test.ts; the rig is
// test/esa/backend-rig.ts; 1c's rules are in the headers of backend.test.ts and backend-endings.test.ts.
//
// Seam (new; the tests call nothing else that is new):
//   src/esa/replace.ts
//     export type StopHandoff = 'model' | 'file';
//     export function stopMode(state: ReturnType<AttemptHandle['state']>, resident: boolean): StopHandoff;
//     export interface StopDeps { store: Store; resident: (model: string) => boolean }
//     export function stopAttempt(d: StopDeps, handle: AttemptHandle): Promise<string | undefined>;
//     export function workersPort(d: StopDeps & { backend: Pick<AgentBackend, 'live'> }):   // every backend's live()
//       Pick<Ports, 'stopTask' | 'deliverAnswer'>;               // FleetPorts' workers sub-port (1c's comment: 5a adds stopTask)
//     export function replacementFor(store: Store, task: TaskId): { attemptId: number; attemptN: number; handoff?: string };
//     export interface RestartDeps { store: Store; engine: Pick<TemplateEngine, 'handle'>; paths: Paths }
//     export function replaceAfterRestart(d: RestartDeps): Promise<TaskId[]>;
//     export const ROUTER_ENDINGS_CAP: number;                   // 3: G200 proposes policy.json `router_endings_cap`
//   src/esa/handoff-file.ts (G59; ESA's dist/handoff.js imported by file: URL until R18 exports it)
//     export const RESTART_WHY: string;                          // the `why` of a handoff built after a restart
//     export function esaJobDir(esaState: string, esaJob: string): string;   // <esaState>/jobs/<esaJob>
//     export function handoffFromJob(esaState: string, esaJob: string, why: string): Promise<string | undefined>;
//   src/esa/backend.ts: behaviour only (below); EsaBackendDeps.monitor widens to Pick<RouterMonitor, 'reportJobError' |
//     'canLaunch'>. The handoff is written to attempts.handoff (an AttemptRepo addition is the implementer's choice).
//
// Rules pinned here:
//   H1 handoffFromJob reads <esaState>/jobs/<esaJob>/job.json (ESA writes it on every change, job.js touch()) and
//      returns ESA's buildFallbackHandoff(readMessages(t), why) for t the last of its `transcripts` that exists; no
//      job.json, no transcript, or unparsable JSON → undefined. A transcript outside that job's sessions/ dir, and
//      an esaJob that is not one path segment, are never read (the job dir is ESA's, not the worker's to point).
//   S1 stopMode (X9, R6; §5 Paused): 'model' only for a running job whose model is resident; 'file' for held,
//      waiting, parked (a question or a grey-zone call) and for a running job whose model is not resident, so a stop
//      never swaps a model in. stopAttempt asks resident() about the attempts row's model, calls handle.stop once with
//      that mode, writes the handoff ESA returns to the attempts row (whatever its state) and returns it; an ended
//      handle is not stopped; no handoff from ESA leaves the row's handoff as it was.
//   S2 workersPort.stopTask(task, why, key) (the engine's `stop` effect: cancel, superseded): the task's live handle
//      is stopped as S1; a key already seen, and a task with no live job, do nothing. One esa.stop per job: a later
//      call from the stopped job is denied (1c's stale path) without a second stop.
//   S3 workersPort.deliverAnswer(task, answer, key): every live handle of the task (backend.live() is every backend's,
//      so a Claude agent's as an ESA job's) gets handle.reply(text), the answer as is when a string, else as JSON; a key
//      already seen does nothing; no live attempt: logged and dropped.
//   G1 A harness question (`from: 'harness'`, R15: pi failed to start twice): fleetd replies 'cancel', never 'retry'
//      (ESA already retried once), and asks no person: no engine question, no park (G39). ESA emits the question's
//      first snapshots before it can take the answer (job.js askHarness sets harnessWaiter after them; a reply then
//      comes back 'queued'), so the reply is never sent from inside ESA's emit and is repeated at each snapshot of
//      that question until one comes back 'answered' (G203; seen in J3 of the integration file).
//   G2 The cancel ending that follows is the attempt failure: attempt-failed 'harness' with that ending's handoff when
//      it has one (R11), once; retried under max_attempts, escalated (attempts exhausted) at the last (§4 Escalation).
//      ESA's end() emits the stopped or cancelled state before it sets the result, so a terminal stopped/cancelled
//      snapshot with no result is not the ending: the one carrying the result is (G202, amends 1c's "ended by its
//      state", whose comment assumed ESA always sets the result first).
//   O1 A router or auth ending writes its handoff to the attempts row, which stays running (G29, X10); 1c's outage
//      (no attempt used, task requeued, monitor told) is unchanged.
//   O2 replacementFor(store, task): the task's running attempts row (id, n) and its handoff, for 8b's LaunchSpec after
//      claim says replacement; throws when the task has none. Launched with them and replacement: true, the delegate
//      carries the handoff (X10), no attempts row is added, failed_attempts is unchanged, and the new job's calls
//      check against the same attempts row (so its approvals, streak and rows stay the attempt's).
//   C1 G96, decided here as 5a's (the outage → replacement loop is 5a's): a router ending that arrives while
//      monitor.canLaunch() is true counts against its attempts row, across its replacement jobs; the
//      ROUTER_ENDINGS_CAP-th is attempt-failed 'harness' with its handoff instead of an outage (an attempt used).
//      The monitor is told of every one (N5). canLaunch() is read before the ending is reported (a report can itself
//      take the monitor down). Router endings while the monitor cannot launch, and auth endings, never count.
//   R1 replaceAfterRestart (G59, §11a; 8b calls it after resumeEffects): each running attempts row whose task is
//      running gets its handoff, the one already on the row (a /fleet stop's, O1's) else handoffFromJob(paths.
//      esaState, the esa_job of its latest sessions row that has one, RESTART_WHY); the task is requeued with no
//      attempt used (queued, failed_attempts unchanged, the row still running, no second row); returns those tasks.
//      With no session ever started the row keeps no handoff and the task is still requeued. A replacement launch
//      clears the row's handoff (it has been handed on), so a later restart builds from the newest job's transcripts.
//   P1 (implementation review item 1) A replacement clears the row's handoff at its job's first tool_result or text,
//      not when its delegate returns; a replacement that ends (or is stopped) before any progress hands on the note
//      it carried, not ESA's fallback over its idle session: an outage leaves the carried note on the row, an attempt
//      failure carries it, and a restart keeps it.
//   K1 (review item 3) A stop whose esa.stop rejects leaves the job unstopped: the stale path stops it later, and a
//      later stopAttempt asks again.
//   H2 (review item 4) A transcript over TRANSCRIPT_MAX_BYTES is never read: the one before it is used.
//   T1 A recorded approval allows one matching call (§6 Replacement): an ask approved once while no live check waits
//      (a new gate) leaves a replacement approval for (task, attempts row, tool, normalised input); the replacement
//      job's first such call is allowed with no ask (takeReplacement), the next identical call asks again.
//   R2 (4k, G59, G445; §11a "dies with fleetd, then re-run if stateless, else replaced from its handoff") the claude
//      branch of replaceAfterRestart: a running attempts row with endpoint 'anthropic' and no handoff gets 4h's
//      transcriptHandoff(sessionPaths(paths, task, row.n, seq).configDir, RESTART_WHY, { sessionId }) for the
//      attempt's latest sessions row (its seq; its engine_session_id as sessionId when set), when that yields one;
//      a row whose task is a check (fn 'check': a judge, Fable answering a question) gets none, since its output is
//      discarded and it is re-run; no session, or nothing in the transcript, leaves no handoff. Every such task is
//      requeued with no attempt used, as R1. A handoff already on the row (a stop's) wins. ESA rows are R1's.
//      When the row's account token is readable (readToken(paths, row.account)), the handoff is built with its
//      secretForms as `secrets`, so a token the transcript holds is cut (G453; 4k test review).
//
// D-P19(6) (owner 2026-11-11, closing G201/G616): at a restart a parked attempt (needs-approval, needs-input) gets its
// handoff but stays parked, its ask or question open; a late approve or deny (the gate) or answer (S4) appends the
// answer to the handoff and requeues the task, so the replacement's first turn carries it (§6 Replacement).
// Left open: an `assigned`
// task at restart; where a loop stop's handoff reaches tasks.handoff for the next attempt (7b); a cancel paying for a
// 'model' handoff it discards (DESIGN §4 says cancellation asks for one); the C1 count across a fleetd restart; the
// replacement job's WorkerEvent `session` numbering (5b); G202's downside: if ESA's end() never reaches its
// result-bearing snapshot (teardown throws), the handle never ends; bounding that wait is the implementer's.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ROUTER_ENDINGS_CAP, replaceAfterRestart, replacementFor, stopAttempt, stopMode, workersPort,
} from '../../src/esa/replace.ts';
import { RESTART_WHY, TRANSCRIPT_MAX_BYTES, esaJobDir, handoffFromJob } from '../../src/esa/handoff-file.ts';
import { HANDOFF_HEADER, transcriptHandoff } from '../../src/anthropic/handoff.ts';
import { sessionPaths } from '../../src/anthropic/launch.ts';
import { REDACTED } from '../../src/anthropic/redact.ts';
import { FAKE_TOKEN } from '../helpers/fake-claude.ts';
import { cardAt, latest } from '../templates/harness-4d.ts';
import { EsaBackend } from '../../src/esa/backend.ts';
import { LeasePool } from '../../src/esa/leases.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import { inputKeyOf } from '../../src/policy/keys.ts';
import type { RouterMonitor } from '../../src/router/monitor.ts';
import type { LaunchSpec } from '../../src/backends/types.ts';
import type { DelegateSpec, ReplyResponse } from 'external-subagents/core';
import { fsTreeView } from '../helpers/tree-view.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';
import { treeHashStub } from '../helpers/tree-hash.ts';
import { run } from '../templates/harness-4d.ts';
import { FILE, FakeEsaEngine, MODEL, REV, SpyGate, launchTests, plain, rig, settle, type Launched, type Rig } from './backend-rig.ts';

const GREY = { command: 'npm publish' };
const ROW_MODEL = 'Qwen3.8-27B';   // S1: the attempts row's model, set apart from the type's profile model   // grey for the basic implementer type (backend.test.ts P3)
const ESA_HANDOFF_JS = pathToFileURL(path.resolve(import.meta.dirname, '../../../node_modules/external-subagents/dist/handoff.js')).href;
type EsaHandoff = { readMessages(f: string): unknown[]; buildFallbackHandoff(m: unknown[], why: string): string };
const forTask = (r: Rig, task: number) => r.handled.filter((e) => 'task' in e && e.task === task);
const stops = (esa: FakeEsaEngine) => esa.calls.filter((c) => c.m === 'stop');

/** A pi session file and job.json for `job` under ESA's state dir, as job.js writes them; returns the transcript. */
function esaJob(esaState: string, job: string, said: string, session = 1): string {
  const file = path.join(esaJobDir(esaState, job), 'sessions', String(session), `2026-10-28_${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const msg = (message: unknown) => JSON.stringify({ type: 'message', message });
  fs.writeFileSync(file, [JSON.stringify({ type: 'session', id: `s${session}` }), msg({ role: 'user', content: 'Write the tests.' }),
    msg({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: 'src/a.ts' } }] }),
    msg({ role: 'assistant', content: [{ type: 'text', text: said }] }), '{"type":"message","mess'].join('\n'));
  const jj = path.join(esaJobDir(esaState, job), 'job.json');
  const prev = fs.existsSync(jj) ? (JSON.parse(fs.readFileSync(jj, 'utf8')) as { transcripts: string[] }).transcripts : [];
  fs.writeFileSync(jj, JSON.stringify({ id: job, state: 'running', transcripts: [...prev, file] }));
  return file;
}

async function expected(file: string, why = RESTART_WHY): Promise<string> {
  const esa = (await import(ESA_HANDOFF_JS)) as EsaHandoff;
  return esa.buildFallbackHandoff(esa.readMessages(file), why);
}

/** A fresh EsaBackend, ESA engine and gate over the rig's store and engine: fleetd after a restart. */
async function restarted(r: Rig) {
  const esa = new FakeEsaEngine();
  // ESA's job ids are random; the fake numbers from j-fake1 in every engine, so skip past the first process's ids.
  for (let i = 0; i < 10; i++) await esa.delegate({ kind: 'code', task: 'skipped' } as DelegateSpec);
  esa.delegated.splice(0);
  const gate = new SpyGate({ store: r.h.store, config: () => r.h.cfg, clock: r.h.clock, engine: r.h.engine,
    citations: createCitationValidator(), tree: () => fsTreeView(r.dirs.worktree, REV) });
  const backend = new EsaBackend({ esa: esa.asEngine(), leases: new LeasePool({ esa: esa.asEngine(), clock: r.h.clock }), gate,
    engine: r.h.engine, store: r.h.store, monitor: r.monitor as unknown as RouterMonitor, config: () => r.h.cfg, paths: r.p,
    clock: r.h.clock, emit: () => {}, ...treeHashStub() });
  return { esa, gate, backend };
}

/** Claim the requeued task (a replacement), then launch it from replacementFor on `on` (default the rig's). */
async function relaunch(r: Rig, l: Launched, on: { esa: FakeEsaEngine; backend: EsaBackend } = r) {
  assert.deepEqual(await run(r.h, l.task.id), { attempt: l.spec.attemptN, replacement: true }, 'harness: a replacement claim');
  const f = replacementFor(r.h.store, l.task.id);
  const spec: LaunchSpec = { ...l.spec, task: r.h.store.tasks.get(l.task.id)!, attemptId: f.attemptId, attemptN: f.attemptN,
    replacement: true, ...(f.handoff !== undefined ? { handoff: f.handoff } : {}) };
  if (f.handoff === undefined) delete spec.handoff;
  const before = on.esa.delegated.length;
  const handle = await on.backend.launch(spec);
  return { f, handle, job: on.esa.delegated[before]!.job, delegated: on.esa.delegated[before]!.spec };
}

describe('the handoff from a job\'s transcripts (H1)', () => {
  it('ESA\'s fallback handoff over the last listed transcript that exists', async () => {
    const st = tmpDir('fleetd-handoff-');
    esaJob(st, 'j-a', 'first session');
    const second = esaJob(st, 'j-a', 'Added the empty-input test; the null case is next.', 2);
    assert.ok(RESTART_WHY.trim().length > 0);
    assert.equal(await handoffFromJob(st, 'j-a', RESTART_WHY), await expected(second));
    const third = path.join(esaJobDir(st, 'j-a'), 'sessions', '3', 'gone.jsonl');
    const jj = path.join(esaJobDir(st, 'j-a'), 'job.json');
    fs.writeFileSync(jj, JSON.stringify({ transcripts: [...JSON.parse(fs.readFileSync(jj, 'utf8')).transcripts, third] }));
    assert.equal(await handoffFromJob(st, 'j-a', 'why'), await expected(second, 'why'), 'a missing last one is skipped');
  });

  it('H2: a transcript over TRANSCRIPT_MAX_BYTES is skipped for the one before it', async () => {
    const st = tmpDir('fleetd-handoff-');
    const first = esaJob(st, 'j-big', 'the first session\'s words');
    const big = esaJob(st, 'j-big', 'the second', 2);
    fs.appendFileSync(big, `\n${'x'.repeat(TRANSCRIPT_MAX_BYTES)}\n`);
    assert.ok(fs.statSync(big).size > TRANSCRIPT_MAX_BYTES, 'harness: oversized');
    assert.equal(await handoffFromJob(st, 'j-big', RESTART_WHY), await expected(first));
  });

  it('nothing to read → undefined; paths outside the job\'s sessions dir are never read', async () => {
    const st = tmpDir('fleetd-handoff-');
    assert.equal(await handoffFromJob(st, 'j-none', RESTART_WHY), undefined, 'no job.json');
    fs.mkdirSync(esaJobDir(st, 'j-empty'), { recursive: true });
    fs.writeFileSync(path.join(esaJobDir(st, 'j-empty'), 'job.json'), JSON.stringify({ transcripts: [] }));
    assert.equal(await handoffFromJob(st, 'j-empty', RESTART_WHY), undefined, 'no transcript');
    fs.mkdirSync(esaJobDir(st, 'j-torn'), { recursive: true });
    fs.writeFileSync(path.join(esaJobDir(st, 'j-torn'), 'job.json'), '{"transcripts": [');
    assert.equal(await handoffFromJob(st, 'j-torn', RESTART_WHY), undefined, 'unparsable job.json');
    const other = esaJob(st, 'j-other', 'another job\'s words');
    fs.mkdirSync(esaJobDir(st, 'j-evil'), { recursive: true });
    for (const t of [other, path.join(esaJobDir(st, 'j-evil'), 'sessions', '..', '..', 'j-other', 'sessions', '1', path.basename(other))]) {
      fs.writeFileSync(path.join(esaJobDir(st, 'j-evil'), 'job.json'), JSON.stringify({ transcripts: [t] }));
      assert.equal(await handoffFromJob(st, 'j-evil', RESTART_WHY), undefined, `not read: ${t}`);
    }
    // Each of these names j-other's dir (or the jobs dir) once joined: refused, not normalised into it.
    for (const job of ['../jobs/j-other', 'x/../j-other', 'j-other/', './j-other', '.', '..', '']) {
      assert.equal(await handoffFromJob(st, job, RESTART_WHY), undefined, JSON.stringify(job));
    }
  });
});

describe('stop with a handoff (S1, S2)', () => {
  it('S1: stopMode: model only for a running job on a resident model', () => {
    const rows = [['running', true, 'model'], ['running', false, 'file'], ['held', true, 'file'], ['waiting', true, 'file'],
      ['parked', true, 'file'], ['held', false, 'file']] as const;
    for (const [state, resident, want] of rows) assert.equal(stopMode(state, resident), want, `${state}, resident ${resident}`);
  });

  const cases: [string, boolean, (r: Rig, l: Launched) => void, 'model' | 'file'][] = [
    ['running, resident', true, () => {}, 'model'],
    ['running, not resident', false, () => {}, 'file'],
    ['held', true, (r, l) => { r.esa.event(l.job, { type: 'held' }); }, 'file'],
    ['waiting on a question', true, (r, l) => { r.esa.ask(l.job, { id: 'q-1', text: 'Which one?' }); }, 'file'],
    ['parked on a grey-zone call', true, (r, l) => { r.esa.event(l.job, { type: 'policy_parked', tool: 'bash', call_id: 'c-g' }); }, 'file'],
  ];
  for (const [name, resident, before, mode] of cases) {
    it(`S1: ${name} → '${mode}'; the handoff on the attempts row and returned`, async () => {
      const r = rig();
      const l = await launchTests(r);
      // The attempts row's resolved model, not the type's profile model, is the one asked about (§3 attempt record).
      r.h.store.db.prepare('UPDATE attempts SET model = ? WHERE id = ?').run(ROW_MODEL, l.attemptId);
      assert.notEqual(ROW_MODEL, MODEL);
      before(r, l);
      await settle();
      const asked: string[] = [];
      const h = await stopAttempt({ store: r.h.store, resident: (m: string) => { asked.push(m); return resident; } }, l.handle);
      assert.deepEqual(stops(r.esa), [{ m: 'stop', id: l.job, opts: { handoff: mode } }]);
      assert.equal(h, 'the stop handoff');
      assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, 'the stop handoff');
      assert.ok(asked.every((m) => m === ROW_MODEL), `asked only about the row's model: ${asked}`);
      if (name.startsWith('running')) assert.ok(asked.length > 0, 'a running job\'s mode depends on residency');
    });
  }

  it('S1: an ended handle is not stopped; no handoff from ESA leaves the row as it was', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.stopHandoff = undefined;
    assert.equal(await stopAttempt({ store: r.h.store, resident: () => true }, l.handle), undefined);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, null);
    r.esa.end(l.job, 'stopped', { ended_by: 'stop' });
    await settle();
    assert.equal(await stopAttempt({ store: r.h.store, resident: () => true }, l.handle), undefined);
    assert.equal(stops(r.esa).length, 1, 'only the first');
  });

  it('K1: a stop whose esa.stop rejects: asked again later, and the stale path still stops the job', async () => {
    const failing = (r: Rig) => {
      const orig = r.esa.stop.bind(r.esa);
      r.esa.stop = async (id: string, opts?: { handoff?: 'model' | 'file' }) => {
        r.esa.calls.push({ m: 'stop', id, opts });
        throw new Error('stop failed');
      };
      return () => { r.esa.stop = orig; };
    };
    const r = rig();
    const l = await launchTests(r);
    const restore = failing(r);
    await assert.rejects(stopAttempt({ store: r.h.store, resident: () => true }, l.handle));
    restore();
    assert.equal(await stopAttempt({ store: r.h.store, resident: () => true }, l.handle), 'the stop handoff', 'asked again');
    assert.equal(stops(r.esa).length, 2);

    const r2 = rig();
    const m = await launchTests(r2);
    const restore2 = failing(r2);
    await assert.rejects(stopAttempt({ store: r2.h.store, resident: () => true }, m.handle));
    restore2();
    await r2.h.engine.handle({ kind: 'cancel', task: m.cardRoot });   // ends the row; the rig's ports stop nothing
    await settle();
    assert.ok(typeof (await r2.esa.run(m.job, 'bash', { command: 'echo still here' })) === 'object', 'harness: a stale call');
    await settle();
    assert.equal(stops(r2.esa).length, 2, 'the stale path stopped the job the failed stop left running');
  });

  it('S2: stopTask: the task\'s live job stopped once per job and key; nothing without a live job', async () => {
    const r = rig();
    const other = await launchTests(r);   // another card's live job: never the one stopped
    const l = await launchTests(r);
    assert.notEqual(other.task.id, l.task.id);
    const port = workersPort({ store: r.h.store, resident: () => true, backend: r.backend });
    r.h.ports.stopTask = (t, why, key?: number) => port.stopTask(t, why, key);
    await r.h.engine.handle({ kind: 'cancel', task: l.cardRoot });   // the pipeline's cancel stops its running task
    await settle();
    assert.deepEqual(stops(r.esa), [{ m: 'stop', id: l.job, opts: { handoff: 'model' } }]);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'cancelled', 'harness: the engine ended the row first');
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, 'the stop handoff');
    const key = Number((r.h.store.db.prepare("SELECT id FROM effects WHERE op LIKE '%\"stop\"%'").get() as { id: number }).id);
    port.stopTask(r.h.store.tasks.get(l.task.id)!, 'cancel', key);
    const v = await r.esa.run(l.job, 'bash', { command: 'echo still here' });
    assert.ok(typeof v === 'object' && v.deny === true, 'the stopped job\'s call is denied');
    r.esa.end(l.job, 'stopped', { ended_by: 'stop', handoff: 'h' });
    await settle();
    port.stopTask(r.h.store.tasks.get(l.cardRoot)!, 'superseded', key + 1000);
    await settle();
    assert.equal(stops(r.esa).length, 1, 'one esa.stop in all');
    assert.deepEqual(stops(r.esa).map((c) => c.id), [l.job], 'only the cancelled task\'s job');
    assert.equal(other.handle.state(), 'running');
    assert.equal(r.h.store.attempts.get(other.attemptId)?.state, 'running');
    assert.ok(r.backend.live().includes(other.handle));
  });

  it("S4: deliverAnswer with no live attempt on a running task (its session gone): the answer joins the handoff, the task is requeued", async () => {
    const r = rig();
    const l = await launchTests(r);
    const requeued: [number, string][] = [];
    const port = workersPort({ store: r.h.store, resident: () => true, backend: { live: () => [] }, requeue: (t, why) => { requeued.push([t, why]); } });
    r.h.store.attempts.setHandoff(l.attemptId, 'halfway');
    port.deliverAnswer(r.h.store.tasks.get(l.task.id)!, 'use the v2 API', 9);
    port.deliverAnswer(r.h.store.tasks.get(l.task.id)!, 'use the v2 API', 9);
    assert.deepEqual(requeued, [[l.task.id, 'its question was answered after its session ended']], 'once per key');
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, 'halfway\n\nfleetd: your question was answered after your session ended: use the v2 API');
  });

  it("S3: deliverAnswer: the task's live attempt of any backend gets the answer by its handle's reply, once per key", async () => {
    const r = rig();
    const other = await launchTests(r);
    const l = await launchTests(r);
    const replies: { attempt: number; text: string }[] = [];
    const claudeLike = { ...l.handle, reply: async (text: string) => { replies.push({ attempt: l.attemptId, text }); } };
    const port = workersPort({ store: r.h.store, resident: () => true, backend: { live: () => [other.handle, claudeLike] } });
    port.deliverAnswer(r.h.store.tasks.get(l.task.id)!, { pick: 'b' }, 7);
    port.deliverAnswer(r.h.store.tasks.get(l.task.id)!, { pick: 'b' }, 7);
    await settle();
    assert.deepEqual(replies, [{ attempt: l.attemptId, text: '{"pick":"b"}' }], 'one reply, the answer as JSON text');
    assert.deepEqual(r.esa.calls.filter((c) => c.m === 'reply'), [], "the other task's job is not answered");
    const esaPort = workersPort({ store: r.h.store, resident: () => true, backend: r.backend });
    esaPort.deliverAnswer(r.h.store.tasks.get(other.task.id)!, 'Yes: cover it.');
    await settle();
    assert.deepEqual(r.esa.calls.filter((c) => c.m === 'reply'), [{ m: 'reply', id: other.job, text: 'Yes: cover it.' }], 'an ESA job by the same path');
  });
});

describe('a harness question (G1, G2)', () => {
  const HQ = { id: 'h1', text: 'pi failed to start twice (pi exited (code 1)).', options: ['retry', 'cancel'], from: 'harness' as const };

  it('G1, G2: fleetd replies cancel until ESA takes it; the cancel ending is attempt-failed harness with its handoff', async () => {
    const r = rig();
    const l = await launchTests(r);
    const statuses: ReplyResponse['status'][] = ['queued', 'answered'];
    const replies: { text: string; inEmit: boolean }[] = [];
    let inEmit = false;
    r.esa.reply = async (id: string, text: string): Promise<ReplyResponse> => {
      replies.push({ text, inEmit });
      return { job: id, status: statuses.shift() ?? 'answered', snapshot: r.esa.snap(id, 'waiting_input') };
    };
    const ask = async () => { inEmit = true; r.esa.ask(l.job, HQ); inEmit = false; await settle(); };
    await ask();   // ESA emits the question before it can take the answer (job.js askHarness): 'queued'
    await ask();   // its next snapshot of the same question: answered
    await ask();
    assert.deepEqual(replies, [{ text: 'cancel', inEmit: false }, { text: 'cancel', inEmit: false }]);
    assert.equal(r.handled.filter((e) => e.kind === 'question').length, 0, 'no person asked');
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'running');
    assert.notEqual(l.handle.state(), 'parked');
    r.esa.emit('job', r.esa.snap(l.job, 'cancelled'));   // ESA's end() sets the state before the result
    await settle();
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel', handoff: 'h-harness' });
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel', handoff: 'h-harness' });
    await settle();
    assert.deepEqual(forTask(r, l.task.id).map((e) => plain(e)),
      [{ kind: 'attempt-failed', task: l.task.id, failure: 'harness', handoff: 'h-harness' }]);
    const t = r.h.store.tasks.get(l.task.id)!;
    assert.equal(t.failed_attempts, 1);
    assert.equal(t.state, 'queued', 'retried under max_attempts (2)');
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'failed');
  });

  it('G2: at the last attempt it escalates; with no session run there is no handoff', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.h.store.tasks.update(l.task.id, { max_attempts: 1 });
    r.esa.ask(l.job, HQ);
    await settle();
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel' });
    await settle();
    assert.deepEqual(forTask(r, l.task.id).filter((e) => e.kind === 'attempt-failed').map((e) => plain(e)),
      [{ kind: 'attempt-failed', task: l.task.id, failure: 'harness' }]);
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'escalated');
  });
});

describe('outage endings and the replacement (O1, O2, C1)', () => {
  for (const cls of ['router', 'auth'] as const) {
    it(`O1, O2: error/${cls}: the handoff on the running row; the replacement carries it on the same attempt`, async () => {
      const r = rig();
      const l = await launchTests(r);
      r.esa.end(l.job, 'failed', { ended_by: 'error', error: { class: cls, message: 'down' }, handoff: `h-${cls}` });
      await settle();
      const row = r.h.store.attempts.get(l.attemptId)!;
      assert.deepEqual([row.state, row.handoff], ['running', `h-${cls}`]);
      assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'queued');
      const x = await relaunch(r, l);
      assert.deepEqual(x.f, { attemptId: l.attemptId, attemptN: l.spec.attemptN, handoff: `h-${cls}` });
      assert.equal(x.delegated.handoff, `h-${cls}`);
      assert.notEqual(x.job, l.job);
      assert.equal(r.h.store.attempts.byTask(l.task.id).length, 1, 'no attempts row added');
      assert.equal(r.h.store.tasks.get(l.task.id)?.failed_attempts, 0);
      await r.esa.run(x.job, 'read', { path: 'src/a.ts' });
      assert.equal(r.gate.checks.at(-1)?.ref.attempt, l.attemptId, 'the new job checks against the same row');
    });
  }

  it('P1: a replacement with no progress hands on the note it carried, not its idle session\'s fallback', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.end(l.job, 'failed', { ended_by: 'error', error: { class: 'auth', message: 'down' }, handoff: 'h-carried' });
    await settle();
    const a = await relaunch(r, l);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, 'h-carried', 'not cleared at the delegate\'s return');
    r.esa.event(a.job, { type: 'session_start', conversation_id: 'c-2' });
    r.esa.end(a.job, 'failed', { ended_by: 'error', error: { class: 'auth', message: 'down' }, handoff: 'h-idle' });
    await settle();
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, 'h-carried', 'an outage leaves the carried note');
    const b = await relaunch(r, l);
    assert.equal(b.delegated.handoff, 'h-carried');
    r.esa.end(b.job, 'failed', { ended_by: 'error', error: { class: 'harness', message: 'pi exited' }, handoff: 'h-idle' });
    await settle();
    assert.deepEqual(plain(forTask(r, l.task.id).at(-1)),
      { kind: 'attempt-failed', task: l.task.id, failure: 'harness', handoff: 'h-carried' }, 'an attempt failure carries it');
  });

  it('O2: replacementFor throws for a task with no running attempt', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.end(l.job, 'done', { ended_by: 'no_result' });
    await settle();
    assert.throws(() => replacementFor(r.h.store, l.task.id));
  });

  for (const [name, cls, up, counts] of [['router, monitor up', 'router', true, true], ['router, monitor down', 'router', false, false],
    ['auth, monitor up', 'auth', true, false]] as const) {
    it(`C1 (G96): ${name}: ${counts ? 'the cap-th ending uses an attempt' : 'never counts'}`, async () => {
      const r = rig();
      // The real monitor counts a reported router error toward down: the report itself may take it down, so the
      // ending counts by canLaunch() as read before it is reported (the monitor is back up by the next ending).
      let reported = false;
      const report = r.monitor.reportJobError.bind(r.monitor);
      r.monitor.reportJobError = (e) => { report(e); reported = true; };
      r.monitor.canLaunch = () => up && !reported;
      const l = await launchTests(r);
      let job = l.job;
      for (let k = 1; k <= ROUTER_ENDINGS_CAP; k++) {
        if (k > 1) {
          job = (await relaunch(r, l)).job;
          await r.esa.run(job, 'read', { path: FILE });   // progress: its own ending's handoff counts (review item 1)
        }
        reported = false;
        r.esa.end(job, 'failed', { ended_by: 'error', error: { class: cls, message: `down ${k}` }, handoff: `h${k}` });
        await settle();
      }
      const last = forTask(r, l.task.id).at(-1);
      assert.equal(r.monitor.reports.length, ROUTER_ENDINGS_CAP, 'the monitor told of every one');
      if (!counts) {
        assert.deepEqual(last, { kind: 'outage', task: l.task.id });
        assert.equal(r.h.store.tasks.get(l.task.id)?.failed_attempts, 0);
        return;
      }
      assert.equal(forTask(r, l.task.id).filter((e) => e.kind === 'outage').length, ROUTER_ENDINGS_CAP - 1);
      assert.deepEqual(plain(last), { kind: 'attempt-failed', task: l.task.id, failure: 'harness', handoff: `h${ROUTER_ENDINGS_CAP}` });
      assert.equal(r.h.store.tasks.get(l.task.id)?.failed_attempts, 1);
      assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'failed');
    });
  }
});

describe('after a restart (R1, T1)', () => {
  it('R1: the handoff from the job\'s transcripts, the task requeued with no attempt used, then replaced', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    await settle();
    const file = esaJob(r.p.esaState, l.job, 'Wrote two of the three tests.');
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [l.task.id]);
    const want = await expected(file);
    const row = r.h.store.attempts.get(l.attemptId)!;
    assert.deepEqual([row.state, row.handoff], ['running', want]);
    const t = r.h.store.tasks.get(l.task.id)!;
    assert.deepEqual([t.state, t.failed_attempts], ['queued', 0]);
    const rs = await restarted(r);
    const x = await relaunch(r, l, rs);
    assert.equal(x.delegated.handoff, want);
    assert.equal(r.h.store.attempts.byTask(l.task.id).length, 1);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, want, 'kept until the replacement makes progress');
    await rs.esa.run(x.job, 'read', { path: FILE });
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, null, 'the replacement launch cleared it');
  });

  it('R1: a second restart builds from the replacement job, the latest session that names a job', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    await settle();
    esaJob(r.p.esaState, l.job, 'the first job\'s words');
    await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p });
    const x = await restarted(r);
    const n = await relaunch(r, l, x);
    x.esa.event(n.job, { type: 'session_start', conversation_id: 'c-2' });
    await x.esa.run(n.job, 'read', { path: FILE });   // progress: the carried handoff is handed on (review item 1)
    await settle();
    assert.notEqual(n.job, l.job, 'harness: distinct job ids');
    const file = esaJob(r.p.esaState, n.job, 'the replacement job\'s words');
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [l.task.id]);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, await expected(file));
  });

  it('P1: a restart after a replacement that made no progress keeps the note it carried', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.end(l.job, 'failed', { ended_by: 'error', error: { class: 'auth', message: 'down' }, handoff: 'h-carried' });
    await settle();
    const n = await relaunch(r, l);
    r.esa.event(n.job, { type: 'session_start', conversation_id: 'c-2' });
    await settle();
    esaJob(r.p.esaState, n.job, 'nothing done yet');
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [l.task.id]);
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, 'h-carried');
  });

  it('R1: a handoff already on the row wins; with no session ever started the task is still requeued', async () => {
    const r = rig();
    const a = await launchTests(r);
    r.esa.event(a.job, { type: 'session_start', conversation_id: 'c-1' });
    esaJob(r.p.esaState, a.job, 'transcript words');
    await stopAttempt({ store: r.h.store, resident: () => true }, a.handle);   // /fleet stop: the row stays running
    r.esa.end(a.job, 'stopped', { ended_by: 'stop', handoff: 'the stop handoff' });
    await settle();
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [a.task.id]);
    assert.equal(r.h.store.attempts.get(a.attemptId)?.handoff, 'the stop handoff');

    const r2 = rig();
    const b = await launchTests(r2);
    assert.deepEqual(await replaceAfterRestart({ store: r2.h.store, engine: r2.h.engine, paths: r2.p }), [b.task.id]);
    assert.equal(r2.h.store.attempts.get(b.attemptId)?.handoff, null);
    assert.equal(r2.h.store.tasks.get(b.task.id)?.state, 'queued');
  });

  it('T1: an approval recorded with no live check allows the replacement\'s one matching call', async () => {
    const r = rig();
    const grey = { ...r.h.cfg.agents.get('implementer')!, profile: 'flash' };
    const l = await launchTests(r, { type: grey });
    void r.esa.call(l.job, 'bash', GREY, 'c-grey');
    await settle();
    const ask = r.h.store.asks.pending().find((a) => a.task === l.task.id);
    assert.ok(ask && r.h.store.tasks.get(l.task.id)?.state === 'needs-approval', 'harness: held on an ask');
    const x = await restarted(r);
    // D-P19(6): the restart writes the parked attempt's handoff but leaves it parked, its ask open.
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [], 'nothing requeued');
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'needs-approval');
    assert.equal(r.h.store.asks.get(ask.id)?.state, 'pending', 'the ask is still the person\'s');
    x.gate.approve(ask.id, 'once', ask.routed_to ?? 'owner');
    await settle();
    assert.ok(r.h.store.db.prepare("SELECT 1 FROM approvals WHERE kind = 'replacement' AND attempt = ? AND input_key = ?")
      .get(l.attemptId, inputKeyOf({ tool: 'bash', input: GREY })), 'harness: the gate recorded a replacement approval');
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'queued', 'the approval requeued it (no attempt used)');
    assert.match(String(r.h.store.attempts.get(l.attemptId)?.handoff), /fleetd: ask \d+ \(bash: .*\) was approved \(once\)/);
    const n = await relaunch(r, l, x);
    assert.equal(await x.esa.run(n.job, 'bash', GREY), 'allow', 'the recorded approval allows it');
    assert.equal(r.h.store.asks.pending().filter((a) => a.task === l.task.id).length, 0, 'no new ask');
    const again = x.esa.call(n.job, 'bash', GREY, 'c-again');
    await settle();
    assert.equal(r.h.store.asks.pending().filter((a) => a.task === l.task.id).length, 1, 'the next identical call asks');
    again.abort.abort(new Error('end of test'));
    await again.verdict;
  });
});

// ---------------------------------------------------------------------------------------------
// R2: the claude branch (4k)

/** A card walked to `node` held running, its attempts row made an Anthropic one (as 8b's loop writes it). */
async function claudeRowAt(r: Rig, node: string): Promise<{ task: number; attemptId: number; n: number }> {
  const cardRoot = await cardAt(r.h, node);
  const t = latest(r.h.store, cardRoot, node);
  const row = r.h.store.attempts.byTask(t.id).find((a) => a.state === 'running');
  assert.ok(row, `harness: ${node} has a running attempts row`);
  r.h.store.db.prepare("UPDATE attempts SET endpoint = 'anthropic', model = 'opus' WHERE id = ?").run(row.id);
  return { task: t.id, attemptId: row.id, n: row.n };
}

/** A Claude session's transcript as the engine writes it: <configDir>/projects/<slug>/<sessionId>.jsonl. */
function claudeTranscript(r: Rig, c: { task: number; n: number }, seq: number, sessionId: string, said: string): string {
  const { configDir } = sessionPaths(r.p, c.task, c.n, seq);
  const file = path.join(configDir, 'projects', '-wt-scratch', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (content: unknown[]) => JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', role: 'assistant', content } });
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Gather the facts.' } }),
    line([{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'src/a.ts' } }]),
    line([{ type: 'text', text: said }]),
  ].join('\n') + '\n');
  return configDir;
}

describe('after a restart: Claude attempts (R2, 4k)', () => {
  it('R2: a producer\'s row gets the transcript handoff of its latest session; requeued with no attempt used', async () => {
    const r = rig();
    const c = await claudeRowAt(r, 'facts');
    r.h.store.attempts.addSession(c.attemptId, { engine_session_id: 'sess-old' });
    r.h.store.attempts.addSession(c.attemptId, { engine_session_id: 'sess-new' });
    claudeTranscript(r, c, 1, 'sess-old', 'OLD-SESSION words');
    const dir = claudeTranscript(r, c, 2, 'sess-new', 'NEW-SESSION: read the card, two facts gathered');
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [c.task]);
    const want = transcriptHandoff(dir, RESTART_WHY, { sessionId: 'sess-new' });
    assert.ok(want?.startsWith(HANDOFF_HEADER), 'harness: the transcript yields a handoff');
    const row = r.h.store.attempts.get(c.attemptId)!;
    assert.equal(row.state, 'running', 'the row stays running');
    assert.equal(row.handoff, want);
    assert.match(row.handoff as string, /NEW-SESSION/);
    assert.doesNotMatch(row.handoff as string, /OLD-SESSION/);
    const t = r.h.store.tasks.get(c.task)!;
    assert.deepEqual([t.state, t.failed_attempts], ['queued', 0]);
    assert.equal(r.h.store.attempts.byTask(c.task).length, 1, 'no second row');
    assert.deepEqual(replacementFor(r.h.store, c.task), { attemptId: c.attemptId, attemptN: c.n, handoff: want });
  });

  it('R2: a session with no engine session id: the newest transcript in its config dir', async () => {
    const r = rig();
    const c = await claudeRowAt(r, 'facts');
    r.h.store.attempts.addSession(c.attemptId, {});
    const dir = claudeTranscript(r, c, 1, 'whatever-id', 'UNNAMED-SESSION words');
    await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p });
    assert.equal(r.h.store.attempts.get(c.attemptId)?.handoff, transcriptHandoff(dir, RESTART_WHY));
    assert.match(r.h.store.attempts.get(c.attemptId)?.handoff as string, /UNNAMED-SESSION/);
  });

  it('R2: a judge (a check) gets no handoff and is re-run: requeued, no attempt used', async () => {
    const r = rig();
    const c = await claudeRowAt(r, 'judge-tests');
    assert.equal(r.h.store.tasks.get(c.task)?.fn, 'check', 'harness: judge-tests is a check');
    r.h.store.attempts.addSession(c.attemptId, { engine_session_id: 'sess-j' });
    claudeTranscript(r, c, 1, 'sess-j', 'JUDGE words that are discarded');
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [c.task]);
    const row = r.h.store.attempts.get(c.attemptId)!;
    assert.deepEqual([row.state, row.handoff], ['running', null]);
    const t = r.h.store.tasks.get(c.task)!;
    assert.deepEqual([t.state, t.failed_attempts], ['queued', 0]);
  });

  it('R2: no session, or a transcript with nothing in it, leaves no handoff; the task is still requeued', async () => {
    const r = rig();
    const c = await claudeRowAt(r, 'facts');
    assert.deepEqual(await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p }), [c.task]);
    assert.equal(r.h.store.attempts.get(c.attemptId)?.handoff, null);
    assert.equal(r.h.store.tasks.get(c.task)?.state, 'queued');

    const r2 = rig();
    const d = await claudeRowAt(r2, 'facts');
    r2.h.store.attempts.addSession(d.attemptId, { engine_session_id: 'sess-e' });
    const { configDir } = sessionPaths(r2.p, d.task, d.n, 1);
    fs.mkdirSync(path.join(configDir, 'projects', 'x'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'projects', 'x', 'sess-e.jsonl'), '{"type":"user","message":{"role":"user","content":"hi"}}\n');
    assert.deepEqual(await replaceAfterRestart({ store: r2.h.store, engine: r2.h.engine, paths: r2.p }), [d.task]);
    assert.equal(r2.h.store.attempts.get(d.attemptId)?.handoff, null);
  });

  it('R2: a handoff already on a Claude row wins over the transcript', async () => {
    const r = rig();
    const c = await claudeRowAt(r, 'facts');
    r.h.store.attempts.addSession(c.attemptId, { engine_session_id: 'sess-s' });
    claudeTranscript(r, c, 1, 'sess-s', 'TRANSCRIPT words');
    r.h.store.attempts.setHandoff(c.attemptId, 'the stop handoff');
    await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p });
    assert.equal(r.h.store.attempts.get(c.attemptId)?.handoff, 'the stop handoff');
  });

  it('R2: an ESA row beside a Claude row: each by its own branch (the Claude row never read as an ESA job)', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: 'c-1' });
    await settle();
    const file = esaJob(r.p.esaState, l.job, 'the ESA job\'s words');
    const c = await claudeRowAt(r, 'facts');
    r.h.store.attempts.addSession(c.attemptId, { engine_session_id: 'sess-c' });
    const dir = claudeTranscript(r, c, 1, 'sess-c', 'CLAUDE words');
    const got = await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: r.p });
    assert.deepEqual([...got].sort((a, b) => a - b), [l.task.id, c.task].sort((a, b) => a - b));
    assert.equal(r.h.store.attempts.get(l.attemptId)?.handoff, await expected(file));
    assert.equal(r.h.store.attempts.get(c.attemptId)?.handoff, transcriptHandoff(dir, RESTART_WHY, { sessionId: 'sess-c' }));
  });
});

describe('after a restart: the Claude handoff is redacted (R2, 4k)', () => {
  it('R2: a token the transcript holds is cut when the account\'s token is readable', async () => {
    const r = rig();
    const c = await claudeRowAt(r, 'facts');
    r.h.store.attempts.addSession(c.attemptId, { engine_session_id: 'sess-t' });
    claudeTranscript(r, c, 1, 'sess-t', `LEAKED-TEXT: the env said ${FAKE_TOKEN} somewhere`);
    // A config dir with accounts/owner.token (0600), beside the rig's basic tree.
    const cfgDir = tmpDir('fleetd-4k-restart-cfg-');
    try {
      fs.mkdirSync(path.join(cfgDir, 'accounts'), { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'accounts', 'owner.token'), `${FAKE_TOKEN}\n`, { mode: 0o600 });
      fs.chmodSync(path.join(cfgDir, 'accounts', 'owner.token'), 0o600);
      assert.equal(r.h.store.attempts.get(c.attemptId)?.account, 'owner', 'harness: the row\'s account');
      await replaceAfterRestart({ store: r.h.store, engine: r.h.engine, paths: { ...r.p, configDir: cfgDir } });
      const h = r.h.store.attempts.get(c.attemptId)?.handoff as string;
      assert.equal(typeof h, 'string');
      assert.match(h, /LEAKED-TEXT/);
      assert.ok(!h.includes(FAKE_TOKEN), 'the token is cut');
      assert.ok(h.includes(REDACTED));
    } finally {
      removeTree(cfgDir);
    }
  });
});
