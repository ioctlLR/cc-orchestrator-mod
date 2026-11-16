// Sub-item 5c: the policy gate: asks, held calls, approval scopes, grants, the error streak
// (STEP-1-PLAN §2.5 PolicyGate, §3 Item 5 "5c", §7 G11, G14, G19, G26, G29; DESIGN §0 park,
// §3 Accounts, §4 States, §4 Loop detection, §4a Out, §6 Grey zone, Approval scope, Who answers,
// Replacement; ESA R12, the hook's abort signal). The pure evaluator is 5a's (evaluate.test.ts,
// ctx.ts P1–P9) and the validator 5b's (citations.test.ts); this file drives the stateful layer
// over a real in-memory Store, the basic config tree, the real evaluator and the real validator.
//
// Seam (src/policy/gate.ts), §2.5 plus these additions, which this file pins:
//
//   export interface AttemptRef { task: TaskId; attempt: number; ctx: CallContext }
//       `attempt` is the attempts row id (what tool_calls.attempt and asks.attempt hold), not n.
//   export class PolicyGate {
//     constructor(deps: { store: Store; config: () => FleetConfig; clock: Clock;
//       engine: Pick<TemplateEngine, 'handle'>; citations: CitationValidator;
//       tree: (ref: AttemptRef) => TreeView });      // ADDED: the tree fleetd snapshots at the call (§4a Out)
//       // 7a (G270): tree: (ref: AttemptRef, call: ToolCall) => TreeView | Promise<TreeView>. The gate awaits it,
//       // and asks for it only for a result tool the evaluator allowed (no tree is written for any other
//       // call); a tree that rejects is a deny with the gate's internal reason, recorded, never a rejection.
//       // main.ts passes git/tree-view.ts's gateTree (test/git/tree-view.test.ts T12).
//     check(ref, call, { signal }): Promise<{ allow: true; pinned?: CitationGroup[] } | { allow: false; reason: string }>
//       // ADDED: `pinned`, set for the five fleet result tools: the validator's pinned groups,
//       // kept for the engine event (which the call's recorder, step 2, builds; the gate emits none)
//     recordResult(ref, { tool, isError, denied }): void
//     approve(ask, scope, by): void;  deny(ask, reason, by): void;  sweep(now): void
//   }
//   Refusals from approve and deny are thrown Errors carrying `code` (6c maps them to the socket's
//   codes): 'not_found' (no such ask), 'conflict' (the ask is not pending: answered or withdrawn),
//   'forbidden' (by is not the ask's routed_to; ADDED, the socket answers it 403).
//
// Pinned here (the plan is silent; the simplest rule that fits it):
// - check runs evaluate(call, ctx, approvals) with ctx.stopping forced true once the attempt's
//   streak tripped. Approvals: granted(type, tool, scopeKey) is an unrevoked grant in the store
//   (read per call, so a revoke takes effect at once) or a task-scope approval of this task;
//   takeReplacement consumes a replacement approval of this task (below).
// - Fleet result tools (fleet_handoff, fleet_ask, fleet_verdict, fleet_answer, fleet_escalate,
//   ask_parent), after evaluate allows them: fleet_verdict and fleet_answer are allowed only on a
//   task whose fn is 'check' (a template's check node or a ladder rung, G19); elsewhere deny. Then
//   input.citations (absent = []) goes to the validator with { tree: deps.tree(ref), artifactDir:
//   ctx.task.artifactDir, headerWords: policy.citation_header_words, required: the task's
//   out_artifacts is non-empty (G26: "the node declares outputs") }. A failure is a deny with the
//   validator's reason verbatim; a pass is { allow: true, pinned }.
// - tool_calls: one row per check, written when the call settles: verdict 'allow' (reason null)
//   or 'deny' (the evaluator's, the validator's or the person's reason); a withdrawn held call is
//   'withdrawn'. input is the call's input as issued.
// - needs-human (writable types only; read-only ones are denied by evaluate): one ask, pending,
//   with task, attempt, tool, input, input_key and scope_key from the verdict, reason, routed_to;
//   then { kind: 'parked', task, ask } to the engine. The promise has no timeout, and the gate
//   starts no timers at all (sweep(now) is driven by the daemon's lifecycle). Settling emits { kind: 'unparked', task, ask }: on approve (allow),
//   on deny ({ allow: false, reason: <the person's reason> }), and on the signal (the ask
//   withdrawn, the promise resolves { allow: false, reason }, never rejects, since ESA ignores a
//   late verdict, R12). A signal firing after the call settled changes nothing. A signal already
//   aborted at check resolves deny at once, leaving no pending ask (one created is withdrawn) and
//   parked/unparked balanced (neither, or both). The gate never writes tasks.state: the engine moves the task from
//   parked/unparked (so with this fake engine the task stays 'running').
// - Routing (§3 Accounts): routed_to is the pipeline's account when it is the engineer (the
//   config account with engineer: true), else the engineer. approve and deny are refused unless
//   by === routed_to.
// - Scopes: 'once' allows the held call only (an identical call later asks again; nothing is
//   left over for a replacement); 'task' also records a task approval for (task, tool, scope_key);
//   'type' also adds a grant { agent_type, tool, scope_key, ask, by }, agent_type being the attempt's type
//   (the held call's ctx.type.name; with no live check, tasks.agent_type, the same name). Revocation
//   is GrantRepo.revoke (the socket's `revoke`), with no gate method.
// - Replacement (§6, G29): an ask approved while no live check waits on it (fleetd restarted: a
//   new PolicyGate over the same store) records a one-shot replacement approval for (task, tool,
//   input_key); the replacement session's first call with that tool and normalised input
//   (inputKeyOf) is allowed without an ask, and the next identical call asks again. It emits no
//   event (the replacement session is the engine's, not pinned). An abort, by contrast, withdraws
//   the ask (R12), so a process that dies while fleetd runs leaves nothing to replace.
// - Error streak (§6, §4 Loop detection): counted from recordResult only, per attempt (ref.attempt);
//   a result with isError || denied extends it, any other resets it. At loops.error_streak in a
//   row: the attempt is stopping for the gate (only fleet_handoff passes, evaluate's stop reason)
//   and { kind: 'attempt-failed', task, failure: 'loop' } is emitted once. check's own denies do
//   not count until the engine reports their results.
// - Issues (4b, §6 Who answers): a held call's ask raises the issue { account: routed_to, kind: 'ask', root: the
//   task's top-level pipeline root (the tests use top-level pipelines only) } in the transaction that creates the
//   ask (IssueRepo.raise upserts, so asks of one pipeline share an issue, one event each, §9), and marks the ask's
//   issue_raised_at; its push follows the commit (IssueRepo's onRaise). sweep(), run once at fleetd's start, does
//   the same for a pending ask with no issue (one an older fleetd left); never twice for one ask.
// - Rules (10a, DESIGN §6 Prose and guards; the ids are evaluate.test.ts's): check's deny is
//   { allow: false, rule?: RuleId, reason }; every deny the gate returns has one, and an allow is as before (no rule).
//   tool_calls.rule: an evaluator deny's rule; a held call's ask rule however it settles (verdict allow on approve,
//   deny with the person's reason, withdrawn); null for an allow with no ask in this check (a grant, a task approval
//   and a replacement included, as evaluate allows those) and for G204's own-handoff allow. The gate's own denies:
//   gate.check-only, gate.citations, gate.internal, gate.aborted, and 3k's gate.revision-rung (a spec-revision verdict
//   off an @escalation rung) and gate.revision-notes (a spec-revision with notes not { kind, text }). A needs-human verdict on a signal already aborted is
//   recorded as a held call aborted a moment later would be, withdrawn with the ask's rule; gate.aborted is the abort
//   while a result tool's tree was written, where no evaluator rule fired.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, SEED_BUDGET_MS } from '../helpers/store.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { fsTreeView, type FsTreeView } from '../helpers/tree-view.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STOP_REASON, agentType, call, fakeApprovals, makeCtx, policyTree, ruleIds } from './ctx.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { AgentType, FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { CitationGroup, Fn, TaskId } from '../../src/domain.ts';
import { evaluate, type ToolCall } from '../../src/policy/evaluate.ts';
import { inputKeyOf } from '../../src/policy/keys.ts';
import { createCitationValidator, type CitationValidator, type TreeView } from '../../src/policy/citations.ts';
import { PolicyGate, type AttemptRef } from '../../src/policy/gate.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const t = policyTree();

const implementer = agentType('implementer');                 // esa, writable, grey `Bash:npm publish`
const porter: AgentType = { ...structuredClone(implementer), name: 'porter' };   // another writable type, same grey
const judge = agentType('judge');                             // claude, read-only, git

// ---------------------------------------------------------------------------------------
// Harness.

/** The events the gate emits (STEP-1-PLAN §2.4 EngineEvent's parked, unparked, attempt-failed), declared here so
 *  this file does not wait on 4c's engine.ts. */
type GateEvent =
  | { kind: 'parked'; task: TaskId; ask: number } | { kind: 'unparked'; task: TaskId; ask: number }
  | { kind: 'attempt-failed'; task: TaskId; failure: string; handoff?: unknown }
  | { kind: string; [k: string]: unknown };
type EngineEvent = GateEvent;

class FakeEngine {
  events: EngineEvent[] = [];
  async handle(ev: EngineEvent): Promise<void> {
    this.events.push(ev);
  }
  of(kind: EngineEvent['kind']): EngineEvent[] {
    return this.events.filter((e) => e.kind === kind);
  }
}

type ValidateCtx = Parameters<CitationValidator['validate']>[1];
interface SpyValidator extends CitationValidator { calls: { groups: CitationGroup[]; ctx: ValidateCtx }[] }

function spyValidator(): SpyValidator {
  const real = createCitationValidator();
  const v: SpyValidator = {
    calls: [],
    validate(groups, ctx) {
      v.calls.push({ groups, ctx });
      return real.validate(groups, ctx);
    },
    manifest: (groups, current) => real.manifest(groups, current),
  };
  return v;
}

interface H {
  clock: FakeClock; store: Store; cfg: FleetConfig; engine: FakeEngine; validator: SpyValidator;
  tree: FsTreeView; gate: PolicyGate;
}

let h: H;

function newGate(x: Omit<H, 'gate'>): PolicyGate {
  return new PolicyGate({
    store: x.store, config: () => x.cfg, clock: x.clock, engine: x.engine, citations: x.validator, tree: () => x.tree,
  });
}

function setup(): H {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'the basic config tree loads cleanly');
  const base = { clock, store, cfg, engine: new FakeEngine(), validator: spyValidator(), tree: fsTreeView(t.worktree, 'rev1') };
  // A filler attempt first, so attempt row ids and attempt numbers differ below.
  const filler = seedAttempt({ ...base, gate: undefined as unknown as PolicyGate }, {});
  store.attempts.end(filler.attempt, { state: 'done' });
  return { ...base, gate: newGate(base) };
}

interface SeedOpts { account?: string; type?: AgentType; node?: string; fn?: Fn; out?: string[]; root?: TaskId }

/** A running task on a software-like pipeline and its running attempt; the AttemptRef for it. */
function seedAttempt(x: H, o: SeedOpts = {}): AttemptRef {
  const type = o.type ?? implementer;
  const root = o.root ?? seedPipeline(x.store, { account: o.account ?? 'owner', template: 'software-like' });
  x.store.db.prepare('UPDATE pipelines SET template_def = ? WHERE root = ?')
    .run(JSON.stringify(x.cfg.templates.get('software-like')), root);
  const task = x.store.tasks.insert({
    template: 'software-like', node: o.node ?? 'implement', fn: o.fn ?? 'produce', root, seq: 1, state: 'running',
    performer: type.name === 'judge' ? { kind: 'judge' } : { kind: 'agent', type: type.name }, agent_type: type.name === 'judge' ? null : type.name, out_artifacts: o.out ?? [],
    max_attempts: 2, budget_active_ms: SEED_BUDGET_MS, created_by: 'test',
  });
  const attempt = x.store.attempts.start({
    task, endpoint: type.model !== undefined ? 'anthropic' : 'llama-router', model: type.model ?? 'flash-next',
    account: o.account ?? 'owner', agent_type_def: type, template_def: {},
  });
  return { task, attempt, ctx: makeCtx(type, { taskId: task }) };
}

const rootOf = (ref: AttemptRef): TaskId => h.store.tasks.get(ref.task)!.root;
const sig = (): AbortSignal => new AbortController().signal;
const check = (ref: AttemptRef, c: ToolCall, signal: AbortSignal = sig()) => h.gate.check(ref, c, { signal });

const publish = (command = 'npm publish'): ToolCall => call('bash', { command });

/** 'pending' unless p settled by the next macrotask. Never await a promise expected to stay pending. */
async function settledState<T>(p: Promise<T>): Promise<'pending' | 'settled'> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  await new Promise((r) => setImmediate(r));
  return done ? 'settled' : 'pending';
}

function assertCode(fn: () => void, code: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.equal((e as { code?: unknown }).code, code, `error code (message: ${(e as Error).message})`);
    return true;
  });
}

/** Hold a grey call and return its promise and its ask id (the one new pending ask). */
async function hold(ref: AttemptRef, c: ToolCall = publish(), signal: AbortSignal = sig()) {
  const before = new Set(h.store.asks.pending().map((a) => a.id));
  const p = h.gate.check(ref, c, { signal });
  assert.equal(await settledState(p), 'pending', 'a grey-zone call is held');
  const fresh = h.store.asks.pending().filter((a) => !before.has(a.id));
  assert.equal(fresh.length, 1, 'exactly one new ask');
  return { p, ask: fresh[0]!.id };
}

const cite = (header: string, path = 'src/a.ts', lines: [number, number][] = [[1, 1]]): CitationGroup[] =>
  [{ header, citations: [{ path, lines }] }];
const LONG_HEADER = Array.from({ length: 41 }, (_, i) => `w${i}`).join(' ');

/** What the real validator says for these groups at this test's tree and cap. */
function expected(groups: CitationGroup[], required = false) {
  return createCitationValidator().validate(groups, { tree: h.tree, artifactDir: t.artifacts, headerWords: 40, required });
}

beforeEach(() => { h = setup(); });
afterEach(() => h.store.close());

// ---------------------------------------------------------------------------------------

describe('allow and deny pass straight through, each recorded (§6 one audit trail)', () => {
  it('an allowed call resolves allow at once and is recorded with verdict allow', async () => {
    const ref = seedAttempt(h);
    assert.notEqual(ref.attempt, 1, 'the harness offsets attempt ids from n');
    const c = call('read', { path: 'src/a.ts' });
    assert.deepEqual(await check(ref, c), { allow: true });
    const rows = h.store.attempts.toolCalls(ref.attempt);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.tool, 'read');
    assert.deepEqual(rows[0]!.input, c.input);
    assert.equal(rows[0]!.verdict, 'allow');
    assert.equal(rows[0]!.reason, null);
    assert.deepEqual(h.store.asks.pending(), []);
    assert.deepEqual(h.engine.events, []);
  });

  it('a denied call resolves with the evaluator\'s reason and is recorded with verdict deny', async () => {
    const ref = seedAttempt(h);
    const c = call('write', { path: '.gitignore', content: 'x\n' });
    const v = evaluate(c, makeCtx(implementer, { taskId: ref.task }), fakeApprovals());
    assert.equal(v.v, 'deny');
    const r = await check(ref, c);
    assert.deepEqual(r, { allow: false, rule: 'invariant.gitignore', reason: (v as { reason: string }).reason });
    const rows = h.store.attempts.toolCalls(ref.attempt);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.verdict, 'deny');
    assert.equal(rows[0]!.rule, 'invariant.gitignore');
    assert.equal(rows[0]!.reason, (v as { reason: string }).reason);
    assert.deepEqual(h.store.asks.pending(), []);
    assert.deepEqual(h.engine.events, []);
  });

  it('every check is one row, in call order, on its own attempt', async () => {
    const a = seedAttempt(h);
    const b = seedAttempt(h);
    await check(a, call('read', { path: 'src/a.ts' }));
    await check(a, call('write', { path: 'sub/.gitignore', content: '' }));
    await check(b, call('ls', { path: '.' }));
    await check(a, call('bash', { command: 'ls' }));
    assert.deepEqual(h.store.attempts.toolCalls(a.attempt).map((r) => [r.tool, r.verdict]),
      [['read', 'allow'], ['write', 'deny'], ['bash', 'allow']]);
    assert.deepEqual(h.store.attempts.toolCalls(b.attempt).map((r) => [r.tool, r.verdict]), [['ls', 'allow']]);
  });

  it('a read-only type is never held: what would ask is denied (G11, §6 Grey zone)', async () => {
    const greyJudge: AgentType = { ...structuredClone(judge), grey: ['Grep'] };   // a grey tool would ask
    const ref = seedAttempt(h, { type: greyJudge, node: 'judge-tests', fn: 'check' });
    const r = await check(ref, call('Grep', { pattern: 'x' }));
    assert.match((r as { reason?: string }).reason ?? '', /read-only types never ask/);
    assert.equal(r.allow, false);
    assert.deepEqual(h.store.asks.pending(), []);
    assert.deepEqual(h.engine.events, []);
  });
});

describe('fleet result tools: citations validated at the check (§4a Out, G26)', () => {
  it('a failing group is denied with the validator\'s reason, recorded, and the agent keeps its turn', async () => {
    const ref = seedAttempt(h);
    const groups = cite(LONG_HEADER);
    const want = expected(groups);
    assert.equal(want.ok, false);
    const r = await check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: groups }));
    assert.deepEqual(r, { allow: false, rule: 'gate.citations', reason: (want as { reason: string }).reason });
    const rows = h.store.attempts.toolCalls(ref.attempt);
    assert.equal(rows.at(-1)!.verdict, 'deny');
    assert.equal(rows.at(-1)!.reason, (want as { reason: string }).reason);
    assert.deepEqual(h.engine.events, [], 'no event: the denial does not end or fail the attempt');
  });

  it('a citation of a missing file is denied naming it', async () => {
    const ref = seedAttempt(h);
    const r = await check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: cite('the fix', 'src/nope.ts') }));
    assert.equal(r.allow, false);
    assert.match((r as { reason: string }).reason, /src\/nope\.ts/);
  });

  it('a passing list is allowed with the pinned groups (rev = the snapshot tree\'s) and no engine event', async () => {
    const ref = seedAttempt(h);
    const groups = cite('where the parser starts');
    const want = expected(groups);
    assert.equal(want.ok, true);
    const r = await check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: groups }));
    assert.equal(r.allow, true);
    assert.deepEqual((r as { pinned?: CitationGroup[] }).pinned, (want as { pinned: CitationGroup[] }).pinned);
    assert.equal((r as { pinned: CitationGroup[] }).pinned[0]!.citations[0]!.rev, 'rev1');
    assert.equal(h.store.attempts.toolCalls(ref.attempt).at(-1)!.verdict, 'allow');
    assert.deepEqual(h.engine.events, [], 'the handoff event is the recorder\'s (step 2), not the gate\'s');
  });

  it('the validator gets the snapshot tree, the artifact dir and policy.json\'s header cap', async () => {
    h.cfg.policy.citation_header_words = 3;
    const ref = seedAttempt(h);
    const groups = cite('one two three four');
    const r = await check(ref, call('fleet_escalate', { reason: 'spec flaw', citations: groups }));
    assert.equal(r.allow, false, 'a four-word header over a cap of 3');
    assert.equal(h.validator.calls.length, 1);
    const { groups: g, ctx } = h.validator.calls[0]!;
    assert.deepEqual(g, groups);
    assert.equal(ctx.tree.rev, 'rev1');
    assert.equal(ctx.artifactDir, t.artifacts);
    assert.equal(ctx.headerWords, 3);
  });

  it('citations are required exactly where the node declares outputs (G26)', async () => {
    const facts = seedAttempt(h, { type: h.cfg.agents.get('fact-gatherer')!, node: 'facts', fn: 'produce', out: ['fact-sheet'] });
    const r1 = await check(facts, call('fleet_handoff', { outcome: 'done', summary: 's', citations: [] }));
    assert.equal(r1.allow, false);
    assert.equal((r1 as { reason: string }).reason, (expected([], true) as { reason: string }).reason);
    assert.equal(h.validator.calls.at(-1)!.ctx.required, true);

    const impl = seedAttempt(h, { node: 'implement', fn: 'produce', out: [] });
    const r2 = await check(impl, call('fleet_handoff', { outcome: 'done', summary: 's' }));   // citations absent = []
    assert.deepEqual(r2, { allow: true, pinned: [] });
    assert.equal(h.validator.calls.at(-1)!.ctx.required, false);
    assert.deepEqual(h.validator.calls.at(-1)!.groups, []);
  });

  it('every result tool on its backend is validated: fleet_ask, fleet_verdict, fleet_answer, fleet_escalate (claude); fleet_handoff, fleet_escalate, ask_parent (esa)', async () => {
    const bad = cite(LONG_HEADER);
    const reason = (expected(bad) as { reason: string }).reason;
    // D-P19(2): each where its performer is offered it (classify.ts roleRefusal).
    const j = seedAttempt(h, { type: judge, node: 'judge-tests', fn: 'check' });
    const q = seedAttempt(h, { type: judge, node: '@question', fn: 'check', root: rootOf(j) });
    const p = seedAttempt(h, { type: agentType('producer'), node: 'facts', fn: 'produce' });
    for (const [ref, tool] of [[j, 'fleet_verdict'], [j, 'fleet_escalate'], [q, 'fleet_answer'], [p, 'fleet_ask'], [p, 'fleet_handoff']] as const) {
      assert.deepEqual(await check(ref, call(tool, { citations: bad })), { allow: false, rule: 'gate.citations', reason }, tool);
    }
    const w = seedAttempt(h);
    for (const tool of ['fleet_handoff', 'fleet_escalate', 'ask_parent']) {
      assert.deepEqual(await check(w, call(tool, { citations: bad })), { allow: false, rule: 'gate.citations', reason }, tool);
    }
    assert.equal(h.validator.calls.length, 8);
  });

  it('D-P19(2): the ending follows who performs the task (classify.ts roleRefusal, as the engine routes it)', async () => {
    const ok = cite('the failing assertion');
    const reviewer = { ...h.cfg.agents.get('reviewer')!, tools: [...h.cfg.agents.get('reviewer')!.tools, 'fleet_verdict'] };
    const review = seedAttempt(h, { type: reviewer, node: 'review', fn: 'check' });
    const v = await check(review, call('fleet_verdict', { decision: 'accept', notes: 'n', citations: ok }));
    assert.equal(!v.allow && v.rule, 'gate.check-only', 'an agent-performed check ends with a handoff, never a verdict');
    const judgeWithHandoff = { ...judge, tools: [...judge.tools, 'fleet_handoff'] };
    const gate = seedAttempt(h, { type: judgeWithHandoff, node: 'judge-tests', fn: 'check' });
    const hd = await check(gate, call('fleet_handoff', { outcome: 'done', summary: 's', review: 'accept', citations: ok }));
    assert.equal(!hd.allow && hd.rule, 'gate.check-only', 'a judge\'s check never takes a handoff');
    const rung = seedAttempt(h, { type: judgeWithHandoff, node: '@escalation', fn: 'check', root: rootOf(gate) });
    const rh = await check(rung, call('fleet_handoff', { outcome: 'done', summary: 's', citations: ok }));
    assert.equal(!rh.allow && rh.rule, 'gate.check-only', 'nor does a rung');
  });

  it('fleet_verdict and fleet_answer only on a check node: a gate or a ladder rung (G19)', async () => {
    const ok = cite('the failing assertion');
    const producer = seedAttempt(h, { type: h.cfg.agents.get('fact-gatherer')!, node: 'facts', fn: 'produce', out: ['fact-sheet'] });
    for (const tool of ['fleet_verdict', 'fleet_answer']) {
      const r = await check(producer, call(tool, { decision: 'accept', notes: 'n', citations: ok }));
      assert.equal(r.allow, false, `${tool} on a produce node`);
      assert.equal(h.store.attempts.toolCalls(producer.attempt).at(-1)!.verdict, 'deny');
    }
    const gate = seedAttempt(h, { type: judge, node: 'judge-tests', fn: 'check' });
    assert.equal((await check(gate, call('fleet_verdict', { decision: 'accept', notes: 'n', citations: ok }))).allow, true);
    const root = rootOf(gate);
    const rung = seedAttempt(h, { type: judge, node: '@question', fn: 'check', root });
    assert.equal((await check(rung, call('fleet_answer', { answer: 'yes', citations: ok }))).allow, true);
    // The producer's own result tool still passes.
    assert.equal((await check(producer, call('fleet_handoff', { outcome: 'done', summary: 's', citations: ok }))).allow, true);
  });
});

describe('needs-human: the held call (§6 Grey zone, §4 States)', () => {
  it('creates one pending ask, emits parked, and stays pending with the clock a year on', async () => {
    const ref = seedAttempt(h);
    const c = publish();
    const { p, ask } = await hold(ref, c);
    const a = h.store.asks.get(ask)!;
    assert.equal(a.state, 'pending');
    assert.equal(a.task, ref.task);
    assert.equal(a.attempt, ref.attempt);
    assert.equal(a.tool, 'bash');
    assert.deepEqual(a.input, c.input);
    assert.equal(a.input_key, inputKeyOf(c));
    assert.equal(a.scope_key, 'npm publish');
    assert.match(a.reason ?? '', /npm publish/);
    assert.equal(a.routed_to, 'owner');
    assert.deepEqual(h.engine.events, [{ kind: 'parked', task: ref.task, ask }]);

    await h.clock.advanceAsync(365 * DAY_MS);
    assert.equal(await settledState(p), 'pending', 'no timeout (§6)');
    assert.equal(h.clock.pending, 0, 'the gate takes no timer for a held call');
    assert.equal(h.store.asks.get(ask)!.state, 'pending');
    assert.equal(h.store.asks.pending().length, 1);
    assert.equal(h.store.tasks.get(ref.task)!.state, 'running', 'the gate never writes task state');
    assert.equal(h.store.attempts.get(ref.attempt)!.state, 'running');
    assert.equal(h.store.attempts.toolCalls(ref.attempt).length, 0, 'a held call is recorded when it settles');
  });

  it('approve(once) resolves allow, emits unparked, records the answer; an identical call later asks again', async () => {
    const ref = seedAttempt(h);
    const { p, ask } = await hold(ref);
    h.clock.advance(5000);
    h.gate.approve(ask, 'once', 'owner');
    assert.deepEqual(await p, { allow: true });
    const a = h.store.asks.get(ask)!;
    assert.equal(a.state, 'approved');
    assert.equal(a.scope, 'once');
    assert.equal(a.answered_by, 'owner');
    assert.equal(a.answered_at, T0 + 5000);
    assert.deepEqual(h.engine.events, [{ kind: 'parked', task: ref.task, ask }, { kind: 'unparked', task: ref.task, ask }]);
    const rows = h.store.attempts.toolCalls(ref.attempt);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.tool, 'bash');
    assert.equal(rows[0]!.verdict, 'allow');

    const again = await hold(ref);
    assert.notEqual(again.ask, ask, 'once is that call only; nothing is left for a replacement');
  });

  it('deny(reason) resolves deny with that reason and unparks; the task is not failed (§4 States)', async () => {
    const ref = seedAttempt(h);
    const { p, ask } = await hold(ref);
    h.gate.deny(ask, 'not from a worker, please', 'owner');
    assert.deepEqual(await p, { allow: false, rule: 'ask.bash-grey', reason: 'not from a worker, please' });
    const a = h.store.asks.get(ask)!;
    assert.equal(a.state, 'denied');
    assert.equal(a.deny_reason, 'not from a worker, please');
    assert.equal(a.answered_by, 'owner');
    assert.deepEqual(h.engine.events, [{ kind: 'parked', task: ref.task, ask }, { kind: 'unparked', task: ref.task, ask }]);
    assert.equal(h.store.attempts.get(ref.attempt)!.state, 'running');
    assert.equal(h.store.tasks.get(ref.task)!.state, 'running');
    const rows = h.store.attempts.toolCalls(ref.attempt);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.verdict, 'deny');
    assert.equal(rows[0]!.reason, 'not from a worker, please');
  });

  it('approve(task): the same prefix in the same task is allowed without an ask; in another task, even of the same pipeline, it is asked', async () => {
    const ref = seedAttempt(h);
    const { p, ask } = await hold(ref);
    h.gate.approve(ask, 'task', 'owner');
    assert.deepEqual(await p, { allow: true });
    assert.equal(h.store.asks.get(ask)!.scope, 'task');

    const asksBefore = h.store.asks.pending().length;
    assert.deepEqual(await check(ref, publish('npm publish --tag next')), { allow: true });
    assert.deepEqual(await check(ref, publish('npm test && npm publish')), { allow: true });
    assert.equal(h.store.asks.pending().length, asksBefore, 'no new ask in the approved task');
    assert.deepEqual(h.store.grants.active('implementer'), [], 'a task scope is not a grant');

    const sameType = seedAttempt(h, { root: rootOf(ref) });
    await hold(sameType, publish('npm publish --tag next'));
  });

  it('approve(type) adds a grant: allowed in another task of that type, asked in a task of another type, asked again after revoke', async () => {
    const ref = seedAttempt(h);
    const { p, ask } = await hold(ref);
    h.gate.approve(ask, 'type', 'owner');
    assert.deepEqual(await p, { allow: true });
    const grants = h.store.grants.active('implementer');
    assert.equal(grants.length, 1);
    assert.equal(grants[0]!.tool, 'bash');
    assert.equal(grants[0]!.scope_key, 'npm publish');
    assert.equal(grants[0]!.ask, ask);
    assert.equal(grants[0]!.created_by, 'owner');

    const sibling = seedAttempt(h);
    assert.deepEqual(await check(sibling, publish('npm publish --dry-run')), { allow: true });
    const otherType = seedAttempt(h, { type: porter });
    const held = await hold(otherType);

    h.store.grants.revoke(grants[0]!.id, 'owner');
    await hold(sibling, publish('npm publish --dry-run'));
    h.gate.deny(held.ask, 'no', 'owner');
    await held.p;
  });
});

describe('abort: the call\'s signal withdraws the ask (R12)', () => {
  it('withdraws, emits unparked, resolves deny, records withdrawn; a later approve or deny is a conflict', async () => {
    const ref = seedAttempt(h);
    const ac = new AbortController();
    const { p, ask } = await hold(ref, publish(), ac.signal);
    ac.abort();
    const r = await p;
    assert.equal(r.allow, false);
    assert.equal(h.store.asks.get(ask)!.state, 'withdrawn');
    assert.deepEqual(h.engine.events, [{ kind: 'parked', task: ref.task, ask }, { kind: 'unparked', task: ref.task, ask }]);
    assert.deepEqual(h.store.attempts.toolCalls(ref.attempt).map((r) => r.verdict), ['withdrawn']);
    assertCode(() => h.gate.approve(ask, 'once', 'owner'), 'conflict');
    assertCode(() => h.gate.deny(ask, 'late', 'owner'), 'conflict');
    assert.equal(h.store.asks.get(ask)!.state, 'withdrawn');
    assert.equal(h.engine.events.length, 2, 'nothing more is emitted');
  });

  it('an abort after the answer changes nothing: the ask stays approved, no more events or rows', async () => {
    const ref = seedAttempt(h);
    const ac = new AbortController();
    const { p, ask } = await hold(ref, publish(), ac.signal);
    h.gate.approve(ask, 'once', 'owner');
    assert.deepEqual(await p, { allow: true });
    ac.abort();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.store.asks.get(ask)!.state, 'approved');
    assert.deepEqual(h.engine.events, [{ kind: 'parked', task: ref.task, ask }, { kind: 'unparked', task: ref.task, ask }]);
    assert.deepEqual(h.store.attempts.toolCalls(ref.attempt).map((r) => r.verdict), ['allow']);
  });

  it('a signal already aborted when check is called: deny, no pending ask, no unbalanced parked', async () => {
    const ref = seedAttempt(h);
    const ac = new AbortController();
    ac.abort();
    const p = check(ref, publish(), ac.signal);
    assert.equal(await settledState(p), 'settled', 'not held');
    assert.equal((await p).allow, false);
    assert.deepEqual(h.store.asks.pending(), []);
    const asks = h.store.db.prepare('SELECT state FROM asks WHERE task = ?').all(ref.task) as { state: string }[];
    assert.ok(asks.every((a) => a.state === 'withdrawn'), 'an ask, if created, is withdrawn');
    const kinds = h.engine.events.map((e) => e.kind);
    assert.ok(kinds.length === 0 || (kinds.length === 2 && kinds[0] === 'parked' && kinds[1] === 'unparked'),
      `parked and unparked balance: ${JSON.stringify(kinds)}`);
  });

  it('an answered ask is a conflict the second time, with no extra grant or event; an unknown ask is not_found', async () => {
    const ref = seedAttempt(h);
    const { p, ask } = await hold(ref);
    h.gate.approve(ask, 'type', 'owner');
    await p;
    assertCode(() => h.gate.approve(ask, 'type', 'owner'), 'conflict');
    assertCode(() => h.gate.deny(ask, 'no', 'owner'), 'conflict');
    assert.equal(h.store.grants.active('implementer').length, 1);
    assert.equal(h.engine.events.length, 2);
    assert.equal(h.store.asks.get(ask)!.state, 'approved');
    assertCode(() => h.gate.approve(9999, 'once', 'owner'), 'not_found');
    assertCode(() => h.gate.deny(9999, 'no', 'owner'), 'not_found');
  });
});

describe('who answers (§3 Accounts, §6 Who answers)', () => {
  it('an ask on the owner\'s pipeline and one on the second person\'s are both routed to the engineer', async () => {
    assert.equal(h.cfg.accounts.get('owner')!.engineer, true);
    assert.notEqual(h.cfg.accounts.get('second')!.engineer, true);
    const mine = await hold(seedAttempt(h, { account: 'owner' }));
    const hers = await hold(seedAttempt(h, { account: 'second' }));
    assert.equal(h.store.asks.get(mine.ask)!.routed_to, 'owner');
    assert.equal(h.store.asks.get(hers.ask)!.routed_to, 'owner');
    assert.deepEqual(h.store.asks.pending('second'), []);
  });

  it('approve or deny by an account other than routed_to is refused and changes nothing', async () => {
    const ref = seedAttempt(h, { account: 'second' });
    const { p, ask } = await hold(ref);
    assertCode(() => h.gate.approve(ask, 'type', 'second'), 'forbidden');
    assertCode(() => h.gate.deny(ask, 'no', 'second'), 'forbidden');
    assert.equal(h.store.asks.get(ask)!.state, 'pending');
    assert.equal(await settledState(p), 'pending');
    assert.deepEqual(h.store.grants.active('implementer'), []);
    assert.equal(h.engine.of('unparked').length, 0);
    h.gate.approve(ask, 'once', 'owner');
    assert.deepEqual(await p, { allow: true });
    assert.equal(h.store.asks.get(ask)!.answered_by, 'owner');
  });
});

describe('an ask raises its issue at once (§6 Who answers, §9; 4b)', () => {
  it('a held call raises one event on its pipeline\'s issue for routed_to as it parks, and never again', async () => {
    const a = seedAttempt(h, { account: 'owner' });
    const at = h.clock.now();
    const held = await hold(a);
    const open = h.store.issues.open();
    assert.equal(open.length, 1, 'raised with the ask, no age needed');
    assert.equal(open[0]!.account, 'owner');
    assert.equal(open[0]!.kind, 'ask');
    assert.equal(open[0]!.root, rootOf(a));
    assert.equal(h.store.issues.events(open[0]!.id).length, 1);
    assert.equal(h.store.asks.get(held.ask)!.issue_raised_at, at);

    h.clock.advance(DAY_MS);
    h.gate.sweep();
    assert.equal(h.store.issues.open().length, 1);
    assert.equal(h.store.issues.events(open[0]!.id).length, 1, 'not raised again');
    assert.equal(await settledState(held.p), 'pending', 'raising an issue does not settle the call');
  });

  it('asks on two pipelines raise two issues; the second person\'s goes to the owner', async () => {
    const mine = seedAttempt(h, { account: 'owner' });
    const hers = seedAttempt(h, { account: 'second' });
    const h1 = await hold(mine);
    const h2 = await hold(hers);
    const open = h.store.issues.open();
    assert.deepEqual(open.map((i) => [i.account, i.root]).sort(), [['owner', rootOf(mine)], ['owner', rootOf(hers)]].sort());
    assert.deepEqual(h.store.issues.open('second'), []);
    assert.notEqual(h.store.asks.get(h1.ask)!.issue_raised_at, null);
    assert.notEqual(h.store.asks.get(h2.ask)!.issue_raised_at, null);
  });

  it('two asks of one pipeline share its issue, one event each (§9: one issue per pipeline)', async () => {
    const a = seedAttempt(h);
    const b = seedAttempt(h, { root: rootOf(a) });
    await hold(a);
    await hold(b);
    const open = h.store.issues.open();
    assert.equal(open.length, 1);
    assert.equal(h.store.issues.events(open[0]!.id).length, 2);
  });

  it('sweep (once, at start) raises a pending ask an older fleetd left with no issue, once; an answered ask raises none', () => {
    const a = seedAttempt(h, { account: 'owner' });
    const b = seedAttempt(h, { account: 'owner' });
    const ask = (ref: AttemptRef): number => h.store.asks.create({
      task: ref.task, attempt: ref.attempt, tool: 'bash', input: { command: 'npm publish' }, input_key: 'k',
      scope_key: 'npm publish', reason: 'grey', routed_to: 'owner',
    });
    const left = ask(a);
    const answered = ask(b);
    h.store.asks.answer(answered, { state: 'denied', by: 'owner', deny_reason: 'no' });
    h.gate.sweep();
    const open = h.store.issues.open();
    assert.deepEqual(open.map((i) => i.root), [rootOf(a)]);
    assert.equal(h.store.asks.get(left)!.issue_raised_at, h.clock.now());
    assert.equal(h.store.asks.get(answered)!.issue_raised_at, null);
    h.gate.sweep();
    assert.equal(h.store.issues.events(open[0]!.id).length, 1, 'once');
  });
});

describe('the error streak (§6 last policy bullet, §4 Loop detection, loops.json)', () => {
  const err = { tool: 'bash', isError: true, denied: false };
  const ok = { tool: 'bash', isError: false, denied: false };
  const handoff = () => call('fleet_handoff', { outcome: 'gave-up', summary: 'stopped', citations: [] });

  it('error_streak (4) errors in a row: stopping, and one attempt-failed loop event', async () => {
    const ref = seedAttempt(h);
    for (let i = 0; i < 3; i++) h.gate.recordResult(ref, err);
    assert.deepEqual(h.engine.events, []);
    assert.equal((await check(ref, call('bash', { command: 'ls' }))).allow, true, 'three is not yet a streak');
    h.gate.recordResult(ref, err);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.engine.of('attempt-failed'), [{ kind: 'attempt-failed', task: ref.task, failure: 'loop' }]);

    const r = await check(ref, call('bash', { command: 'ls' }));
    assert.equal(r.allow, false);
    assert.match((r as { reason: string }).reason, new RegExp(STOP_REASON));
    assert.equal((await check(ref, handoff())).allow, true, 'fleet_handoff is the one call still allowed');

    h.gate.recordResult(ref, err);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.engine.of('attempt-failed').length, 1, 'emitted once');
  });

  it('a success in between resets the count', async () => {
    const ref = seedAttempt(h);
    for (let i = 0; i < 3; i++) h.gate.recordResult(ref, err);
    h.gate.recordResult(ref, ok);
    for (let i = 0; i < 3; i++) h.gate.recordResult(ref, err);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.engine.events, []);
    assert.equal((await check(ref, call('bash', { command: 'ls' }))).allow, true);
    h.gate.recordResult(ref, err);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.engine.of('attempt-failed').length, 1);
  });

  it('denies count: a denied result extends the streak', async () => {
    const ref = seedAttempt(h);
    h.gate.recordResult(ref, { tool: 'write', isError: true, denied: true });
    h.gate.recordResult(ref, err);
    h.gate.recordResult(ref, { tool: 'write', isError: false, denied: true });
    h.gate.recordResult(ref, { tool: 'bash', isError: true, denied: true });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.engine.of('attempt-failed'), [{ kind: 'attempt-failed', task: ref.task, failure: 'loop' }]);
  });

  it('check\'s own denies do not count until their results are reported', async () => {
    const ref = seedAttempt(h);
    for (let i = 0; i < 6; i++) assert.equal((await check(ref, call('write', { path: '.gitignore', content: '' }))).allow, false);
    assert.deepEqual(h.engine.events, []);
    assert.equal((await check(ref, call('bash', { command: 'ls' }))).allow, true);
  });

  it('the streak is per attempt', async () => {
    const a = seedAttempt(h);
    const b = seedAttempt(h);
    for (let i = 0; i < 3; i++) h.gate.recordResult(a, err);
    h.gate.recordResult(b, err);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.engine.events, []);
    h.gate.recordResult(a, err);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.engine.of('attempt-failed'), [{ kind: 'attempt-failed', task: a.task, failure: 'loop' }]);
    assert.equal((await check(b, call('bash', { command: 'ls' }))).allow, true);
  });

  it('the threshold is loops.json\'s error_streak', async () => {
    h.cfg.loops.error_streak = 2;
    const ref = seedAttempt(h);
    h.gate.recordResult(ref, err);
    h.gate.recordResult(ref, err);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.engine.of('attempt-failed').length, 1);
  });
});

describe('replacement: a recorded approval allows one matching call (§6 Replacement, G29)', () => {
  it('after a restart, approving the parked ask lets the replacement session make that call once', async () => {
    const ref = seedAttempt(h);
    const c = call('bash', { command: 'npm publish', timeout: 120 });
    const first = await hold(ref, c);
    // fleetd restarts: the held promise is gone with the old process; the ask stays pending.
    const restarted = newGate(h);
    h.gate = restarted;
    const eventsBefore = h.engine.events.length;
    restarted.approve(first.ask, 'once', 'owner');
    await new Promise((r) => setImmediate(r));
    assert.equal(h.store.asks.get(first.ask)!.state, 'approved');
    assert.equal(h.engine.events.length, eventsBefore, 'no live waiter: no event');
    assert.equal(await settledState(first.p), 'pending', 'the old process\'s promise is not this gate\'s');

    // The replacement session: same task, same attempts row (G29), a fresh ctx.
    const replacement: AttemptRef = { task: ref.task, attempt: ref.attempt, ctx: makeCtx(implementer, { taskId: ref.task }) };
    const asksBefore = h.store.asks.pending().length;
    const different = await hold(replacement, publish('npm publish --tag next'));   // same prefix, other input: asked
    restarted.deny(different.ask, 'not that one', 'owner');
    await different.p;
    // Normalised input (G14): key order and whitespace at string ends do not matter.
    assert.deepEqual(await check(replacement, call('bash', { timeout: 120, command: '  npm publish ' })), { allow: true });
    assert.equal(h.store.asks.pending().length, asksBefore, 'no new ask for the recorded approval');
    await hold(replacement, c);   // exactly one: the next identical call asks again
  });

  // D-P19(6), §6 Replacement: a task still parked on the ask (its session gone) is requeued by the answer, the answer
  // appended to its attempt's handoff; a task no longer parked (the fake engine above never moved it) gets no event.
  for (const answer of ['approve', 'deny'] as const) {
    it(`a late ${answer} of a parked task's ask: the note joins the handoff and the task is requeued (outage)`, async () => {
      const ref = seedAttempt(h);
      const first = await hold(ref);
      h.store.db.prepare("UPDATE tasks SET state = 'needs-approval' WHERE id = ?").run(ref.task);
      h.store.attempts.setHandoff(ref.attempt, 'wrote two of three files');
      const restarted = newGate(h);
      h.gate = restarted;
      const before = h.engine.events.length;
      if (answer === 'approve') restarted.approve(first.ask, 'once', 'owner');
      else restarted.deny(first.ask, 'not now', 'owner');
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(h.engine.events.slice(before), [{ kind: 'outage', task: ref.task, reason: 'its ask was answered after its session ended' }]);
      const handoff = h.store.attempts.get(ref.attempt)!.handoff as string;
      assert.ok(handoff.startsWith('wrote two of three files\n\nfleetd: ask '), handoff);
      assert.match(handoff, answer === 'approve' ? /was approved \(once\); make that call again$/ : /was denied: not now$/);
    });
  }

  it('a replacement approval is bound to its task', async () => {
    const ref = seedAttempt(h);
    const first = await hold(ref);
    const restarted = newGate(h);
    h.gate = restarted;
    restarted.approve(first.ask, 'once', 'owner');
    const other = seedAttempt(h);
    await hold(other);
  });
});

// ---------------------------------------------------------------------------------------
// Added at the 5c implementation review (try 1): failure handling, attempt-bound replacements,
// streak pruning, nested and cyclic pipelines.
//
// Pinned:
// - check never throws or rejects: an internal failure (here a failing tool_calls write) is
//   { allow: false } with a generic reason.
// - Settling a held call is one store.tx (the ask's state, any approval or grant, the
//   tool_calls row). If it throws, the call still settles as a deny, unparked is emitted, the
//   ask is withdrawn and nothing else of the answer is left (no grant); approve and deny rethrow,
//   an abort never throws.
// - A replacement approval is the attempt's (§6 Replacement is the replacement session of the
//   same attempt): an n+1 retry of the task does not inherit it. Only scope 'once' records one;
//   task and type scopes already cover the replacement session, and a revoke stops it.
// - attemptEnded(attempt) drops the attempt's streak.
// - sweep's issue root is the top-level pipeline's root, following pipelines.parent_task; a
//   cycle stops the walk.

describe('failures settle the call (review try 1)', () => {
  const failRecording = (): void => {
    h.store.attempts.recordToolCall = () => { throw new Error('disk full'); };
  };

  it('a failing tool_calls write on an allowed call is a deny, not a rejection', async () => {
    const ref = seedAttempt(h);
    failRecording();
    const r = await check(ref, call('read', { path: 'src/a.ts' }));
    assert.equal(r.allow, false);
  });

  it('approve whose tx fails: the call settles as a deny, unparks, the ask is withdrawn, no grant is left, approve throws', async () => {
    const ref = seedAttempt(h);
    const { p, ask } = await hold(ref);
    failRecording();
    assert.throws(() => h.gate.approve(ask, 'type', 'owner'), /disk full/);
    const r = await p;
    assert.equal(r.allow, false);
    assert.equal(h.store.asks.get(ask)!.state, 'withdrawn');
    assert.deepEqual(h.store.grants.active('implementer'), [], 'the grant rolled back with the answer');
    assert.deepEqual(h.engine.events, [{ kind: 'parked', task: ref.task, ask }, { kind: 'unparked', task: ref.task, ask }]);
  });

  it('an abort whose tx fails still settles the call and does not throw', async () => {
    const ref = seedAttempt(h);
    const ac = new AbortController();
    const { p, ask } = await hold(ref, publish(), ac.signal);
    failRecording();
    assert.doesNotThrow(() => ac.abort());
    assert.equal((await p).allow, false);
    assert.equal(h.store.asks.get(ask)!.state, 'withdrawn');
    assert.equal(h.engine.of('unparked').length, 1);
  });
});

describe('replacement approvals are the attempt\'s, scope once only (review try 1)', () => {
  it('an n+1 retry of the task does not inherit a replacement approval', async () => {
    const ref = seedAttempt(h);
    const first = await hold(ref);
    const restarted = newGate(h);
    h.gate = restarted;
    restarted.approve(first.ask, 'once', 'owner');
    h.store.attempts.end(ref.attempt, { state: 'failed' });
    const next = h.store.attempts.start({
      task: ref.task, endpoint: 'llama-router', model: 'flash-next', account: 'owner', agent_type_def: implementer, template_def: {},
    });
    const retry: AttemptRef = { task: ref.task, attempt: next, ctx: makeCtx(implementer, { taskId: ref.task }) };
    await hold(retry);
  });

  it('a type-scope approval after a restart records no replacement: once revoked, the call asks', async () => {
    const ref = seedAttempt(h);
    const first = await hold(ref);
    const restarted = newGate(h);
    h.gate = restarted;
    restarted.approve(first.ask, 'type', 'owner');
    const grant = h.store.grants.active('implementer')[0]!;
    h.store.grants.revoke(grant.id, 'owner');
    const replacement: AttemptRef = { task: ref.task, attempt: ref.attempt, ctx: makeCtx(implementer, { taskId: ref.task }) };
    await hold(replacement);
  });

  it('a task-scope approval after a restart records no replacement row', async () => {
    const ref = seedAttempt(h);
    const first = await hold(ref);
    const restarted = newGate(h);
    h.gate = restarted;
    restarted.approve(first.ask, 'task', 'owner');
    const n = h.store.db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE kind = 'replacement'").get() as { c: number };
    assert.equal(n.c, 0);
    const replacement: AttemptRef = { task: ref.task, attempt: ref.attempt, ctx: makeCtx(implementer, { taskId: ref.task }) };
    assert.deepEqual(await check(replacement, publish()), { allow: true }, 'the task scope covers it');
  });
});

describe('streak pruning and pipeline roots (review try 1)', () => {
  const err = { tool: 'bash', isError: true, denied: false };

  it('attemptEnded drops the attempt\'s streak', async () => {
    const ref = seedAttempt(h);
    for (let i = 0; i < 3; i++) h.gate.recordResult(ref, err);
    h.gate.attemptEnded(ref.attempt);
    h.gate.recordResult(ref, err);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.engine.events, []);
  });

  it('a nested pipeline\'s ask raises on the top-level pipeline\'s issue', async () => {
    const top = seedAttempt(h);
    const childRoot = seedPipeline(h.store, { account: 'owner', template: 'software-like', parent_task: top.task });
    const child = seedAttempt(h, { root: childRoot });
    await hold(child);
    assert.deepEqual(h.store.issues.open().map((i) => i.root), [rootOf(top)]);
  });

  it('a parent_task cycle does not hang the walk', async () => {
    const a = seedAttempt(h);
    const bRoot = seedPipeline(h.store, { account: 'owner', template: 'software-like', parent_task: a.task });
    const b = seedAttempt(h, { root: bRoot });
    h.store.db.prepare('UPDATE pipelines SET parent_task = ? WHERE root = ?').run(b.task, rootOf(a));
    await hold(b);
    assert.equal(h.store.issues.open().length, 1);
  });
});

describe('the tree dep may be async and gets the call (7a, G270)', () => {
  type AsyncTree = (ref: AttemptRef, call: ToolCall) => Promise<TreeView>;
  /** A gate over h's store and config whose tree is `tree` (cast: GateDeps.tree is sync until 7a's gate.ts). */
  const asyncGate = (tree: AsyncTree): PolicyGate => new PolicyGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: h.validator,
    tree: tree as unknown as (ref: AttemptRef) => TreeView,
  });

  function onlyHere(): TreeView {
    const dir = tmpDir('fleetd-gate-tree-');
    mkdirSync(join(dir, 'only'));
    writeFileSync(join(dir, 'only/here.ts'), 'one\ntwo\n');
    return fsTreeView(dir, 'call-tree');
  }

  it('is awaited and receives the call; a file only that view holds is allowed, pinned to its rev', async () => {
    const view = onlyHere();
    const seen: { ref: AttemptRef; call: ToolCall }[] = [];
    const gate = asyncGate(async (ref, c) => {
      seen.push({ ref, call: c });
      await new Promise((r) => setImmediate(r));
      return view;
    });
    const ref = seedAttempt(h);
    const c = call('fleet_handoff', { outcome: 'done', summary: 's', citations: cite('the new file', 'only/here.ts', [[1, 2]]) });
    const r = await gate.check(ref, c, { signal: sig() });
    assert.ok(r.allow, r.allow ? '' : r.reason);
    assert.equal((r as { pinned: CitationGroup[] }).pinned[0]!.citations[0]!.rev, view.rev);
    assert.equal(seen.length, 1, 'asked once');
    assert.equal(seen[0]!.ref, ref);
    assert.deepEqual(seen[0]!.call, c, 'with the call as issued');
    assert.equal(h.store.attempts.toolCalls(ref.attempt).at(-1)!.verdict, 'allow');

    const r2 = await gate.check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: cite('old', 'src/a.ts') }), { signal: sig() });
    assert.equal(r2.allow, false, 'validated against the awaited view, which lacks src/a.ts');
    assert.match((r2 as { reason: string }).reason, /src\/a\.ts/);
  });

  it('is not asked for a call that is not a result tool', async () => {
    let asked = 0;
    const gate = asyncGate(async () => { asked++; return onlyHere(); });
    const ref = seedAttempt(h);
    assert.equal((await gate.check(ref, call('read', { path: 'src/a.ts' }), { signal: sig() })).allow, true);
    assert.equal((await gate.check(ref, call('bash', { command: 'ls' }), { signal: sig() })).allow, true);
    assert.equal(asked, 0);
  });

  it('7a review: a result call with no citation groups writes no tree', async () => {
    let asked = 0;
    const gate = asyncGate(async () => { asked++; return onlyHere(); });
    const ref = seedAttempt(h);
    await gate.check(ref, call('fleet_handoff', { outcome: 'done', summary: 's' }), { signal: sig() });
    await gate.check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: [] }), { signal: sig() });
    assert.equal(asked, 0);
    assert.equal(h.store.attempts.toolCalls(ref.attempt).length, 2, 'both still decided and recorded');
  });

  it('7a review: a call aborted while its tree was written is withdrawn, not decided', async () => {
    const ac = new AbortController();
    const view = onlyHere();
    const gate = asyncGate(async () => { ac.abort(); return view; });
    const ref = seedAttempt(h);
    const r = await gate.check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: cite('the new file', 'only/here.ts', [[1, 2]]) }),
      { signal: ac.signal });
    assert.equal(r.allow, false, 'not allowed');
    assert.match((r as { reason: string }).reason, /abort/);
    assert.equal(h.store.attempts.toolCalls(ref.attempt).at(-1)!.verdict, 'withdrawn');
  });

  it('a tree that rejects is a deny, recorded, never a rejection', async () => {
    const gate = asyncGate(async () => { throw new Error('write-tree failed'); });
    const ref = seedAttempt(h);
    const r = await gate.check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: cite('x', 'only/here.ts') }), { signal: sig() });
    assert.equal(r.allow, false);
    assert.equal(h.store.attempts.toolCalls(ref.attempt).at(-1)!.verdict, 'deny');
  });
});

describe('tool_calls.rule (10a; DESIGN §6 Prose and guards)', () => {
  const INTERNAL = 'fleetd could not decide or record this call; it is denied';
  const lastRow = (ref: AttemptRef) => h.store.attempts.toolCalls(ref.attempt).at(-1)!;
  const gateWithTree = (tree: () => Promise<TreeView>): PolicyGate => new PolicyGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: h.validator, tree,
  });
  const failRecording = (): void => {
    h.store.attempts.recordToolCall = () => { throw new Error('disk full'); };
  };
  const cited = (): ToolCall => call('fleet_handoff', { outcome: 'done', summary: 's', citations: cite('x', 'src/a.ts') });

  describe('an allow with no ask: null', () => {
    it('a plain allow, and a result tool that passes', async () => {
      const ref = seedAttempt(h);
      assert.deepEqual(await check(ref, call('read', { path: 'src/a.ts' })), { allow: true });
      assert.equal(lastRow(ref).rule, null);
      assert.equal((await check(ref, cited())).allow, true);
      assert.equal(lastRow(ref).rule, null);
    });

    it('G204: the job\'s own handoff file', async () => {
      const dir = tmpDir('fleetd-gate-handoff-');
      const file = join(dir, 'handoff.md');
      const ref: AttemptRef = { ...seedAttempt(h), handoffFile: file };
      assert.deepEqual(await check(ref, call('write', { path: file, content: 'note' })), { allow: true });
      assert.equal(lastRow(ref).verdict, 'allow');
      assert.equal(lastRow(ref).rule, null);
    });

    it('covered by a task approval or a type grant: this check asked nothing', async () => {
      const ref = seedAttempt(h);
      const held = await hold(ref);
      h.gate.approve(held.ask, 'task', 'owner');
      await held.p;
      assert.deepEqual(await check(ref, publish('npm publish --tag next')), { allow: true });
      assert.equal(lastRow(ref).rule, null);
      const other = seedAttempt(h);
      const typed = await hold(other);
      h.gate.approve(typed.ask, 'type', 'owner');
      await typed.p;
      assert.deepEqual(await check(other, publish('npm publish --dry-run')), { allow: true });
      assert.equal(lastRow(other).rule, null);
    });

    it('a replacement approval spent after a restart', async () => {
      const ref = seedAttempt(h);
      const first = await hold(ref);
      h.gate = newGate(h);
      h.gate.approve(first.ask, 'once', 'owner');
      assert.equal(h.store.attempts.toolCalls(ref.attempt).length, 0, 'no live check, no row at the answer');
      assert.deepEqual(await check(ref, publish()), { allow: true });
      assert.equal(lastRow(ref).rule, null);
    });
  });

  describe('an evaluator deny: its rule, on the row and the result', () => {
    const rows: [string, ToolCall][] = [
      ['tool.not-among', call('Agent', {})],
      ['read.outside', call('read', { path: join(t.outside, 'secret.txt') })],
      ['git.denied', call('bash', { command: 'git push' })],
      ['invariant.git-dir', call('write', { path: '.git/config', content: 'x' })],
    ];
    for (const [rule, c] of rows) {
      it(rule, async () => {
        const ref = seedAttempt(h);
        const v = evaluate(c, makeCtx(implementer, { taskId: ref.task }), fakeApprovals());
        assert.ok(v.v === 'deny', JSON.stringify(v));
        assert.deepEqual(await check(ref, c), { allow: false, rule, reason: v.reason });
        const row = lastRow(ref);
        assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', rule, v.reason]);
      });
    }

    it('a tripped streak: stop.handoff-only', async () => {
      const ref = seedAttempt(h);
      for (let i = 0; i < h.cfg.loops.error_streak; i++) h.gate.recordResult(ref, { tool: 'bash', isError: true, denied: false });
      const r = await check(ref, call('bash', { command: 'ls' }));
      assert.equal(r.allow, false);
      assert.equal((r as { rule?: string }).rule, 'stop.handoff-only');
      assert.equal(lastRow(ref).rule, 'stop.handoff-only');
    });

    it('a read-only type\'s converted ask: a deny with the ask\'s rule', async () => {
      const greyJudge: AgentType = { ...structuredClone(judge), grey: ['Grep'] };
      const ref = seedAttempt(h, { type: greyJudge, node: 'judge-tests', fn: 'check' });
      const r = await check(ref, call('Grep', { pattern: 'x' }));
      assert.equal((r as { rule?: string }).rule, 'ask.grey-tool');
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'ask.grey-tool', 'read-only types never ask: Grep is grey for this type']);
    });
  });

  describe('a held call: the ask\'s rule however it settles', () => {
    for (const scope of ['once', 'task', 'type'] as const) {
      it(`approved (${scope}): verdict allow beside the rule, the result a plain allow`, async () => {
        const ref = seedAttempt(h);
        const { p, ask } = await hold(ref);
        h.gate.approve(ask, scope, 'owner');
        assert.deepEqual(await p, { allow: true });
        const row = lastRow(ref);
        assert.deepEqual([row.verdict, row.rule, row.reason], ['allow', 'ask.bash-grey', null]);
      });
    }

    it('each ask keeps its own rule', async () => {
      const ref = seedAttempt(h);
      const { p, ask } = await hold(ref, call('write', { path: 'CLAUDE.md', content: 'x' }));
      h.gate.approve(ask, 'once', 'owner');
      await p;
      assert.equal(lastRow(ref).rule, 'ask.executable-config');
      const bound = await hold(ref, call('write', { path: join(t.home, '.cache/uv/x'), content: 'x' }));
      h.gate.approve(bound.ask, 'once', 'owner');
      await bound.p;
      assert.equal(lastRow(ref).rule, 'ask.home-bind');
    });

    it('denied by a person: the person\'s reason, the ask\'s rule', async () => {
      const ref = seedAttempt(h);
      const { p, ask } = await hold(ref);
      h.gate.deny(ask, 'not today', 'owner');
      assert.deepEqual(await p, { allow: false, rule: 'ask.bash-grey', reason: 'not today' });
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'ask.bash-grey', 'not today']);
    });

    it('withdrawn by the signal: the ask\'s rule, the reason unchanged', async () => {
      const ref = seedAttempt(h);
      const ac = new AbortController();
      const { p } = await hold(ref, publish(), ac.signal);
      ac.abort();
      const reason = 'the call was aborted; its ask is withdrawn';
      assert.deepEqual(await p, { allow: false, rule: 'ask.bash-grey', reason });
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['withdrawn', 'ask.bash-grey', reason]);
    });

    it('a signal already aborted at the check: withdrawn with the ask\'s rule, the reason unchanged', async () => {
      const ref = seedAttempt(h);
      const ac = new AbortController();
      ac.abort();
      const reason = 'the call was aborted before it could be asked';
      assert.deepEqual(await check(ref, publish(), ac.signal), { allow: false, rule: 'ask.bash-grey', reason });
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['withdrawn', 'ask.bash-grey', reason]);
    });
  });

  describe('the gate\'s own denies', () => {
    it('gate.check-only: a verdict off a check node, the reason unchanged', async () => {
      const reason = "fleet_verdict is for a check node only; this task's function is produce";
      const c = call('fleet_verdict', { decision: 'accept', notes: 'n', citations: [] });
      const j = seedAttempt(h, { type: judge, node: 'facts', fn: 'produce' });
      assert.deepEqual(await check(j, c), { allow: false, rule: 'gate.check-only', reason });
      const row = lastRow(j);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'gate.check-only', reason]);
    });

    // 3k: spec-revision is planned only on an escalation rung, and string notes would read as a clarification.
    const REVISION_NOTES_OBJ = { kind: 'reqs-change', text: 'acceptance 2 changes' };
    it('gate.revision-rung: spec-revision at a gate or check-cards is denied in-turn (a question rung: no verdict at all)', async () => {
      const reason = 'spec-revision is decided only on a rung deciding an escalation; here, escalate with notes saying what is wrong in the card or spec';
      const c = call('fleet_verdict', { decision: 'spec-revision', notes: REVISION_NOTES_OBJ, citations: [] });
      const gate = seedAttempt(h, { type: judge, node: 'judge-tests', fn: 'check' });
      for (const ref of [gate, seedAttempt(h, { type: judge, node: 'check-cards', fn: 'check' })]) {
        assert.deepEqual(await check(ref, c), { allow: false, rule: 'gate.revision-rung', reason });
        const row = lastRow(ref);
        assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'gate.revision-rung', reason]);
      }
      // D-P19(2): a question rung is answered or escalated; any verdict there is refused first (classify.ts roleRefusal).
      const question = seedAttempt(h, { type: judge, node: '@question', fn: 'check', root: rootOf(gate) });
      assert.equal((await check(question, c) as { rule?: string }).rule, 'gate.check-only');
      // control: other decisions at a gate are untouched
      assert.equal((await check(gate, call('fleet_verdict', { decision: 'escalate', notes: 'the card is wrong', citations: [] }))).allow, true);
    });

    it('G81 gate.dismiss-defects: only on an escalation rung, at Fable or the user, in an open QA round, with a reason', async () => {
      const dismiss = (notes: string) => call('fleet_verdict', { decision: 'dismiss-defects', notes, citations: [] });
      const escalated = seedAttempt(h, { type: judge, node: 'check-cards', fn: 'check' });
      const spec = rootOf(escalated);
      /** An escalation rung over the escalated task, at `rung`, with the spec's revision record. */
      const rungAt = (rung: 'judge' | 'fable', revision: unknown): AttemptRef => {
        h.store.tasks.update(spec, { notes: { revision } });
        const esc = h.store.escalations.create({ task: escalated.task, trigger: { kind: 'fleet_escalate', reason: 'false positive' }, rung });
        const ref = seedAttempt(h, { type: judge, node: '@escalation', fn: 'check', root: spec });
        h.store.tasks.update(ref.task, { trigger: { escalation: esc } });
        return ref;
      };
      const open = { phase: 'cards', carry_snapshot: false, qa: [99] };
      const denied = async (ref: AttemptRef, notes: string, re: RegExp) => {
        const r = await check(ref, dismiss(notes)) as { allow: boolean; rule?: string; reason?: string };
        assert.equal(r.allow, false, JSON.stringify(r));
        assert.equal(r.rule, 'gate.dismiss-defects');
        assert.match(r.reason ?? '', re);
      };
      await denied(escalated, 'already fixed', /only on an escalation rung/);
      await denied(rungAt('judge', open), 'already fixed', /only Fable or the person/);
      await denied(rungAt('fable', { ...open, phase: 'spent' }), 'already fixed', /not in an open QA defect round/);
      await denied(rungAt('fable', { phase: 'cards', carry_snapshot: false }), 'already fixed', /not in an open QA defect round/);
      await denied(rungAt('fable', open), '  ', /needs its reason/);
      assert.equal((await check(rungAt('fable', open), dismiss('the crash is fixed by card 3'))).allow, true);
      assert.equal((await check(rungAt('fable', { ...open, phase: 'delta' }), dismiss('a refused delta: no card needed'))).allow, true);
      // Owner, 2026-11-15: `defects` names fleetd's labels; checked here, with a plain reason.
      const labelled = { ...open, defects: [{ label: 'D1', qa: 99, description: 'a' }, { label: 'D2', qa: 99, description: 'b' }],
        dismissed: [{ label: 'D1', by: 'user', reason: 'dup' }] };
      const some = async (revision: unknown, defects: unknown, re?: RegExp) => {
        const r = await check(rungAt('fable', revision), call('fleet_verdict', { decision: 'dismiss-defects', notes: 'n', defects, citations: [] })) as { allow: boolean; rule?: string; reason?: string };
        if (re === undefined) return assert.equal(r.allow, true, JSON.stringify(r));
        assert.deepEqual([r.allow, r.rule], [false, 'gate.dismiss-defects']);
        assert.match(r.reason ?? '', re);
      };
      // Some of them retries the escalated task: refused while it is not escalated (here it is running).
      await some(labelled, ['D2']);   // D1 already dismissed: D2 is the rest, so all of them (no retry)
      const none = { ...labelled, dismissed: [] };
      await some(none, ['D2'], /not escalated/);
      h.store.db.prepare(`UPDATE tasks SET state = 'escalated' WHERE id = ?`).run(escalated.task);
      await some(none, ['D2']);
      await some(labelled, ['D9'], /D9 is not a kept defect of this round; its labels are D1, D2/);
      await some(labelled, ['D1'], /D1 is already dismissed/);
      await some(labelled, [], /lists the labels/);
      await some(labelled, 'D2', /lists the labels/);
      await some(open, ['D1'], /have no labels/);
    });

    it('D-P7 gate.returned: only a node reading the input of a pipeline a person started may return it', async () => {
      const returned = call('fleet_handoff', { outcome: 'returned', summary: '1. no done criteria', citations: [] });
      // software-like facts reads `card`, its input, and declares an output, as the spec's draft does: a returned
      // handoff with no citations is allowed there (a missing done criterion has nothing to cite); a done one is not.
      const facts = seedAttempt(h, { node: 'facts', out: ['fact-sheet'] });
      assert.equal((await check(facts, returned)).allow, true);
      assert.equal((await check(facts, call('fleet_handoff', { outcome: 'done', summary: 's', citations: [] })) as { rule?: string }).rule, 'gate.citations');
      const review = seedAttempt(h, { node: 'review' });                // reads nothing of the person's
      const r = await check(review, returned) as { allow: boolean; rule?: string; reason?: string };
      assert.deepEqual([r.allow, r.rule], [false, 'gate.returned']);
      assert.match(r.reason ?? '', /does not work from them/);
      const spawned = seedAttempt(h, { node: 'facts' });               // a card pipeline a spec spawned
      h.store.db.prepare('UPDATE pipelines SET parent_task = ? WHERE root = ?').run(facts.task, rootOf(spawned));
      assert.equal((await check(spawned, returned) as { rule?: string }).rule, 'gate.returned');
    });

    it('D-P7 (owner, 2026-11-15): check-cards in a spec change\'s round may answer spec-revision, kind reqs-change only', async () => {
      const cc = seedAttempt(h, { type: judge, node: 'check-cards', fn: 'check' });
      const spec = rootOf(cc);
      h.store.db.prepare('UPDATE pipelines SET template_def = ? WHERE root = ?').run(JSON.stringify(h.cfg.templates.get('spec-like')), spec);
      const rev = (n: unknown) => call('fleet_verdict', { decision: 'spec-revision', notes: n, citations: [] });
      const scope = { kind: 'reqs-change', text: 'done criterion 3 no longer holds' };
      // no spec change open: the rung rule as before
      assert.equal((await check(cc, rev(scope)) as { rule?: string }).rule, 'gate.revision-rung');
      h.store.tasks.update(spec, { notes: { revision: { phase: 'cards', carry_snapshot: false, spec_change: { text: 'split 2', task: 1 } } } });
      assert.equal((await check(cc, rev(scope))).allow, true, 'no revised file needed: the revised spec stands');
      const r = await check(cc, rev({ kind: 'spec-change', text: 'x' })) as { rule?: string; reason?: string };
      assert.equal(r.rule, 'gate.revision-notes');
      assert.match(r.reason ?? '', /re-approves/);
    });

    it('gate.revision-notes: spec-revision on an escalation rung needs { kind, text } notes', async () => {
      const reason = 'a spec-revision\'s notes are { "kind": "reqs-change", "text": ... } when the person\'s requirements or done criteria change (the person re-approves), { "kind": "spec-change", "text": ... } when the spec changes but they do not, or { "kind": "clarification", "text": ... } when it only clarifies';
      const gate = seedAttempt(h, { type: judge, node: 'judge-tests', fn: 'check' });
      const rung = seedAttempt(h, { type: judge, node: '@escalation', fn: 'check', root: rootOf(gate) });
      assert.deepEqual(await check(rung, call('fleet_verdict', { decision: 'spec-revision', notes: 'requirements changed', citations: [] })), { allow: false, rule: 'gate.revision-notes', reason });
      const row = lastRow(rung);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'gate.revision-notes', reason]);
      // 3h (G484, ruled): a requirements change needs `revised` citing a file in the reviser's own artifact dir (the policy
      // tree's artifacts/notes.md here); a clarification's is checked when present, never required. Check order: the
      // rung and notes rules come first, so the calls above (no revised) keep gate.revision-rung and -notes.
      const revised = [{ header: 'The revised spec', citations: [{ path: join(t.artifacts, 'notes.md') }] }];
      for (const notes of [REVISION_NOTES_OBJ, { kind: 'clarification', text: 'wording only' }]) {
        assert.equal((await check(rung, call('fleet_verdict', { decision: 'spec-revision', notes, revised, citations: [] }))).allow, true, notes.kind);
      }
      assert.equal((await check(rung, call('fleet_verdict', { decision: 'spec-revision', notes: { kind: 'clarification', text: 'wording only' }, citations: [] }))).allow, true,
        'a clarification without revised');
    });

    it('gate.send-back-target: a send-back must name a node it can go to (2026-11-08: Fable named "task 13")', async () => {
      const verdict = (target?: string) => call('fleet_verdict', { decision: 'send-back', notes: 'n', citations: [], ...(target === undefined ? {} : { target }) });
      const gate = seedAttempt(h, { type: judge, node: 'judge-card', fn: 'check' });
      const allowed = (h.cfg.templates.get('software-like')!.nodes.find((n) => n.id === 'judge-card')!.send_back ?? []);
      const reason = `target must be a node id of the template, one of: ${allowed.join(', ')} (not a task id)`;
      assert.deepEqual(await check(gate, verdict('task 13')), { allow: false, rule: 'gate.send-back-target', reason });
      assert.deepEqual([lastRow(gate).verdict, lastRow(gate).rule], ['deny', 'gate.send-back-target']);
      assert.equal((await check(gate, verdict(allowed[0]))).allow, true);
      if (allowed.length === 1) assert.equal((await check(gate, verdict())).allow, true, 'one target: it may be left out');

      // An escalation rung: any node of the escalated task's template, and it must be named.
      const failed = seedAttempt(h, { node: 'implement', root: rootOf(gate) });
      const esc = h.store.escalations.create({ task: failed.task, trigger: { kind: 'attempts' }, rung: 'fable' });
      const rung = seedAttempt(h, { type: judge, node: '@escalation', fn: 'check', root: rootOf(gate) });
      h.store.db.prepare('UPDATE tasks SET trigger = ? WHERE id = ?').run(JSON.stringify({ escalation: esc }), rung.task);
      const nodes = h.cfg.templates.get('software-like')!.nodes.map((n) => n.id);
      assert.deepEqual(await check(rung, verdict('task 13')), { allow: false, rule: 'gate.send-back-target',
        reason: `target must be a node id of the template, one of: ${nodes.join(', ')} (not a task id)` });
      assert.equal((await check(rung, verdict())).allow, false, 'a rung names its target');
      assert.equal((await check(rung, verdict('implement'))).allow, true);

      // A failed effect's escalation has no node to send back to.
      const eff = h.store.escalations.create({ task: failed.task, trigger: { kind: 'effect', op: { op: 'commit-gate' } }, rung: 'fable' });
      const effRung = seedAttempt(h, { type: judge, node: '@escalation', fn: 'check', root: rootOf(gate) });
      h.store.db.prepare('UPDATE tasks SET trigger = ? WHERE id = ?').run(JSON.stringify({ escalation: eff }), effRung.task);
      assert.deepEqual(await check(effRung, verdict('implement')),
        { allow: false, rule: 'gate.send-back-target', reason: 'this node has no send-back target; accept or escalate instead' });
    });

    it('gate.citations: the validator\'s reason verbatim', async () => {
      const ref = seedAttempt(h);
      const groups = cite(LONG_HEADER);
      const reason = (expected(groups) as { reason: string }).reason;
      assert.deepEqual(await check(ref, call('fleet_handoff', { outcome: 'done', summary: 's', citations: groups })), { allow: false, rule: 'gate.citations', reason });
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'gate.citations', reason]);
    });

    it('gate.aborted: aborted while the tree was written, withdrawn, the reason unchanged', async () => {
      const ac = new AbortController();
      const gate = gateWithTree(async () => { ac.abort(); return h.tree; });
      const ref = seedAttempt(h);
      const reason = 'the call was aborted while its tree was written';
      assert.deepEqual(await gate.check(ref, cited(), { signal: ac.signal }), { allow: false, rule: 'gate.aborted', reason });
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['withdrawn', 'gate.aborted', reason]);
    });

    it('gate.internal: a tree that rejects, recorded', async () => {
      const gate = gateWithTree(async () => { throw new Error('write-tree failed'); });
      const ref = seedAttempt(h);
      assert.deepEqual(await gate.check(ref, cited(), { signal: sig() }), { allow: false, rule: 'gate.internal', reason: INTERNAL });
      const row = lastRow(ref);
      assert.deepEqual([row.verdict, row.rule, row.reason], ['deny', 'gate.internal', INTERNAL]);
    });

    it('gate.internal: no row can be written, on an allow, an evaluator deny and a result tool', async () => {
      const ref = seedAttempt(h);
      failRecording();
      const want = { allow: false, rule: 'gate.internal', reason: INTERNAL };
      assert.deepEqual(await check(ref, call('read', { path: 'src/a.ts' })), want);
      assert.deepEqual(await check(ref, call('Agent', {})), want);
      assert.deepEqual(await check(ref, cited()), want);
    });

    describe('gate.internal is recorded when the row can be written (implementation review)', () => {
      const once = { allow: false, rule: 'gate.internal', reason: INTERNAL };
      const internalRows = (ref: AttemptRef) => h.store.attempts.toolCalls(ref.attempt)
        .map((r) => [r.tool, r.verdict, r.rule, r.reason, r.call_id]);
      const row = (callId: string) => ['bash', 'deny', 'gate.internal', INTERNAL, callId];

      it('asks.create throws: one row with the call id', async () => {
        const ref = seedAttempt(h);
        h.store.asks.create = () => { throw new Error('asks down'); };
        assert.deepEqual(await h.gate.check(ref, publish(), { signal: sig(), callId: 'c-1' }), once);
        assert.deepEqual(internalRows(ref), [row('c-1')]);
        assert.deepEqual(h.engine.events, []);
      });

      for (const how of ['approve', 'deny', 'abort'] as const) {
        it(`asks.${how === 'abort' ? 'withdraw' : 'answer'} throws at ${how}: the tx rolled back, one row, the call settled`, async () => {
          const ref = seedAttempt(h);
          const ac = new AbortController();
          const p = h.gate.check(ref, publish(), { signal: ac.signal, callId: 'c-2' });
          assert.equal(await settledState(p), 'pending');
          const ask = h.store.asks.pending()[0]!.id;
          const fail = (): never => { throw new Error('asks down'); };
          if (how === 'abort') {
            h.store.asks.withdraw = fail;
            ac.abort();
          } else {
            h.store.asks.answer = fail;
            assert.throws(() => (how === 'approve' ? h.gate.approve(ask, 'once', 'owner') : h.gate.deny(ask, 'no', 'owner')), /asks down/);
          }
          assert.deepEqual(await p, once);
          assert.deepEqual(internalRows(ref), [row('c-2')]);
          assert.equal(h.engine.of('unparked').length, 1);
        });
      }

      it('the held row fails after its answer: the rollback leaves one gate.internal row, not two', async () => {
        const ref = seedAttempt(h);
        const p = h.gate.check(ref, publish(), { signal: sig(), callId: 'c-3' });
        assert.equal(await settledState(p), 'pending');
        const ask = h.store.asks.pending()[0]!.id;
        const real = h.store.attempts.recordToolCall.bind(h.store.attempts);
        let n = 0;
        h.store.attempts.recordToolCall = (c) => {
          if (n++ === 0) { real(c); throw new Error('after the write'); }
          return real(c);
        };
        assert.throws(() => h.gate.approve(ask, 'once', 'owner'), /after the write/);
        assert.deepEqual(await p, once);
        assert.deepEqual(internalRows(ref), [row('c-3')]);
      });

      it('a result tool whose row write fails once: one gate.internal row', async () => {
        const ref = seedAttempt(h);
        const real = h.store.attempts.recordToolCall.bind(h.store.attempts);
        let n = 0;
        h.store.attempts.recordToolCall = (c) => {
          if (n++ === 0) throw new Error('once');
          return real(c);
        };
        const c = cited();
        assert.deepEqual(await h.gate.check(ref, c, { signal: sig(), callId: 'c-4' }), once);
        assert.deepEqual(internalRows(ref), [['fleet_handoff', 'deny', 'gate.internal', INTERNAL, 'c-4']]);
      });

      it('no row can be written at all: still a deny, never a rejection', async () => {
        const ref = seedAttempt(h);
        h.store.asks.create = () => { throw new Error('asks down'); };
        failRecording();
        assert.deepEqual(await check(ref, publish()), once);
        assert.deepEqual(h.store.attempts.toolCalls(ref.attempt), []);
      });

      it('an ESA tool_result then fills the gate row (no engine row): fillToolResult finds it', async () => {
        const ref = seedAttempt(h);
        h.store.asks.create = () => { throw new Error('asks down'); };
        await h.gate.check(ref, publish(), { signal: sig(), callId: 'c-5' });
        assert.equal(h.store.attempts.hasToolCall(ref.attempt, 'c-5', { open: true }), true);
      });
    });

    it('gate.internal: settling a held call fails, by approve and by abort', async () => {
      const ref = seedAttempt(h);
      const ac = new AbortController();
      const a = await hold(ref);
      const b = await hold(ref, publish('npm publish --tag x'), ac.signal);
      failRecording();
      const want = { allow: false, rule: 'gate.internal', reason: INTERNAL };
      assert.throws(() => h.gate.approve(a.ask, 'once', 'owner'), /disk full/);
      assert.deepEqual(await a.p, want);
      ac.abort();
      assert.deepEqual(await b.p, want);
    });
  });

  it('completeness: every gate.* id in RULES fires above; a row\'s rule is always one of RULES', async () => {
    // An agent type listing both (D-P19(2)), on a produce node: its verdict is refused by role, its handoff validated.
    const ref = seedAttempt(h, { type: { ...judge, name: 'mixed', tools: [...judge.tools, 'fleet_handoff'] }, node: 'facts', fn: 'produce' });
    const ac = new AbortController();
    await check(ref, call('fleet_verdict', { citations: [] }));
    await check(ref, call('fleet_handoff', { citations: cite(LONG_HEADER) }));
    await gateWithTree(async () => { ac.abort(); return h.tree; }).check(ref, cited(), { signal: ac.signal });
    await gateWithTree(async () => { throw new Error('no'); }).check(ref, cited(), { signal: sig() });
    await check(ref, call('Agent', {}));
    await check(ref, call('Read', { file_path: 'src/a.ts' }));
    const rules = h.store.attempts.toolCalls(ref.attempt).map((r) => r.rule);
    assert.deepEqual(rules, ['gate.check-only', 'gate.citations', 'gate.aborted', 'gate.internal', 'tool.not-among', null]);
    // gate.out-artifact (3c) fires in test/policy/gate-out-artifact.test.ts, which needs an artifact-dir fixture;
    // gate.revision-rung and gate.revision-notes (3k), gate.send-back-target and gate.dismiss-defects (G81), fire in "the gate's own denies" above.
    const elsewhere = ['gate.out-artifact', 'gate.revision-rung', 'gate.revision-notes', 'gate.send-back-target', 'gate.dismiss-defects', 'gate.returned'];
    assert.deepEqual(ruleIds().filter((id) => id.startsWith('gate.') && !elsewhere.includes(id) && !rules.includes(id)), []);
  });

  it('the point of it: firings count per rule and type from the store (DESIGN §6)', async () => {
    const a = seedAttempt(h);
    const b = seedAttempt(h, { type: porter });
    await check(a, call('Agent', {}));
    await check(a, call('Agent', {}));
    await check(a, call('read', { path: 'src/a.ts' }));
    await check(b, call('Agent', {}));
    await check(b, call('bash', { command: 'git push' }));
    const counts = h.store.db.prepare(`
      SELECT tasks.agent_type AS type, tool_calls.rule AS rule, COUNT(*) AS n
      FROM tool_calls JOIN attempts ON attempts.id = tool_calls.attempt JOIN tasks ON tasks.id = attempts.task
      WHERE tool_calls.rule IS NOT NULL GROUP BY 1, 2 ORDER BY 1, 2`).all().map((r) => ({ ...r }));
    assert.deepEqual(counts, [
      { type: 'implementer', rule: 'tool.not-among', n: 2 },
      { type: 'porter', rule: 'git.denied', n: 1 },
      { type: 'porter', rule: 'tool.not-among', n: 1 },
    ]);
  });
});
