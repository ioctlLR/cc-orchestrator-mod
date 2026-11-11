// Sub-item 1c: EsaBackend, local workers as ESA jobs (STEP-2-PLAN §2.1, §2.2, §3 1c; DESIGN §0 attempt, park,
// hold; §2a X1–X6, X8, X11, R1, R3, R11, R12; §4 Escalation; §5 Endpoint outage; §6 Local workers, Grey zone,
// Questions; §8 Storage; G37, G41; BUILD-STATUS G91, G94, G96, the 1d plan amendment, the §2.2 staleness note).
// Split by rule over three files, sharing test/esa/backend-rig.ts (fake ESA Engine, real store, engine, gate):
//   backend.test.ts           launch, the handle, the policy hook, events (B1–B5, P1–P5, E1–E5)
//   backend-endings.test.ts   endingToEvent's table, endings into the engine, questions (N1–N8, Q1–Q4)
//   ../integration/esa-backend.int.test.ts   the same against real ESA, pi and FakeRouter, plus the lease chain
//
// Seam (nothing of it exists yet; §2.1/§2.2 as amended here, "+" = not in the plan's sketch):
//
//   src/backends/types.ts — §2.1 verbatim: LaunchSpec, AttemptHandle, AgentBackend, WorkerEvent.
//
//   src/esa/backend.ts
//     export interface EsaBackendDeps {
//       esa: Engine; leases: LeasePool; gate: PolicyGate;
//       engine: Pick<TemplateEngine, 'handle'>;                 // + narrowed (the gate's own dep is typed the same way)
//       store: Store; monitor: Pick<RouterMonitor, 'reportJobError'>;   // + narrowed
//       config: () => FleetConfig; paths: Paths; clock: Clock; emit: (e: WorkerEvent) => void;
//     }
//     export class EsaBackend implements AgentBackend {
//       readonly kind: 'esa';
//       constructor(d: EsaBackendDeps);
//       launch(spec: LaunchSpec): Promise<AttemptHandle>;
//       live(): AttemptHandle[];
//       deliverAnswer(task: TaskRow, answer: unknown, key?: number): void;   // + FleetPorts' workers half (5a adds stopTask)
//     }
//   src/esa/events.ts
//     export function endingToEvent(task: TaskId, r: JobResult, pinned?: CitationGroup[]): EngineEvent | null;
//                                  // + `pinned`: the gate's pinned groups for the result call (G181)
//   src/esa/questions.ts
//     export function askParentToGroups(input: unknown):
//       { ok: true; question: string; groups: CitationGroup[] } | { ok: false; reason: string };   // §2.2; G182
//
// Rules pinned here (B = launch and handle, P = policy, E = events):
//   B1 launch: exactly one esa.delegate per attempt, kind 'code', worktree = spec.worktree (the 2b worktree), commit
//      false, job_dir = jobDirFor(paths.esaState, task, attemptN), profile = the type's, lease = leases.for(the
//      profile's model) (the same handle), result_tools = resultTools({ review: task.fn === 'check' }), tools = the
//      type's, system_append = buildDelegate's from the prompt at <paths.configDir>/<system_prompt_file> (G183) and
//      the type's skills from config().skills; the handoff passes through (X10). No on_busy (R5) [§3 1b, 1c].
//   B2 The backend listens on esa 'event' and 'job' before its first delegate, and an event or a policy call made
//      while delegate is still pending belongs to that attempt, also with two delegates pending at once (G180: ESA's delegate starts job.run() and only
//      then awaits the lease answer, dist/engine.js, so snapshots and events can precede its return; not seen
//      against real pi in the integration file, so this is defensive).
//   B3 live() holds the handle until the job's ending; a delegate that throws rejects launch and leaves nothing live.
//   B4 handle.hold/release/stop/reply/cancel call the same esa method with the handle's jobId; stop returns
//      { handoff } from ESA's StopResponse (X3, X9).
//   B5 handle.state(): 'running' after launch; 'parked' from policy_parked until its policy_verdict or
//      policy_withdrawn, and from a waiting_input snapshot with a question (DESIGN §0: a park is needs-approval or
//      needs-input) until the next `running` snapshot (the answer delivered); 'held' from `held` until
//      `hold_released`; 'ended' after the ending. ('waiting' is 8b's; not pinned.)
//   P1 Every onToolCall goes to gate.check({ task, attempt: <attempts row id>, ctx }, { tool, input }, { signal }),
//      once. ctx: backend 'esa', type = the LaunchSpec's, readOnly its read_only, task.{id, worktree, exchangeDir,
//      artifactDir} from the LaunchSpec, executableConfig = policy.executable_config, stopping false [§6; X1].
//   P2 An allow is returned as exactly "allow"; anything else as { deny: true, reason } with the gate's reason.
//   P3 R12: the call's signal aborting while the gate holds it (a grey-zone ask) withdraws the ask (asks row
//      'withdrawn'), the task is no longer needs-approval, and the hook settles as a deny.
//   P4 G37: ask_parent's input reaches the gate with `citations` replaced by askParentToGroups(input).groups, the
//      question unchanged; a conversion that fails is denied with its reason and never reaches the gate.
//   P5 The engine gets no 'parked' from the backend: the gate already parked the task (§3 1c).
//   E1 session_start → a sessions row for the attempt with esa_job = the job id and the conversation id; each
//      session_start is a row (a relay is a second one) [§3 attempt, §8; X11].
//   E2 tool_calls: exactly one row per checked call, the gate's, with its verdict; the backend writes no second
//      one (the gate writes the row at check, gate.ts; G184). Filling result/is_error/ended_at/session is not 1c's.
//   E3 tool_result → gate.recordResult(ref, { tool, isError: ev.is_error, denied }) with `denied` true exactly when
//      the gate denied that call_id; calls are matched by call_id, so a parallel batch's results in any order map
//      to their own checks; so the gate's error streak trips on denies and errors alike [§6 audit trail; §4 Loop].
//   E4 WorkerEvents, each { attemptId, session: ESA's session number, at: Date.parse(ev.at) }: tool_call → call,
//      tool_result → result (isError, durationMs), text/thinking → delta, model_request → request (purpose, ms =
//      duration_ms, usage, conversationId), session_start/end → session (conversationId / how), hold/held/
//      hold_released → hold/held/released, policy_parked → parked, a parked call's verdict/withdrawal → unparked,
//      spilled → spilled (path, lines).
//   E5 Events and snapshots of a job this backend did not launch are ignored (no row, no WorkerEvent).
//
// 7g, G566 (review-7g ruling): an agent type's home_binds reach the sandbox through delegate-spec.ts → ESA, whose
// check is lexical while its bwrap follows links. EsaBackend gains a `home` dep (EsaBackendDeps.home?: string,
// default os.homedir(), realpathed as #home is today) and, in launch() before esa.delegate, resolves each
// home_bind (<home>/<path without ~/>) and checks its realpath against the one list in src/config/home-places.ts
// (homePlaceRefusal(rel, { writable })). A refused bind rejects launch() with no delegate (zero calls), not as
// an outage (no EsaLaunchError class 'router' or 'auth', so the loop fails the attempt 'harness', loop.ts L2),
// the reason naming the bind and the place, and leaves nothing live. A bind whose path does not exist is checked
// lexically. HB1 below. HB2: G567 at launch, by realpath: a writable bind whose realpath is at, under or above a
// toolchain place (.local/bin, .local/lib, .cargo/bin, .rustup, .local/share/uv/python) is refused the same way.
//
// Left open: ctx.namedPaths (7a), home, diagnosticsPrefixes, realpath; what `session` is for a replacement job (5a);
// the `lease` WorkerEvent (ESA emits no `lease` JobEvent for a caller's shared lease, dist/job.js onLeaseEvent, so
// the pool, not the job, is its source: 8b); whether policy_check, summarized, spill_overflow emit anything (5b);
// sessions.ended_at (5b); a pi-refused call that never reaches the hook (unknown tool, schema): its row (G184);
// launch's 'started' engine event (8b); stopTask (5a).
//
// Until src/backends/types.ts, src/esa/backend.ts, src/esa/events.ts and src/esa/questions.ts exist this fails to import.

// 10a (DESIGN §6 Prose and guards; owner's coordinator ruling): the denies the backend makes itself carry rule ids too.
// Seam: #denyRow(a, call, rule, reason) records the rule. esa.withdrawn (the call waited for the loop detector and was
// aborted), esa.stale (the attempt has ended), esa.citations (ask_parent does not convert), esa.internal (the hook
// failed). The reasons are unchanged. events.ts's verdict 'engine' row stays rule NULL (events.test.ts T2).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { askParentToGroups } from '../../src/esa/questions.ts';
import type { AttemptHandle } from '../../src/backends/types.ts';
import type { CitationGroup } from '../../src/domain.ts';
import { buildDelegate, jobDirFor } from '../../src/esa/delegate-spec.ts';
import { resultTools } from '../../src/esa/result-tools.ts';
import { BASIC_CONFIG, basicJson } from '../helpers/config-tree.ts';
import { parseFile } from '../../src/config/schemas.ts';
import { EsaLaunchError } from '../../src/esa/backend.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { FILE, MODEL, launchTests, plain, rig, settle, testsSpec } from './backend-rig.ts';
import { ruleIds } from '../policy/ctx.ts';

/** Grey for the basic implementer type (its `grey` list); P3 and P5 launch under that type. */
const GREY = { command: 'npm publish' };

describe('launch and the handle (B1–B5)', () => {
  it('B1: one delegate, the 2b worktree, the type and profile, the shared lease, job dir, prompt', async () => {
    const r = rig();
    const l = await launchTests(r, { handoff: 'carry on from here' });
    const d = l.delegated.spec;
    const type = l.spec.type;
    const profile = type.profile;
    assert.ok(profile !== undefined);
    const expected = buildDelegate({
      spec: l.spec, profile, profiles: r.h.cfg.esaProfiles, lease: r.pool.for(MODEL), onToolCall: d.onToolCall!,
      jobDir: jobDirFor(r.p.esaState, l.task.id, l.spec.attemptN),
      prompt: fs.readFileSync(path.join(BASIC_CONFIG, type.system_prompt_file), 'utf8'), skills: {},
    });
    assert.equal(d.kind, 'code');
    assert.equal(d.worktree, l.spec.worktree);
    assert.equal(d.commit, false);
    assert.equal(d.job_dir, jobDirFor(r.p.esaState, l.task.id, l.spec.attemptN));
    assert.equal(d.profile, 'flash');
    assert.equal(d.lease, r.pool.for(MODEL), 'the pool\'s one handle for the model');
    assert.equal(typeof d.onToolCall, 'function');
    assert.deepEqual(d.result_tools, resultTools({ review: l.task.fn === 'check' }));
    assert.deepEqual(d.tools, type.tools.filter((t) => !t.startsWith('fleet_')));
    assert.equal(d.system_append, expected.system_append);
    assert.match(d.system_append ?? '', /Fixture system prompt for the test-writer/);
    assert.equal(d.handoff, 'carry on from here');
    assert.equal(d.task, l.spec.firstTurn);
    assert.equal(d.on_busy, undefined);
    assert.equal(l.handle.attemptId, l.attemptId);
    assert.equal(l.handle.jobId, l.job);
  });

  it('B1: a type\'s declared skills follow its prompt in system_append (config().skills)', async () => {
    const r = rig();
    const reviewer = r.h.cfg.agents.get('reviewer')!;
    assert.deepEqual(reviewer.skills, ['review'], 'harness: the basic reviewer declares the review skill');
    const l = await launchTests(r, { type: reviewer });
    const prompt = fs.readFileSync(path.join(BASIC_CONFIG, reviewer.system_prompt_file), 'utf8');
    const skill = fs.readFileSync(r.h.cfg.skills.get('review')!, 'utf8');
    const got = l.delegated.spec.system_append ?? '';
    assert.ok(got.includes(prompt) && got.includes(skill), 'the prompt and the skill text');
    assert.ok(got.indexOf(prompt) < got.indexOf(skill), 'the skill after the prompt');
    const expected = buildDelegate({
      spec: l.spec, profile: 'flash', profiles: r.h.cfg.esaProfiles, lease: r.pool.for(MODEL),
      onToolCall: l.delegated.spec.onToolCall!, jobDir: jobDirFor(r.p.esaState, l.task.id, l.spec.attemptN),
      prompt, skills: { review: skill },
    });
    assert.equal(got, expected.system_append);
  });

  it('B2: listeners are on before the first delegate; events and a call made during delegate belong to the attempt', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    let verdict: Promise<unknown> | undefined;
    r.esa.duringDelegate = (job) => {
      r.esa.event(job, { type: 'session_start', conversation_id: `${job}-s1` });
      verdict = r.esa.call(job, 'read', { path: FILE }).verdict;
    };
    await r.backend.launch(spec);
    assert.ok(r.esa.delegated[0]!.listeners.event >= 1, 'an event listener before delegate');
    assert.ok(r.esa.delegated[0]!.listeners.job >= 1, 'a job listener before delegate');
    assert.equal(await verdict, 'allow');
    await settle();
    const sessions = r.h.store.attempts.sessions(spec.attemptId);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.esa_job, r.esa.delegated[0]!.job);
    assert.ok(r.worker.some((e) => e.type === 'session' && e.attemptId === spec.attemptId));
    assert.ok(r.worker.some((e) => e.type === 'call' && e.attemptId === spec.attemptId));
  });

  it('B2: two launches in flight together: each attempt gets its own session row, released in either order', async () => {
    const r = rig();
    const a = (await testsSpec(r)).spec;
    const b = (await testsSpec(r)).spec;
    const gates = new Map<string, () => void>();
    r.esa.duringDelegate = async (job) => {
      r.esa.event(job, { type: 'session_start', conversation_id: `${job}-s1` });
      await new Promise<void>((res) => gates.set(job, res));
    };
    const pa = r.backend.launch(a);
    const pb = r.backend.launch(b);
    for (let i = 0; i < 50 && gates.size < 2; i++) await settle();
    assert.equal(gates.size, 2, 'harness: both delegates are pending');
    const [jobA, jobB] = r.esa.delegated.map((d) => d.job);
    gates.get(jobA!)!();
    const ha = await pa;
    gates.get(jobB!)!();
    const hb = await pb;
    await settle();
    assert.equal(ha.jobId, jobA);
    assert.equal(hb.jobId, jobB);
    const rows = (id: number) => r.h.store.attempts.sessions(id).map((s) => [s.esa_job, s.conversation_id]);
    assert.deepEqual(rows(a.attemptId), [[jobA, `${jobA}-s1`]]);
    assert.deepEqual(rows(b.attemptId), [[jobB, `${jobB}-s1`]]);
  });

  it('B3: live() until the ending; a delegate that throws rejects launch and leaves nothing live', async () => {
    const r = rig();
    const l = await launchTests(r);
    assert.deepEqual(r.backend.live().map((h: AttemptHandle) => h.attemptId), [l.attemptId]);
    r.esa.end(l.job, 'cancelled', { ended_by: 'cancel' });
    await settle();
    assert.deepEqual(r.backend.live(), []);
    assert.equal(l.handle.state(), 'ended');

    const r2 = rig();
    const { spec } = await testsSpec(r2);
    r2.esa.delegateError = new Error('worktree is not a checkout top');
    await assert.rejects(r2.backend.launch(spec), /checkout top/);
    assert.deepEqual(r2.backend.live(), []);
  });

  it('B4: the handle\'s acts are the job\'s, by its id; stop returns the handoff', async () => {
    const r = rig();
    const l = await launchTests(r);
    await l.handle.hold({ keepLease: true });
    await l.handle.release();
    await l.handle.reply('the resync report is at reports/resync-1.log');
    const s = await l.handle.stop({ handoff: 'file' });
    await l.handle.cancel();
    assert.equal(s.handoff, 'the stop handoff');
    assert.deepEqual(r.esa.calls.map((c) => c.m), ['hold', 'release', 'reply', 'stop', 'cancel']);
    assert.ok(r.esa.calls.every((c) => c.id === l.job));
    const hold = r.esa.calls[0] as { opts: { keepLease?: boolean } };
    assert.equal(hold.opts.keepLease, true);
    assert.deepEqual((r.esa.calls[3] as { opts: unknown }).opts, { handoff: 'file' });
    assert.equal((r.esa.calls[2] as { text: string }).text, 'the resync report is at reports/resync-1.log');
  });

  it('B5: state() follows held, parked and the ending', async () => {
    const r = rig();
    const l = await launchTests(r);
    assert.equal(l.handle.state(), 'running');
    r.esa.event(l.job, { type: 'hold', keep_lease: false });
    r.esa.event(l.job, { type: 'held', keep_lease: false });
    await settle();
    assert.equal(l.handle.state(), 'held');
    r.esa.event(l.job, { type: 'hold_released' });
    await settle();
    assert.equal(l.handle.state(), 'running');
    r.esa.event(l.job, { type: 'policy_parked', tool: 'bash', call_id: 'c1' });
    await settle();
    assert.equal(l.handle.state(), 'parked');
    r.esa.event(l.job, { type: 'policy_verdict', tool: 'bash', call_id: 'c1', allow: false, reason: 'no' });
    await settle();
    assert.equal(l.handle.state(), 'running');
    r.esa.end(l.job, 'done', { ended_by: 'no_result' });
    await settle();
    assert.equal(l.handle.state(), 'ended');
  });

  it('B1: two attempts are two jobs, each event routed to its own attempt', async () => {
    const r = rig();
    const a = await launchTests(r);
    const b = await launchTests(r);
    assert.notEqual(a.job, b.job);
    r.esa.event(b.job, { type: 'session_start', conversation_id: 'b-s1' });
    r.esa.event(a.job, { type: 'session_start', conversation_id: 'a-s1' });
    await settle();
    assert.equal(r.h.store.attempts.sessions(a.attemptId)[0]?.conversation_id, 'a-s1');
    assert.equal(r.h.store.attempts.sessions(b.attemptId)[0]?.conversation_id, 'b-s1');
    assert.equal(r.h.store.attempts.sessions(a.attemptId)[0]?.esa_job, a.job);
  });
});

describe('the policy hook (P1–P5)', () => {
  it('P1, P2: every call goes to gate.check once with the attempt and its context; an allow is "allow"', async () => {
    const r = rig();
    const l = await launchTests(r);
    const v = await r.esa.run(l.job, 'read', { path: FILE });
    assert.equal(v, 'allow');
    assert.equal(r.gate.checks.length, 1);
    const c = r.gate.checks[0]!;
    assert.equal(c.ref.task, l.task.id);
    assert.equal(c.ref.attempt, l.attemptId, 'the attempts row id, not n');
    assert.deepEqual(c.call, { tool: 'read', input: { path: FILE } });
    const ctx = c.ref.ctx;
    assert.equal(ctx.backend, 'esa');
    assert.equal(ctx.type.name, 'test-writer');
    assert.equal(ctx.readOnly, false);
    assert.equal(ctx.stopping, false);
    assert.deepEqual(
      { id: ctx.task.id, worktree: ctx.task.worktree, exchangeDir: ctx.task.exchangeDir, artifactDir: ctx.task.artifactDir },
      { id: l.task.id, worktree: l.spec.worktree, exchangeDir: l.spec.exchangeDir, artifactDir: l.spec.artifactDir });
    assert.deepEqual(ctx.executableConfig, r.h.cfg.policy.executable_config);
    assert.ok(c.signal instanceof AbortSignal);
  });

  it('P2: a deny is { deny: true, reason } with the gate\'s reason', async () => {
    const r = rig();
    const l = await launchTests(r);
    const v = await r.esa.run(l.job, 'bash', { command: 'git commit -am x' });
    const g = r.gate.checks[0]!.result;
    assert.ok(g && !g.allow, 'the gate denied it');
    assert.deepEqual(v, { deny: true, reason: g.reason });
    assert.ok(g.reason.length > 0);
  });

  it('P3 (R12): an aborted held call withdraws its ask, unparks the task and settles as a deny', async () => {
    const r = rig();
    // A writable type that marks `npm publish` grey (the basic implementer's grey list), under test-writer's profile.
    const grey = { ...r.h.cfg.agents.get('implementer')!, profile: 'flash' };
    const l = await launchTests(r, { type: grey });
    const c = r.esa.call(l.job, 'bash', GREY);
    await settle();
    const asks = r.h.store.asks.pending().filter((a) => a.task === l.task.id);
    assert.equal(asks.length, 1, 'the gate holds the call on an ask');
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'needs-approval');
    c.abort.abort(new Error('the session ended'));
    const v = await Promise.race([c.verdict, new Promise((res) => setTimeout(() => res('no verdict within 2 s'), 2000))]);
    assert.ok(typeof v === 'object' && v !== null && (v as { deny?: unknown }).deny === true, `a deny, got ${JSON.stringify(v)}`);
    await settle();
    assert.equal(r.h.store.asks.get(asks[0]!.id)?.state, 'withdrawn');
    assert.notEqual(r.h.store.tasks.get(l.task.id)?.state, 'needs-approval');
  });

  it('P4 (G37): ask_parent reaches the gate as groups; the question is unchanged', async () => {
    const r = rig();
    const l = await launchTests(r);
    const input = { question: 'Which of these does the card mean?', citations: [{ path: FILE, lines: '1-2' }] };
    const conv = askParentToGroups(input);
    assert.ok(conv.ok, 'harness: a well-formed flat citation');
    assert.ok(conv.groups.every((g: CitationGroup) => typeof g.header === 'string' && g.header.length > 0), 'harness: groups with headers');
    const v = await r.esa.run(l.job, 'ask_parent', input);
    assert.equal(v, 'allow');
    const seen = r.gate.checks[0]!.call;
    assert.equal(seen.tool, 'ask_parent');
    assert.equal(seen.input.question, input.question);
    assert.deepEqual(seen.input.citations, conv.groups);
  });

  it('P4 (G37): a conversion that fails is denied with its reason and never reaches the gate', async () => {
    const r = rig();
    const l = await launchTests(r);
    const input = { question: 'Which?', citations: [{ path: FILE, lines: 'the top part' }] };
    const conv = askParentToGroups(input);
    assert.ok(!conv.ok, 'harness: a malformed range');
    const v = await r.esa.run(l.job, 'ask_parent', input);
    assert.deepEqual(v, { deny: true, reason: conv.reason });
    assert.equal(r.gate.checks.length, 0);
  });

  it('P5: policy_parked is a parked WorkerEvent; the engine gets no parked event from the backend', async () => {
    const r = rig();
    const grey = { ...r.h.cfg.agents.get('implementer')!, profile: 'flash' };
    const l = await launchTests(r, { type: grey });
    const c = r.esa.call(l.job, 'bash', GREY, 'c-grey');
    await settle();
    const fromGate = r.handled.filter((e) => e.kind === 'parked').length;
    assert.equal(fromGate, 1, 'the gate parked the task once');
    r.esa.event(l.job, { type: 'policy_parked', tool: 'bash', call_id: 'c-grey' });
    await settle();
    assert.equal(r.handled.filter((e) => e.kind === 'parked').length, 1, 'no second parked from the backend');
    const parked = r.worker.filter((e) => e.type === 'parked');
    assert.deepEqual(parked.map((e) => plain({ ...e, at: 0 })), [{ attemptId: l.attemptId, session: 1, at: 0, type: 'parked', callId: 'c-grey' }]);
    assert.equal(l.handle.state(), 'parked');
    c.abort.abort(new Error('cancelled'));
    r.esa.event(l.job, { type: 'policy_withdrawn', tool: 'bash', call_id: 'c-grey', why: 'cancelled' });
    await settle();
    assert.ok(r.worker.some((e) => e.type === 'unparked' && e.callId === 'c-grey'));
  });
});

describe('events (E1–E5)', () => {
  it('E1: a sessions row per session_start, with the job and the conversation id; a relay is a second row', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.esa.event(l.job, { type: 'session_start', conversation_id: `${l.job}-s1-aa` }, 1);
    r.esa.event(l.job, { type: 'session_end', how: 'handoff' }, 1);
    r.esa.event(l.job, { type: 'session_start', conversation_id: `${l.job}-s2-bb` }, 2);
    await settle();
    const s = r.h.store.attempts.sessions(l.attemptId);
    assert.deepEqual(s.map((x) => ({ seq: x.seq, esa_job: x.esa_job, conversation_id: x.conversation_id })), [
      { seq: 1, esa_job: l.job, conversation_id: `${l.job}-s1-aa` },
      { seq: 2, esa_job: l.job, conversation_id: `${l.job}-s2-bb` },
    ]);
  });

  it('E2, E3: one tool_calls row per checked call, the gate\'s verdict; recordResult with isError and denied', async () => {
    const r = rig();
    const l = await launchTests(r);
    await r.esa.run(l.job, 'read', { path: FILE });
    await r.esa.run(l.job, 'bash', { command: 'git commit -am x' });
    await r.esa.run(l.job, 'bash', { command: 'npm test' }, { failed: true });
    await settle();
    const rows = r.h.store.attempts.toolCalls(l.attemptId);
    assert.deepEqual(rows.map((x) => ({ tool: x.tool, verdict: x.verdict })), [
      { tool: 'read', verdict: 'allow' }, { tool: 'bash', verdict: 'deny' }, { tool: 'bash', verdict: 'allow' },
    ]);
    assert.deepEqual(r.gate.results.map((x) => x.r), [
      { tool: 'read', isError: false, denied: false },
      { tool: 'bash', isError: true, denied: true },
      { tool: 'bash', isError: true, denied: false },
    ]);
    assert.ok(r.gate.results.every((x) => x.ref.attempt === l.attemptId && x.ref.task === l.task.id));
  });

  it('E3: a parallel batch\'s results, in reverse order, match their own checks by call_id', async () => {
    const r = rig();
    const l = await launchTests(r);
    const a = r.esa.call(l.job, 'bash', { command: 'git push' }, 'c-a');
    const b = r.esa.call(l.job, 'read', { path: FILE }, 'c-b');
    assert.notEqual(await a.verdict, 'allow');
    assert.equal(await b.verdict, 'allow');
    r.esa.result(l.job, 'read', 'c-b', false);
    r.esa.result(l.job, 'bash', 'c-a', true);
    await settle();
    assert.deepEqual(r.gate.results.map((x) => x.r), [
      { tool: 'read', isError: false, denied: false }, { tool: 'bash', isError: true, denied: true },
    ]);
  });

  it('E3: four failing results in a row trip the gate\'s streak: the engine gets attempt-failed loop', async () => {
    const r = rig();
    const l = await launchTests(r);
    assert.equal(r.h.cfg.loops.error_streak, 4, 'harness: the basic tree\'s streak');
    for (let i = 0; i < 4; i++) await r.esa.run(l.job, 'bash', { command: `npm test -- --n ${i}` }, { failed: true });
    await settle();
    assert.deepEqual(r.handled.filter((e) => e.kind === 'attempt-failed').map((e) => plain(e)),
      [{ kind: 'attempt-failed', task: l.task.id, failure: 'loop' }]);
  });

  it('E4: each JobEvent as its WorkerEvent, with the attempt, ESA\'s session and the event\'s own time', async () => {
    const r = rig();
    const l = await launchTests(r);
    const rows: [Record<string, unknown> & { type: string }, Record<string, unknown> | null][] = [
      [{ type: 'session_start', conversation_id: 'cv-1' }, { type: 'session', phase: 'start', conversationId: 'cv-1' }],
      [{ type: 'text', delta: 'Reading.' }, { type: 'text', delta: 'Reading.' }],
      [{ type: 'thinking', delta: 'Hmm.' }, { type: 'thinking', delta: 'Hmm.' }],
      [{ type: 'model_request', purpose: 'worker', conversation_id: 'cv-1', path: '/v1/chat/completions', status: 200,
        started_at: '2026-10-28T12:00:00.000Z', duration_ms: 1234, ttfb_ms: 40, usage: { prompt_tokens: 10 } },
      { type: 'request', purpose: 'worker', ms: 1234, usage: { prompt_tokens: 10 }, conversationId: 'cv-1' }],
      [{ type: 'tool_call', tool: 'ls', call_id: 'c9', input: { path: '.' } }, { type: 'call', tool: 'ls', callId: 'c9', input: { path: '.' } }],
      [{ type: 'tool_result', tool: 'ls', call_id: 'c9', result: {}, is_error: false, duration_ms: 7 },
        { type: 'result', tool: 'ls', callId: 'c9', isError: false, durationMs: 7 }],
      [{ type: 'hold', keep_lease: true }, { type: 'hold' }],
      [{ type: 'held', keep_lease: true }, { type: 'held' }],
      [{ type: 'hold_released' }, { type: 'released' }],
      [{ type: 'spilled', call_id: 'c9', path: '/art/spill-1.txt', lines: 900, tokens: 20000 },
        { type: 'spilled', path: '/art/spill-1.txt', lines: 900 }],
      [{ type: 'session_end', how: 'handoff' }, { type: 'session', phase: 'end', how: 'handoff' }],
    ];
    for (const [body, want] of rows) {
      r.worker.splice(0);
      const ev = r.esa.event(l.job, body, 2);
      await settle();
      const got = r.worker.filter((e) => e.type === want?.type);
      assert.deepEqual(got.map((e) => plain(e)), [{ attemptId: l.attemptId, session: 2, at: Date.parse(ev.at), ...want }], body.type);
    }
  });

  it('E5: events and snapshots of a job this backend did not launch are ignored', async () => {
    const r = rig();
    const l = await launchTests(r);
    const mark = { worker: r.worker.length, handled: r.handled.length };
    r.esa.event('j-someone-else', { type: 'session_start', conversation_id: 'x' });
    r.esa.event('j-someone-else', { type: 'tool_call', tool: 'ls', call_id: 'x1', input: {} });
    r.esa.end('j-someone-else', 'done', { ended_by: 'no_result', handoff: 'h' });
    await settle();
    assert.equal(r.worker.length, mark.worker);
    assert.deepEqual(r.h.store.attempts.sessions(l.attemptId), []);
    assert.equal(r.handled.length, mark.handled);
    assert.equal(l.handle.state(), 'running');
  });
});

describe("the backend's own denies carry rule ids (10a)", () => {
  const INTERNAL = 'fleetd could not decide this call; it is denied';
  const STALE = 'this attempt has ended; stop now';
  const WITHDRAWN = 'the call was withdrawn while it waited for the loop detector';
  type RigOf = ReturnType<typeof rig>;
  const rowOf = (r: RigOf, attempt: number, callId: string) => r.h.store.attempts.toolCalls(attempt).find((x) => x.call_id === callId)!;
  const fired = new Set<string>();
  function expectRow(r: RigOf, attempt: number, callId: string, rule: string, reason: string): void {
    const row = rowOf(r, attempt, callId);
    assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', rule, reason]);
    fired.add(rule);
  }

  it('esa.citations: an ask_parent that does not convert', async () => {
    const r = rig();
    const l = await launchTests(r);
    const input = { question: 'Which?', citations: [{ path: FILE, lines: 'the top part' }] };
    const conv = askParentToGroups(input);
    assert.ok(!conv.ok, 'harness: a malformed range');
    await r.esa.call(l.job, 'ask_parent', input, 'c-1').verdict;
    expectRow(r, l.attemptId, 'c-1', 'esa.citations', conv.reason);
  });

  it('esa.internal: the hook failed', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.gate.check = () => { throw new Error('boom'); };
    assert.deepEqual(await r.esa.call(l.job, 'read', { path: FILE }, 'c-1').verdict, { deny: true, reason: INTERNAL });
    expectRow(r, l.attemptId, 'c-1', 'esa.internal', INTERNAL);
  });

  it('esa.stale: a call from a job whose attempt has ended', async () => {
    const r = rig();
    const l = await launchTests(r);
    r.h.store.attempts.end(l.attemptId, { state: 'failed' });
    assert.deepEqual(await r.esa.call(l.job, 'bash', { command: 'ls' }, 'c-1').verdict, { deny: true, reason: STALE });
    await settle();
    expectRow(r, l.attemptId, 'c-1', 'esa.stale', STALE);
  });

  it('esa.withdrawn: aborted while waiting for a pending tree hash', async () => {
    let open!: (hash: string) => void;
    const pending = new Promise<string>((res) => { open = res; });
    const r = rig({ treeHash: () => pending });
    const l = await launchTests(r);
    const c = r.esa.call(l.job, 'read', { path: FILE }, 'c-1');
    await settle();
    c.abort.abort();
    assert.deepEqual(await c.verdict, { deny: true, reason: WITHDRAWN });
    expectRow(r, l.attemptId, 'c-1', 'esa.withdrawn', WITHDRAWN);
    open('H0');
    await settle();
  });

  it('completeness: every esa.* id in RULES fires above', () => {
    const esa = ruleIds().filter((id) => id.startsWith('esa.')).sort();
    assert.deepEqual(esa, ['esa.citations', 'esa.internal', 'esa.stale', 'esa.withdrawn']);
    assert.deepEqual(esa.filter((id) => !fired.has(id)), []);
  });
});

describe('home_binds resolved at launch (7g, G566)', () => {
  function fakeHome(cargoBin: 'link' | 'dir'): string {
    const home = path.join(fs.realpathSync(tmpDir('fleetd-esa-home-')), 'home');
    fs.mkdirSync(path.join(home, '.cargo'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cargo', 'credentials.toml'), 'token = "cio_SECRET"\n', { mode: 0o600 });
    if (cargoBin === 'link') fs.symlinkSync('.', path.join(home, '.cargo', 'bin'));
    else fs.mkdirSync(path.join(home, '.cargo', 'bin'));
    return home;
  }
  const BINDS = [{ path: '~/.cargo/bin' }];

  it('HB1: ~/.cargo/bin a link to ~/.cargo: launch rejects before any delegate, not an outage, naming .cargo', async () => {
    const tw = { ...basicJson('agents/test-writer.json'), home_binds: BINDS };
    assert.equal(parseFile('agents', JSON.stringify(tw)).ok, true, 'control: the type passes the load-time check');
    const home = fakeHome('link');
    assert.ok(fs.existsSync(path.join(home, '.cargo', 'bin', 'credentials.toml')), 'control: the bind would show the secret');
    const r = rig({ home });
    const { spec } = await testsSpec(r);
    let err: unknown;
    try {
      await r.backend.launch({ ...spec, type: { ...spec.type, home_binds: BINDS } });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error, 'launch rejected');
    assert.equal(r.esa.delegated.length, 0, 'esa.delegate was never called');
    assert.ok(!(err instanceof EsaLaunchError && (err.class === 'router' || err.class === 'auth')), 'not an outage');
    assert.match(err.message, /\.cargo(?!\/bin)/, `names the place: ${err.message}`);
    assert.ok(err.message.includes('.cargo/bin'), `names the bind: ${err.message}`);
    assert.ok(!err.message.includes('SECRET'));
    assert.deepEqual(r.backend.live(), []);
  });

  it('HB1 control: a real ~/.cargo/bin dir delegates, home_binds as declared', async () => {
    const r = rig({ home: fakeHome('dir') });
    const l = await launchTests(r, { type: { ...r.h.cfg.agents.get('test-writer')!, home_binds: BINDS } });
    assert.deepEqual(l.delegated.spec.home_binds, ['~/.cargo/bin']);
  });

  it('HB2 (G567): a writable .cache/uv that links to ~/.local/bin rejects before any delegate, naming .local/bin', async () => {
    const binds = [{ path: '.cache/uv', writable: true }];
    const tw = { ...basicJson('agents/test-writer.json'), home_binds: binds };
    assert.equal(parseFile('agents', JSON.stringify(tw)).ok, true, 'control: the type passes the load-time check');
    const home = path.join(fs.realpathSync(tmpDir('fleetd-esa-home-')), 'home');
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(home, '.cache'), { recursive: true });
    fs.symlinkSync('../.local/bin', path.join(home, '.cache', 'uv'));
    const r = rig({ home });
    const { spec } = await testsSpec(r);
    let err: unknown;
    try {
      await r.backend.launch({ ...spec, type: { ...spec.type, home_binds: binds } });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error, 'launch rejected');
    assert.equal(r.esa.delegated.length, 0, 'esa.delegate was never called');
    assert.ok(!(err instanceof EsaLaunchError && (err.class === 'router' || err.class === 'auth')), 'not an outage');
    assert.ok(err.message.includes('.local/bin'), `names the place: ${err.message}`);
    assert.deepEqual(r.backend.live(), []);
  });

  // HB3 (7g review, item 1): a bind that does not exist yet is judged by the realpath of its nearest existing
  // ancestor with the rest re-appended, and a dangling link by its target, so a bind ESA would create cannot land
  // in a refused place.
  for (const [name, lay] of [
    ['an absent .cache/uv under a .cache that links to ~/.ssh', (home: string) => fs.symlinkSync('.ssh', path.join(home, '.cache'))],
    ['a dangling .cache/uv link to ~/.ssh/uv', (home: string) => {
      fs.mkdirSync(path.join(home, '.cache'));
      fs.symlinkSync('../.ssh/uv', path.join(home, '.cache', 'uv'));
    }],
  ] as const) {
    it(`HB3: ${name}: writable, launch rejects before any delegate, naming .ssh`, async () => {
      const binds = [{ path: '.cache/uv', writable: true }];
      const home = path.join(fs.realpathSync(tmpDir('fleetd-esa-home-')), 'home');
      fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
      lay(home);
      assert.equal(fs.existsSync(path.join(home, '.cache', 'uv')), false, 'control: the bind does not exist yet');
      const r = rig({ home });
      const { spec } = await testsSpec(r);
      await assert.rejects(r.backend.launch({ ...spec, type: { ...spec.type, home_binds: binds } }), (e: Error) => e.message.includes('.ssh'));
      assert.equal(r.esa.delegated.length, 0, 'esa.delegate was never called');
      assert.deepEqual(r.backend.live(), []);
    });
  }

  // HB4 (review-7g impl try 1): G567 beyond the fixed list: a writable bind that overlaps what fleet's toolchains
  // bind (here npm's package root, outside the fixed toolchain places) is refused at launch, by realpath.
  it('HB4: a writable bind over npm\'s package root rejects before any delegate, naming the toolchain bind', async () => {
    const home = path.join(fs.realpathSync(tmpDir('fleetd-esa-home-')), 'home');
    const pkg = path.join(home, 'tools', 'node_modules', 'npm');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{}\n');
    fs.writeFileSync(path.join(pkg, 'bin', 'npm-cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.symlinkSync('../../tools/node_modules/npm/bin/npm-cli.js', path.join(home, '.local', 'bin', 'npm'));
    fs.symlinkSync('tools', path.join(home, 'cache-link'));
    const r = rig({ home });
    const { spec } = await testsSpec(r);
    for (const p of ['tools', 'cache-link']) {
      const binds = [{ path: p, writable: true }];
      await assert.rejects(r.backend.launch({ ...spec, type: { ...spec.type, home_binds: binds } }),
        (e: Error) => e.message.includes(pkg) && e.message.includes(p), p);
    }
    assert.equal(r.esa.delegated.length, 0, 'esa.delegate was never called');
    assert.deepEqual(r.backend.live(), []);
    // control: read-only, the same bind delegates
    const l = await launchTests(r, { type: { ...r.h.cfg.agents.get('test-writer')!, home_binds: [{ path: 'tools' }] } });
    assert.deepEqual(l.delegated.spec.home_binds, ['tools']);
  });

  it('HB2 control: a real writable .cache/uv dir delegates', async () => {
    const home = path.join(fs.realpathSync(tmpDir('fleetd-esa-home-')), 'home');
    fs.mkdirSync(path.join(home, '.cache', 'uv'), { recursive: true });
    const r = rig({ home });
    const l = await launchTests(r, { type: { ...r.h.cfg.agents.get('test-writer')!, home_binds: [{ path: '.cache/uv', writable: true }] } });
    assert.deepEqual(l.delegated.spec.home_binds, [{ path: '.cache/uv', rw: true }]);
  });
});

describe('D-P19(1): the policy context follows the type\'s read_only', () => {
  it('a read-only profile type\'s calls reach the gate read-only', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    const l = await launchTests(r, { type: { ...spec.type, read_only: true }, attemptId: spec.attemptId });
    await r.esa.run(l.job, 'read', { path: FILE });
    assert.equal(r.gate.checks.at(-1)!.ref.ctx.readOnly, true);
  });
});

describe('D-P10: the Gradle environment only for a type that can run commands (2026-11-08, scout-local)', () => {
  it('a Gradle project with nothing warmed: a type without bash launches with no build env (it failed at launch before)', async () => {
    const r = rig();
    const { spec } = await testsSpec(r);
    const key = r.h.store.tasks.get(spec.task.root)!.project!;
    const project = r.h.cfg.projects.get(key as never)!;
    (project as { merge?: unknown }).merge = { ...project.merge!, ecosystems: ['gradle'], gradle: { root: '.', tasks: ['assembleDebug'] } };
    const readOnly = { ...spec.type, tools: spec.type.tools.filter((t) => t !== 'bash') };
    const l = await launchTests(r, { type: readOnly, attemptId: spec.attemptId });
    assert.equal(l.delegated.spec.env?.FLEET_GRADLE, undefined);
    assert.equal(fs.existsSync(path.join(BASIC_CONFIG, 'android')), false, 'no keystore was made in the fixture tree');
  });
});
