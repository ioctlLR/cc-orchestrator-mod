// Sub-item 4d, part 1: routing rules (STEP-1-PLAN.md §2.4 "Plans and effects", §3 Item 4 "4d"
// and its review notes, §7 G4, G20, G25, G29, G34, G35; DESIGN.md §0, §4 Routing, Outcomes and
// gates, Integrate, Commits and snapshots, Escalation, States, §5 lever 3, §10 fleet_handoff,
// fleet_verdict). The ladder is test/templates/ladder.test.ts; revisions, the delta, QA and
// G34 are test/templates/delta.test.ts. All three share test/templates/harness-4d.ts.
//
// Seam (src/templates/*, written by the implementer). The deciders are pure functions returning
// Plans that engine.ts applies (§2.4); which new ops plan.ts grows (round counting, ladder rows
// and nodes, attempt ends, deliver-answer, snapshot-and-reset with a follow-up, on-failure plans
// for async effects, waiting_reapproval, task field updates) and the deciders' own signatures
// are the implementer's. The tests drive TemplateEngine (assign, promote, claim, handle) and
// pin only these exports and additions:
//
//   routing.ts  export function steeringCandidates(agent: AgentType): string[]
//                   [] with no local_equivalent; [it] for a string; the list as given for a
//                   string[] (G25's future list form).
//               export function roundsExhaustedRung(node: NodeDef): Rung
//                   'fable' for a gate (a judge check with commit: true), else 'fleetd'.
//   ladder.ts   export function entryRung(kind: 'escalation' | 'question'): Rung
//               export function nextRung(from: Rung, o?: { user_only?: boolean }): Rung
//               export function userRungAccount(cfg: FleetConfig, account: AccountName): AccountName
//   delta.ts    export function deltaRefusal(delta: CardDelta, cards: PipelineRow[], qa = false): string | null
//   (ladder.test.ts and delta.test.ts pin what these return.)
//
//   Additions to committed types:
//   - config/types.ts  AgentType.local_equivalent?: string | string[]   (G25; tests set the list
//                      form on the loaded config, the schema need not accept it yet)
//   - engine.ts        EngineDeps.onAttemptEnded?: (attempt: number) => void, called with the
//                      attempts row id wherever the engine ends an attempt row, after the
//                      commit (the daemon wires it to PolicyGate.attemptEnded)
//   - engine.ts        verdict event: notes: string | { kind: 'clarification' | 'reqs-change';
//                      text: string }   (G21's `notes.kind`)
//   - engine.ts        CardDelta.added becomes { card: CitationGroup[]; deps?: TaskId[]
//                      /* existing card roots */; after?: number[] /* earlier items of added */ }[]
//                      (4c review: SpawnItem.deps are list indices, so deps on existing cards
//                      are roots). carry_snapshot is the reviser's verdict's, not the delta's.
//
// Pinned here (the plan is silent or loose; the simplest rule that fits it; rulings of the 4d
// test review are marked "ruled"):
// - Attempt rows. The runner writes `attempts` rows (step 2; the harness wraps claim to do it,
//   so drain and step write them too). On every event that ends the claimed task's attempt (a
//   handoff of any outcome, a verdict, a script result, attempt-failed, a worker's escalate,
//   a rung's answer) the engine ends the task's running attempts row: `failed` for an attempt
//   failure, `done` for a `done` handoff, not `running` for the rest; and calls
//   onAttemptEnded(row id) once, after the commit. An outage ends nothing (G29); a question (a
//   park) ends nothing. With no running row the end is a no-op.
// - Failed attempts: `tasks.failed_attempts` is bumped on each failed attempt and always agrees
//   with `attempts.failedCount` (one source of truth, whichever the implementer derives).
// - Attempt failures (`attempt-failed` with any AttemptFailure, and a `handoff gave-up`): with
//   failed_attempts (after the bump) < max_attempts the task goes running → failed → queued in
//   one transaction, keeping the handoff on `tasks.handoff` (attempt-failed's `handoff` as given;
//   a gave-up handoff's summary inside it); at max_attempts it goes running → escalated with
//   trigger { kind: 'attempts', ... }. The next claim after a retry is n+1, replacement false.
// - Direct escalations (no retry, no failed attempt): `handoff blocked` → trigger kind 'blocked';
//   a worker's `escalate` event (fleet_escalate, a reviewer's included: a reviewer is never a
//   rung) → 'fleet_escalate'; rounds exhausted → 'rounds'; attempts exhausted → 'attempts'.
//   Every escalation opens one `escalations` row for the task and enters at fleetd. Ruled:
//   fleetd's rules settle a dep-failed task (G20) whose dep ended cancelled: it is cancelled with
//   it, at the promote() that finds it, with no ladder row (a dep that ended failed is not settled
//   by rule: it escalates at fleetd, DESIGN §4 States); a pipeline left with
//   no open node by that closes cancelled, so its parent's join counts it closed. The other
//   triggers here are not settled by fleetd's rules and climb to the judge rung in the same
//   transaction. Rung nodes: ladder.test.ts.
// - Retry (ruled, the socket's `retry`): a failed, escalated or dep-failed task → queued (a new
//   start); an escalated one's open escalations resolve and their open rung nodes are cancelled
//   (a live one stopped, superseded); at failed_attempts >= max_attempts the task's max_attempts is
//   raised to one past them (the person chose one more attempt; failed_attempts is not reset).
//   Any other state is refused.
// - Outage (G29): running → queued, failed_attempts unchanged, the attempts row left running, so
//   the next claim is the same n with replacement: true and no second row.
// - Send-back (G4, lazy): a judge check's `send-back` names a target in its `send_back` (with one
//   allowed target `target` may be omitted); the check ends done, the target alone is created
//   queued with its dep on the check, and the check's `rounds` counter is bumped. A target the
//   node does not allow (or none, with two allowed) → handle() rejects and nothing changes (the
//   caller turns it into a deny, §4a). The send-back that would take the counter past its limit
//   escalates the check instead (trigger 'rounds'): at a gate to the fable rung (no judge rung),
//   at any other check into the ladder at fleetd (so the judge rung).
// - review ⇄ fix: a review task (a check by an agent type) must hand off `review`; a missing one
//   → handle() rejects. `changes` → fix appended (dep on the review), rounds.review bumped; fix's
//   completion creates review (returns_to); `accept` → the walk (pre-judge).
// - pre-judge (`script:test`): ok → judge-card; not ok → fix appended carrying the report in
//   its `notes`, rounds.review bumped, judge-card not created.
// - Gates: a gate's `accept` calls ports.commitGate(gate row) after the transaction; the walk
//   past the gate happens only when it resolves, with `last_gate_commit` set on the root. A
//   non-gate check's accept makes no commit.
// - A failed async effect (ruled): an escalation at fleetd naming the effect (an escalations row
//   on the task the effect was issued for, its trigger naming the effect: commit / snapshot),
//   carried by an '@escalation' judge rung node; that node's `accept` re-issues the failed effect
//   and the step that waited on it follows when it resolves (the walk past the gate; the retry
//   after the reset). Until then: no walk, last_gate_commit unchanged. handle() resolves.
// - Merge (§4 Merge, G241): `script ok: false` with `reland` → the template's land appended after the merge (land,
//   QA, merge approval, merge); with no land node, script-failed as any red act. Pinned in engine.test.ts "G241".
// - Integrate (§4 Integrate): `script ok: false` with `conflict` → fix carrying the conflict
//   groups in its `notes`; with a `report` and no conflict (a clean merge, red unit tests) → fix
//   carrying the report; either way integrate ends terminal, rounds.review is bumped, and on that
//   path review's accept walks to integrate (no pre-judge, no judge-card). Ruled: a second
//   `changes` from review on that path returns the card to the full walk: fix → review →
//   pre-judge → judge-card (judge-card only once review ⇄ fix converged and pre-judge is green).
// - rollback_to on a verdict: a ref ports.ownsRef accepts → ports.snapshotAndReset(root, ref),
//   and nothing of the retry is ready until it resolves; one it rejects → handle() rejects and
//   nothing changes, with no snapshotAndReset call.
// - Steering (§5 lever 3, G25): decided at each new start, when handle() creates a node
//   instance (the walk or an append) or requeues a task for a retry after a failed attempt (the
//   attempt record carries what it ran on, §3), for a task performed by an agent type whose
//   backend is 'claude' and whose steeringCandidates are non-empty, while steering(pipeline
//   account) is true: one candidate is taken as is, two or more are put to
//   ports.chooseType(candidates, ...) and its answer taken. The task's performer is
//   { kind: 'agent', type: <chosen> } and agent_type the chosen type. With steering false, or
//   no candidates, nothing changes; a running task is not touched. Not pinned: assign()'s first
//   node (assign is synchronous), a queued task created before steering turned on.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  answer, assertAttemptEnded, assertEffectsAfterCommit, assertFailedCountAgrees, attemptStates, cardAt, drain, failFirst, group,
  handoff, hold, instances, latest, nodeNames, one, openNodes, req, row, run, setup, specWithCards, state, step, tick,
  trigger, verdict, type H,
} from './harness-4d.ts';
import { roundsExhaustedRung, steeringCandidates } from '../../src/templates/routing.ts';
import { checkAgents } from '../../src/config/refs.ts';
import type { AgentType, NodeDef, TemplateDef } from '../../src/config/types.ts';
import type { AttemptFailure, TaskId } from '../../src/domain.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';

let h: H;
beforeEach(() => {
  h = setup();
});

const FAILURES: AttemptFailure[] = ['gave-up', 'active-time', 'loop', 'died', 'no_result', 'session_cap', 'harness'];
const failed = (task: TaskId, failure: AttemptFailure): EngineEvent =>
  ({ kind: 'attempt-failed', task, failure, handoff: { summary: `handoff after ${failure}` } });

const changes = { outcome: 'done', review: 'changes' } as const;
const accept = { outcome: 'done', review: 'accept' } as const;

/** linear's first node, claimed and started. */
async function runningA(over = {}): Promise<{ root: TaskId; a: TaskRow }> {
  const root = h.engine.assign(req({ template: 'linear', ...over }));
  const a = one(h.store, root, 'a');
  await run(h, a.id);
  return { root, a: row(h.store, a.id) };
}

// ---------------------------------------------------------------------------------------------

describe('routing.ts pure helpers', () => {
  it('steeringCandidates: none, one local_equivalent, or a list of them (G25)', () => {
    const { local_equivalent: _drop, ...base } = h.cfg.agents.get('fact-gatherer') as AgentType;
    assert.deepEqual(steeringCandidates(base), []);
    assert.deepEqual(steeringCandidates({ ...base, local_equivalent: 'test-writer' }), ['test-writer']);
    assert.deepEqual(steeringCandidates({ ...base, local_equivalent: ['test-writer', 'reviewer'] }), ['test-writer', 'reviewer']);
  });

  it('refs: a list local_equivalent drops only its bad entries (G25)', () => {
    const agents = new Map(h.cfg.agents);
    const fg = agents.get('fact-gatherer') as AgentType & { backend: 'claude' | 'esa' };
    agents.set('fact-gatherer', { ...fg, local_equivalent: ['test-writer', 'nobody', 'reviewer'] });
    const errs: string[] = [];
    checkAgents(agents, h.cfg.esaProfiles, (_f, _k, m) => { errs.push(m); });
    assert.deepEqual(agents.get('fact-gatherer')?.local_equivalent, ['test-writer', 'reviewer']);
    assert.equal(errs.length, 1);
    assert.match(errs[0] as string, /nobody/);
  });

  it('roundsExhaustedRung: a gate escalates to fable, any other check enters at fleetd (§4 Escalation)', () => {
    const sw = h.cfg.templates.get('software-like') as TemplateDef;
    const node = (id: string): NodeDef => sw.nodes.find((n) => n.id === id) as NodeDef;
    assert.equal(roundsExhaustedRung(node('judge-tests')), 'fable');
    assert.equal(roundsExhaustedRung(node('judge-card')), 'fable');
    assert.equal(roundsExhaustedRung(node('review')), 'fleetd');
    assert.equal(roundsExhaustedRung(node('pre-judge')), 'fleetd');
    const spec = h.cfg.templates.get('spec-like') as TemplateDef;
    assert.equal(roundsExhaustedRung(spec.nodes.find((n) => n.id === 'check-cards') as NodeDef), 'fleetd',
      'a judge check without commit is not a gate');
  });
});

describe('produce: outcomes and attempt failures (§4 Escalation "Attempt failures")', () => {
  it('handoff done → the next node; the attempt row ends done, onAttemptEnded after the commit', async () => {
    const { root, a } = await runningA();
    await h.engine.handle(handoff(a.id, 'done'));
    assert.equal(state(h.store, a.id), 'done');
    assert.deepEqual(nodeNames(h.store, root), ['a', 'b']);
    assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'done' }]);
    assertAttemptEnded(h, a.id, 'done');
    assertFailedCountAgrees(h.store, a.id);
  });

  for (const f of FAILURES) {
    it(`attempt-failed ${f}: failed → queued under max_attempts, the handoff kept; at max_attempts escalated (attempts)`, async () => {
      const { root, a } = await runningA();
      assert.equal(a.max_attempts, 2, 'policy.json default');
      await h.engine.handle(failed(a.id, f));

      const t1 = row(h.store, a.id);
      assert.equal(t1.state, 'queued');
      assert.deepEqual(h.store.tasks.events(a.id).map((e) => e.to).slice(-3), ['running', 'failed', 'queued']);
      assert.equal(t1.failed_attempts, 1);
      assertFailedCountAgrees(h.store, a.id);
      assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'failed' }], 'the attempt row is ended, failed');
      assertAttemptEnded(h, a.id, 'failed');
      assert.deepEqual(t1.handoff, { summary: `handoff after ${f}` }, 'the handoff is kept for the retry');
      assert.deepEqual(nodeNames(h.store, root), ['a'], 'no successor, no ladder node');
      assert.deepEqual(h.store.escalations.open(a.id), []);

      assert.deepEqual(await run(h, a.id), { attempt: 2, replacement: false }, 'the retry is attempt n+1');
      await h.engine.handle(failed(a.id, f));

      const t2 = row(h.store, a.id);
      assert.equal(t2.state, 'escalated');
      assert.equal(trigger(t2).kind, 'attempts');
      assert.equal(t2.failed_attempts, 2);
      assertFailedCountAgrees(h.store, a.id);
      assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'failed' }, { n: 2, state: 'failed' }]);
      assertAttemptEnded(h, a.id, 'failed');
      assert.equal(h.ended.length, 2);
      assert.equal(h.store.escalations.open(a.id).length, 1, 'attempts exhausted is a direct escalation');
      assert.ok(!nodeNames(h.store, root).includes('b'));
    });
  }

  it('handoff gave-up is an attempt failure: retried with its handoff', async () => {
    const { a } = await runningA();
    await h.engine.handle(handoff(a.id, 'gave-up', { summary: 'lost the thread in src/a.ts' }));
    const t = row(h.store, a.id);
    assert.equal(t.state, 'queued');
    assert.equal(t.failed_attempts, 1);
    assertFailedCountAgrees(h.store, a.id);
    assert.match(JSON.stringify(t.handoff), /lost the thread in src\/a\.ts/);
    assertAttemptEnded(h, a.id, 'failed');
  });

  it('max_attempts 1 (set on the request) escalates on the first failure', async () => {
    const { a } = await runningA({ max_attempts: 1 });
    await h.engine.handle(failed(a.id, 'died'));
    const t = row(h.store, a.id);
    assert.equal(t.state, 'escalated');
    assert.equal(trigger(t).kind, 'attempts');
    assert.ok(!h.store.tasks.events(a.id).some((e) => e.to === 'queued' && e.from === 'failed'), 'no retry');
  });
});

describe('direct escalations enter the ladder at once, no retry (§4 Escalation)', () => {
  it('handoff blocked: escalated (blocked), no failed attempt, the attempt row ended', async () => {
    const { root, a } = await runningA();
    await h.engine.handle(handoff(a.id, 'blocked', { summary: 'needs a decision on the flag name' }));
    const t = row(h.store, a.id);
    assert.equal(t.state, 'escalated');
    assert.equal(trigger(t).kind, 'blocked');
    assert.equal(t.failed_attempts, 0);
    assertFailedCountAgrees(h.store, a.id);
    assert.ok(!h.store.tasks.events(a.id).some((e) => e.to === 'failed'), 'never failed');
    assertAttemptEnded(h, a.id);
    assert.equal(h.store.escalations.open(a.id).length, 1);
    assert.ok(!nodeNames(h.store, root).includes('b'));
  });

  it('fleet_escalate from a worker: escalated (fleet_escalate)', async () => {
    const { a } = await runningA();
    await h.engine.handle({ kind: 'escalate', task: a.id, reason: 'the card contradicts the fact sheet', citations: [group('why')] });
    const t = row(h.store, a.id);
    assert.equal(t.state, 'escalated');
    assert.equal(trigger(t).kind, 'fleet_escalate');
    assert.equal(t.failed_attempts, 0);
    assertAttemptEnded(h, a.id);
    assert.equal(h.store.escalations.open(a.id).length, 1);
  });

  it('a reviewer\'s fleet_escalate is recorded on the review and enters at fleetd: the judge rung, not the reviewer', async () => {
    const card = await cardAt(h, 'review');
    const r = latest(h.store, card, 'review');
    await h.engine.handle({ kind: 'escalate', task: r.id, reason: 'the card asks for two behaviours', citations: [group('scope')] });
    const t = row(h.store, r.id);
    assert.equal(t.state, 'escalated');
    assert.equal(trigger(t).kind, 'fleet_escalate');
    assertAttemptEnded(h, r.id);
    assert.equal(h.store.escalations.open(r.id)[0]?.rung, 'judge');
    assert.deepEqual(one(h.store, card, '@escalation').performer, { kind: 'judge' });
    assert.equal(instances(h.store, card, 'review').length, 1, 'no further review: a reviewer is never a rung');
    assert.deepEqual(instances(h.store, card, 'fix'), []);
  });
});

describe('dep-failed (G20): fleetd\'s rule cancels the dependent', () => {
  it('/fleet cancel of a pipeline another depends on: the dependent is cancelled with it at the next promote, no ladder', async () => {
    const rootA = h.engine.assign(req({ task: 'implementer', input: 'do x' }));
    const rootB = h.engine.assign(req({ template: 'linear', deps: [rootA] }));
    const b1 = one(h.store, rootB, 'a');
    await h.engine.handle({ kind: 'cancel', task: rootA });
    h.engine.promote();
    assert.equal(state(h.store, b1.id), 'cancelled');
    assert.ok(h.store.tasks.events(b1.id).some((e) => e.to === 'dep-failed'), 'through dep-failed');
    assert.equal(h.store.pipelines.get(rootB)?.state, 'cancelled', 'left with no open node, the pipeline closes cancelled');
    assert.equal(state(h.store, rootB), 'cancelled');
    assert.deepEqual(h.store.escalations.open(), []);
    assert.deepEqual(instances(h.store, rootB, '@escalation'), []);
  });
});

describe('a session that ends while parked (4d review, try 1)', () => {
  it('attempt-failed from needs-input: the question is withdrawn, its rung node cancelled, then the retry', async () => {
    const { root, a } = await runningA();
    await h.engine.handle({ kind: 'question', task: a.id, question: 'which?', citations: [] });
    const [q] = h.store.questions.open(a.id);
    assert.ok(q);
    await h.engine.handle(failed(a.id, 'died'));
    assert.equal(state(h.store, a.id), 'queued');
    assert.equal(h.store.questions.get(q.id)?.state, 'withdrawn');
    assert.equal(state(h.store, one(h.store, root, '@question').id), 'cancelled');
    assertAttemptEnded(h, a.id, 'failed');
    assertFailedCountAgrees(h.store, a.id);
  });

  it('outage from needs-approval: the pending ask is withdrawn, queued with no attempt used', async () => {
    const { a } = await runningA();
    const ask = h.store.asks.create({ task: a.id, tool: 'Bash', input: { command: 'npm publish' }, input_key: 'k',
      scope_key: 'Bash:npm publish', reason: 'grey', routed_to: 'owner' });
    await h.engine.handle({ kind: 'parked', task: a.id, ask });
    assert.equal(state(h.store, a.id), 'needs-approval');
    await h.engine.handle({ kind: 'outage', task: a.id });
    assert.equal(state(h.store, a.id), 'queued');
    assert.equal(h.store.asks.get(ask)?.state, 'withdrawn');
    assert.equal(row(h.store, a.id).failed_attempts, 0);
    assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'running' }]);
    assert.deepEqual(await run(h, a.id), { attempt: 1, replacement: true });
  });
});

describe('outage (G29, §5 Endpoint outage)', () => {
  it('back to queued with no attempt used: same n on the next claim, replacement, no second row', async () => {
    const { a } = await runningA();
    await h.engine.handle(failed(a.id, 'loop'));
    await run(h, a.id);                                        // attempt 2
    const endedBefore = h.ended.length;
    await h.engine.handle({ kind: 'outage', task: a.id });
    const t = row(h.store, a.id);
    assert.equal(t.state, 'queued');
    assert.equal(t.failed_attempts, 1, 'unchanged by the outage');
    assertFailedCountAgrees(h.store, a.id);
    assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'failed' }, { n: 2, state: 'running' }],
      'the attempt is not ended');
    assert.equal(h.ended.length, endedBefore, 'no onAttemptEnded for an outage');
    assert.deepEqual(await run(h, a.id), { attempt: 2, replacement: true });
    assert.equal(h.store.attempts.byTask(a.id).length, 2);
    await h.engine.handle(handoff(a.id, 'done'));
    assert.equal(state(h.store, a.id), 'done');
  });

  it('the requeue names its reason: an endpoint outage by default, the given one otherwise (a bootstrap ask)', async () => {
    const { a } = await runningA();
    const reasons = (): unknown[] => (h.store.db.prepare("SELECT reason FROM task_events WHERE task = ? AND to_state = 'queued' ORDER BY id")
      .all(a.id) as { reason: string }[]).map((r) => r.reason).slice(-1);
    await h.engine.handle({ kind: 'outage', task: a.id });
    assert.deepEqual(reasons(), ['endpoint outage: no attempt used']);
    await run(h, a.id);
    await h.engine.handle({ kind: 'outage', task: a.id, reason: 'waiting for a person to answer bootstrap ask 3 (in the inbox)' });
    assert.deepEqual(reasons(), ['waiting for a person to answer bootstrap ask 3 (in the inbox): no attempt used']);
  });
});

describe('retry (/fleet retry; ruled: a retry at max_attempts allows one more attempt)', () => {
  it('from escalated (blocked): the escalation resolves, its rung node is cancelled, the task queued, max_attempts unchanged', async () => {
    const { root, a } = await runningA();
    await h.engine.handle(handoff(a.id, 'blocked'));
    const [e] = h.store.escalations.open(a.id);
    const j = one(h.store, root, '@escalation');
    await h.engine.handle({ kind: 'retry', task: a.id });
    assert.equal(state(h.store, a.id), 'queued');
    assert.equal(h.store.escalations.get(e?.id ?? -1)?.state, 'resolved');
    assert.equal(state(h.store, j.id), 'cancelled');
    assert.equal(row(h.store, a.id).max_attempts, 2);
    assert.deepEqual(await run(h, a.id), { attempt: 2, replacement: false });
  });

  it('a running rung node is stopped as superseded', async () => {
    const { root, a } = await runningA();
    await h.engine.handle(handoff(a.id, 'blocked'));
    const j = one(h.store, root, '@escalation');
    await run(h, j.id);
    await h.engine.handle({ kind: 'retry', task: a.id });
    assert.equal(state(h.store, j.id), 'cancelled');
    assert.deepEqual(h.ports.stopped(), [{ task: j.id, why: 'superseded' }]);
    assertAttemptEnded(h, j.id, 'cancelled');
  });

  it('from escalated by attempts: max_attempts is raised by one, failed_attempts kept; the next failure escalates again', async () => {
    const { a } = await runningA({ max_attempts: 1 });
    await h.engine.handle(failed(a.id, 'died'));
    assert.equal(trigger(row(h.store, a.id)).kind, 'attempts');
    await h.engine.handle({ kind: 'retry', task: a.id });
    const t = row(h.store, a.id);
    assert.equal(t.state, 'queued');
    assert.equal(t.max_attempts, 2);
    assert.equal(t.failed_attempts, 1);
    assertFailedCountAgrees(h.store, a.id);
    assert.deepEqual(await run(h, a.id), { attempt: 2, replacement: false });
    await h.engine.handle(failed(a.id, 'died'));
    assert.equal(state(h.store, a.id), 'escalated');
    assert.equal(row(h.store, a.id).failed_attempts, 2);
  });

  it('from failed: queued; at max_attempts, max_attempts is raised by one', async () => {
    for (const max of [2, 1]) {
      const { a } = await runningA({ max_attempts: max });
      const live = h.store.attempts.byTask(a.id).find((x) => x.state === 'running');
      assert.ok(live);
      h.store.attempts.end(live.id, { state: 'failed' });
      h.store.tasks.update(a.id, { failed_attempts: 1 });
      h.store.tasks.setState(a.id, 'failed', 'test: a failed attempt left failed');
      await h.engine.handle({ kind: 'retry', task: a.id });
      const t = row(h.store, a.id);
      assert.equal(t.state, 'queued');
      assert.equal(t.max_attempts, Math.max(max, 2), `max_attempts ${max}`);
    }
  });

  it('from dep-failed: queued', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const a = one(h.store, root, 'a');
    h.store.tasks.setState(a.id, 'dep-failed', 'test: stands in for a dep that ended failed');
    await h.engine.handle({ kind: 'retry', task: a.id });
    assert.equal(state(h.store, a.id), 'queued');
  });

  it('a rung node parked on its own question (needs-input) is stopped and cancelled by the retry', async () => {
    const { root, a } = await runningA();
    await h.engine.handle(handoff(a.id, 'blocked'));
    const j = one(h.store, root, '@escalation');
    await run(h, j.id);
    await h.engine.handle({ kind: 'question', task: j.id, question: 'which reading?', citations: [] });
    assert.equal(state(h.store, j.id), 'needs-input');
    await h.engine.handle({ kind: 'retry', task: a.id });
    assert.equal(state(h.store, j.id), 'cancelled');
    assert.ok(h.ports.stopped().some((x) => x.task === j.id && x.why === 'superseded'));
    assertAttemptEnded(h, j.id, 'cancelled');
    assert.deepEqual(h.store.questions.open(), [], 'its question withdrawn with it');
    assert.equal(state(h.store, one(h.store, root, '@question').id), 'cancelled', 'and that question\'s rung node');
  });

  it('a task in any other state is refused and nothing changes', async () => {
    const { a } = await runningA();
    await assert.rejects(h.engine.handle({ kind: 'retry', task: a.id }));
    assert.equal(state(h.store, a.id), 'running');
  });
});

describe('check send-back (lazy, G4; §4 Routing, Cards and the fact sheet)', () => {
  it('judge-tests → facts: one new facts instance, dep on the check, rounds.test counted; then tests, then judge-tests', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    await h.engine.handle(verdict(jt.id, 'send-back', { target: 'facts', notes: 'the fact sheet misses the fixture' }));
    assert.equal(state(h.store, jt.id), 'done');
    assertAttemptEnded(h, jt.id);
    assert.deepEqual(nodeNames(h.store, card), ['facts', 'tests', 'judge-tests', 'facts']);
    const f2 = latest(h.store, card, 'facts');
    assert.equal(f2.state, 'queued');
    assert.deepEqual(h.store.tasks.deps(f2.id), [jt.id]);
    assert.equal(h.store.pipelines.get(card)?.rounds.test, 1);
    h.engine.promote();
    assert.deepEqual(nodeNames(h.store, card), ['facts', 'tests', 'judge-tests', 'facts'], 'nothing else until it completes');

    await step(h, f2.id, { outcome: 'done' });
    assert.deepEqual(nodeNames(h.store, card).slice(-2), ['facts', 'tests']);
    const t2 = latest(h.store, card, 'tests');
    assert.equal(h.engine.inputs(t2.id)['fact-sheet'], f2.id, 'the re-run tests read the new fact sheet');
    await step(h, t2.id, { outcome: 'done' });
    assert.deepEqual(nodeNames(h.store, card).slice(-3), ['facts', 'tests', 'judge-tests']);
  });

  it('judge-tests → tests: tests then judge-tests', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    await h.engine.handle(verdict(jt.id, 'send-back', { target: 'tests' }));
    assert.deepEqual(nodeNames(h.store, card), ['facts', 'tests', 'judge-tests', 'tests']);
    assert.equal(h.store.pipelines.get(card)?.rounds.test, 1);
    await step(h, latest(h.store, card, 'tests').id, { outcome: 'done' });
    assert.deepEqual(nodeNames(h.store, card), ['facts', 'tests', 'judge-tests', 'tests', 'judge-tests']);
  });

  it('a target the template does not allow is refused: the verdict rejects and nothing changes', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    await assert.rejects(h.engine.handle(verdict(jt.id, 'send-back', { target: 'implement' })));
    await assert.rejects(h.engine.handle(verdict(jt.id, 'send-back', {})), 'two targets allowed: one must be named');
    assert.equal(state(h.store, jt.id), 'running');
    assert.equal(h.store.attempts.byTask(jt.id).at(-1)?.state, 'running', 'a refused verdict ends no attempt');
    assert.deepEqual(nodeNames(h.store, card), ['facts', 'tests', 'judge-tests']);
    assert.equal(h.store.pipelines.get(card)?.rounds.test, 0);
  });

  it('the 4th send-back with rounds.test 3 escalates the gate one rung above its judge: to fable', async () => {
    const sb = { decision: 'send-back', target: 'tests' } as const;
    const card = await cardAt(h, 'judge-tests', { 'judge-tests': [sb, sb, sb] });
    assert.equal(h.store.pipelines.get(card)?.round_limits.test, 3);
    assert.equal(h.store.pipelines.get(card)?.rounds.test, 3);
    for (const jt of instances(h.store, card, 'judge-tests').slice(0, 3)) assertAttemptEnded(h, jt.id);
    const jt4 = latest(h.store, card, 'judge-tests');
    const testsBefore = instances(h.store, card, 'tests').length;
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));

    const t = row(h.store, jt4.id);
    assert.equal(t.state, 'escalated');
    assert.equal(trigger(t).kind, 'rounds');
    assertAttemptEnded(h, jt4.id);
    assert.equal(instances(h.store, card, 'tests').length, testsBefore, 'no further tests instance');
    const [esc] = h.store.escalations.open(jt4.id);
    assert.equal(esc?.rung, 'fable');
    const rungs = instances(h.store, card, '@escalation');
    assert.equal(rungs.length, 1);
    assert.deepEqual(rungs[0]?.performer, { kind: 'agent', type: 'fable' }, 'no judge rung for a gate\'s exhausted rounds');
  });

  it('rounds exhausted at review (not a gate) enter the ladder at fleetd, which passes it to the judge', async () => {
    const card = await cardAt(h, 'review', { review: [changes, changes, changes] });
    assert.equal(h.store.pipelines.get(card)?.rounds.review, 3);
    assert.equal(instances(h.store, card, 'fix').length, 3);
    for (const t of [...instances(h.store, card, 'fix'), ...instances(h.store, card, 'review').slice(0, 3)]) assertAttemptEnded(h, t.id);
    const r4 = latest(h.store, card, 'review');
    await h.engine.handle(handoff(r4.id, 'done', { review: 'changes' }));

    const t = row(h.store, r4.id);
    assert.equal(t.state, 'escalated');
    assert.equal(trigger(t).kind, 'rounds');
    assert.equal(instances(h.store, card, 'fix').length, 3, 'no 4th fix');
    assert.equal(h.store.escalations.open(r4.id)[0]?.rung, 'judge');
    assert.deepEqual(one(h.store, card, '@escalation').performer, { kind: 'judge' });
  });
});

describe('a retry of a rounds-exhausted escalation grants one more round (owner, 2026-11-15)', () => {
  const sb = { decision: 'send-back', target: 'tests' } as const;
  const grants = (root: TaskId): unknown => (row(h.store, root).notes as { round_grants?: unknown } | null)?.round_grants;
  const onCard = (card: TaskId) => (t: TaskRow): boolean => t.root === card && t.node !== '@escalation';

  it('test: Fable\'s retry at the exhausted gate lets the next send-back proceed; the next exhaustion escalates again', async () => {
    const card = await cardAt(h, 'judge-tests', { 'judge-tests': [sb, sb, sb] });
    const jt4 = latest(h.store, card, 'judge-tests');
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));
    const fable = one(h.store, card, '@escalation');
    const [esc] = h.store.escalations.open(jt4.id);
    await run(h, fable.id);
    await h.engine.handle(verdict(fable.id, 'accept', { notes: 'one more try' }));
    assert.equal(h.store.pipelines.get(card)?.round_limits.test, 4, 'exactly one more test round');
    assert.deepEqual(grants(card), [{ round: 'test', by: 'fable', escalation: esc!.id }]);
    const tests = instances(h.store, card, 'tests').length;
    await run(h, jt4.id);
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));
    assert.equal(state(h.store, jt4.id), 'done', 'the send-back proceeds as a normal round');
    assert.equal(h.store.pipelines.get(card)?.rounds.test, 4);
    assert.equal(instances(h.store, card, 'tests').length, tests + 1);
    await drain(h, { 'judge-tests': [sb] }, { defaults: true, only: onCard(card) });
    const jt6 = latest(h.store, card, 'judge-tests');
    assert.equal(jt6.state, 'escalated', 'the next exhaustion escalates again');
    assert.deepEqual(trigger(jt6), { kind: 'rounds', round: 'test', limit: 4, node: 'judge-tests' });
  });

  it('review: the judge\'s retry at exhausted review runs a 4th fix; the next exhaustion escalates again', async () => {
    const changes = { outcome: 'done', review: 'changes' } as const;
    const card = await cardAt(h, 'review', { review: [changes, changes, changes] });
    const r4 = latest(h.store, card, 'review');
    await h.engine.handle(handoff(r4.id, 'done', { review: 'changes' }));
    const judge = one(h.store, card, '@escalation');
    await run(h, judge.id);
    await h.engine.handle(verdict(judge.id, 'accept'));
    assert.equal(h.store.pipelines.get(card)?.round_limits.review, 4);
    assert.equal((grants(card) as { round: string; by: string }[]).map((g) => [g.round, g.by]).join(), 'review,judge');
    await run(h, r4.id);
    await h.engine.handle(handoff(r4.id, 'done', { review: 'changes' }));
    assert.equal(instances(h.store, card, 'fix').length, 4, 'a 4th fix');
    await drain(h, { review: [changes] }, { defaults: true, only: onCard(card) });
    const r5 = latest(h.store, card, 'review');
    assert.equal(r5.state, 'escalated');
    assert.equal(trigger(r5).limit, 4);
  });

  it('a person\'s /fleet retry of the exhausted gate grants one round, by their account', async () => {
    const card = await cardAt(h, 'judge-tests', { 'judge-tests': [sb, sb, sb] });
    const jt4 = latest(h.store, card, 'judge-tests');
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));
    const [esc] = h.store.escalations.open(jt4.id);
    const rung = one(h.store, card, '@escalation');
    await h.engine.handle({ kind: 'retry', task: jt4.id, by: 'owner' });
    assert.equal(state(h.store, jt4.id), 'queued');
    assert.equal(state(h.store, rung.id), 'cancelled', 'the open rung is superseded');
    assert.equal(h.store.pipelines.get(card)?.round_limits.test, 4, 'exactly one more test round');
    assert.deepEqual(grants(card), [{ round: 'test', by: 'owner', escalation: esc!.id }]);
    await run(h, jt4.id);
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));
    assert.equal(state(h.store, jt4.id), 'done', 'the send-back proceeds as a normal round');
  });

  it('a rung\'s accept notes ride on the retried task for its next attempt; a person\'s retry clears them', async () => {
    const card = await cardAt(h, 'judge-tests', { 'judge-tests': [sb, sb, sb] });
    const jt4 = latest(h.store, card, 'judge-tests');
    const guidance = () => (row(h.store, jt4.id).notes as { guidance?: unknown } | null)?.guidance;
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));
    const fable = one(h.store, card, '@escalation');
    await run(h, fable.id);
    await h.engine.handle(verdict(fable.id, 'accept', { notes: 'D1 stands; D2 is out of scope' }));
    assert.deepEqual(guidance(), { by: 'fable', notes: 'D1 stands; D2 is out of scope' });
    await run(h, jt4.id);
    await h.engine.handle({ kind: 'escalate', task: jt4.id, reason: 'stuck again', citations: [] });
    assert.equal(state(h.store, jt4.id), 'escalated');
    await h.engine.handle({ kind: 'retry', task: jt4.id, by: 'owner' });
    assert.equal(guidance(), null, 'a person\'s retry carries none of the earlier rung\'s notes');
  });

  it('the person\'s accept at the user rung grants one round, by their account (as /fleet retry\'s)', async () => {
    const card = await cardAt(h, 'judge-tests', { 'judge-tests': [sb, sb, sb] });
    const jt4 = latest(h.store, card, 'judge-tests');
    await h.engine.handle(verdict(jt4.id, 'send-back', { target: 'tests' }));
    const [esc] = h.store.escalations.open(jt4.id);
    const fable = one(h.store, card, '@escalation');
    await run(h, fable.id);
    await h.engine.handle({ kind: 'escalate', task: fable.id, to: 'user', reason: 'needs a person', citations: [] });
    h.engine.promote();
    const user = latest(h.store, card, '@escalation');
    assert.equal(row(h.store, user.id).state, 'needs-approval');
    await answer(h, user.id, { user: 'accept', by: 'owner' });
    assert.deepEqual(grants(card), [{ round: 'test', by: 'owner', escalation: esc!.id }]);
  });
});

describe('review ⇄ fix (§4 Outcomes and gates)', () => {
  it('changes → fix (counts rounds.review); fix → review; while fix runs no pre-judge or judge-card; accept → pre-judge', async () => {
    const card = await cardAt(h, 'review');
    const r1 = latest(h.store, card, 'review');
    await h.engine.handle(handoff(r1.id, 'done', { review: 'changes' }));
    assert.equal(state(h.store, r1.id), 'done');
    assertAttemptEnded(h, r1.id, 'done');
    const fix = one(h.store, card, 'fix');
    assert.deepEqual(h.store.tasks.deps(fix.id), [r1.id]);
    assert.equal(h.store.pipelines.get(card)?.rounds.review, 1);

    await step(h, fix.id, { hold: true });
    assert.equal(state(h.store, fix.id), 'running');
    assert.deepEqual(instances(h.store, card, 'pre-judge'), []);
    assert.deepEqual(instances(h.store, card, 'judge-card'), []);
    await h.engine.handle(handoff(fix.id, 'done'));
    assertAttemptEnded(h, fix.id, 'done');
    const r2 = latest(h.store, card, 'review');
    assert.notEqual(r2.id, r1.id);
    assert.deepEqual(h.store.tasks.deps(r2.id), [fix.id], 'returns_to review');

    await step(h, r2.id, accept);
    assert.equal(one(h.store, card, 'pre-judge').state, 'queued');
    assert.equal(h.store.pipelines.get(card)?.rounds.review, 1, 'an accept counts no round');
  });

  it('a review task\'s handoff without `review` is refused (§10 "required from a review task")', async () => {
    const card = await cardAt(h, 'review');
    const r1 = latest(h.store, card, 'review');
    await assert.rejects(h.engine.handle(handoff(r1.id, 'done')));
    assert.equal(state(h.store, r1.id), 'running');
    assert.equal(h.store.attempts.byTask(r1.id).at(-1)?.state, 'running');
    assert.deepEqual(instances(h.store, card, 'fix'), []);
    assert.deepEqual(instances(h.store, card, 'pre-judge'), []);
  });
});

describe('pre-judge (§4 Outcomes "A red pre-judge run never reaches the judge")', () => {
  it('red → fix carrying the report, a review round counted, never judge-card; green after → judge-card', async () => {
    const card = await cardAt(h, 'pre-judge');
    const pj = latest(h.store, card, 'pre-judge');
    await h.engine.handle({ kind: 'script', task: pj.id, ok: false, report: 'RED: 2 failing in test/a.test.ts' });
    assert.equal(state(h.store, pj.id), 'done');
    assertAttemptEnded(h, pj.id);
    const fix = one(h.store, card, 'fix');
    assert.deepEqual(h.store.tasks.deps(fix.id), [pj.id]);
    assert.match(JSON.stringify(fix.notes), /RED: 2 failing in test\/a\.test\.ts/);
    assert.equal(h.store.pipelines.get(card)?.rounds.review, 1);
    assert.deepEqual(instances(h.store, card, 'judge-card'), []);

    await drain(h, { fix: [{ outcome: 'done' }], review: [accept], 'pre-judge': [{ ok: true }], 'judge-card': [{ hold: true }] },
      { only: (t) => t.root === card });
    const pj2 = latest(h.store, card, 'pre-judge');
    assert.notEqual(pj2.id, pj.id);
    const jc = one(h.store, card, 'judge-card');
    assert.deepEqual(h.store.tasks.deps(jc.id), [pj2.id], 'judge-card only after a green run');
  });
});

describe('gates (§4 Commits, Outcomes and gates)', () => {
  it('judge-tests accept: commitGate before implement exists; last_gate_commit stored on the root', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    const release = hold(h, 'commitGate');
    const done = h.engine.handle(verdict(jt.id, 'accept'));
    await tick();
    assert.equal(state(h.store, jt.id), 'done');
    assert.deepEqual(h.ports.of('commitGate').map((c) => (c.args[0] as TaskRow).id), [jt.id]);
    assert.deepEqual(instances(h.store, card, 'implement'), [], 'the walk waits for the commit');
    assert.equal(h.store.pipelines.get(card)?.last_gate_commit, null);
    release();
    await done;
    assert.equal(h.store.pipelines.get(card)?.last_gate_commit, `gate-1-${jt.id}`);
    const impl = one(h.store, card, 'implement');
    assert.deepEqual(h.store.tasks.deps(impl.id), [jt.id]);
    assertAttemptEnded(h, jt.id, 'done');
    assertEffectsAfterCommit(h.ports);
  });

  it('judge-card accept commits too, then integrate', async () => {
    const card = await cardAt(h, 'judge-card');
    const jc = latest(h.store, card, 'judge-card');
    const before = h.ports.of('commitGate').length;
    await h.engine.handle(verdict(jc.id, 'accept'));
    assert.deepEqual(h.ports.of('commitGate').slice(before).map((c) => (c.args[0] as TaskRow).id), [jc.id]);
    assert.match(String(h.store.pipelines.get(card)?.last_gate_commit), new RegExp(`-${jc.id}$`));
    assert.equal(one(h.store, card, 'integrate').state, 'queued');
  });

  it('a non-gate check\'s accept makes no commit (check-cards, review)', async () => {
    await specWithCards(h, ['card-1']);
    assert.deepEqual(h.ports.of('commitGate'), []);
    await cardAt(h, 'pre-judge');                        // walks review with accept on the way
    assert.deepEqual(h.ports.of('commitGate').map((c) => (c.args[0] as TaskRow).node), ['judge-tests'],
      'only the gate committed');
  });

  it('judge-card send-back → fix, counted under rounds.review, restarting review ⇄ fix', async () => {
    const card = await cardAt(h, 'judge-card');
    const jc = latest(h.store, card, 'judge-card');
    await h.engine.handle(verdict(jc.id, 'send-back', { target: 'fix', notes: 'scope creep in src/b.ts' }));
    assert.deepEqual(h.ports.of('commitGate').filter((c) => (c.args[0] as TaskRow).id === jc.id), [], 'no commit on a send-back');
    assertAttemptEnded(h, jc.id);
    const fix = one(h.store, card, 'fix');
    assert.deepEqual(h.store.tasks.deps(fix.id), [jc.id]);
    assert.equal(h.store.pipelines.get(card)?.rounds.review, 1);
    await drain(h, { fix: [{ outcome: 'done' }], review: [accept], 'pre-judge': [{ ok: true }], 'judge-card': [{ hold: true }] },
      { only: (t) => t.root === card });
    assert.deepEqual(nodeNames(h.store, card).slice(-5), ['judge-card', 'fix', 'review', 'pre-judge', 'judge-card']);
  });
});

describe('a failed async effect (ruled: an @escalation node whose accept re-issues it)', () => {
  /** The pipeline's open escalations rows. */
  const rowsOf = (root: TaskId) => h.store.escalations.open().filter((e) => h.store.tasks.get(e.task)?.root === root);

  it('commitGate fails: no walk, no last gate; the judge rung\'s accept re-issues the commit, then the walk follows', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    failFirst(h, 'commitGate');
    await h.engine.handle(verdict(jt.id, 'accept'));
    assert.deepEqual(instances(h.store, card, 'implement'), []);
    assert.equal(h.store.pipelines.get(card)?.last_gate_commit, null);
    assert.equal(h.store.pipelines.get(card)?.state, 'open');
    const [e] = rowsOf(card);
    assert.ok(e, 'an open escalation');
    assert.equal(e.task, jt.id, 'on the task the effect was issued for');
    assert.match(JSON.stringify(e.trigger), /commit/);
    assert.equal(e.rung, 'judge');
    const esc = one(h.store, card, '@escalation');
    assert.deepEqual(esc.performer, { kind: 'judge' });
    assert.ok(openNodes(h.store, card).some((t) => t.id === esc.id), 'the pipeline is not left with no open task');

    await run(h, esc.id);
    await h.engine.handle(verdict(esc.id, 'accept', { notes: 'the lock was stale; commit again' }));
    assert.deepEqual(h.ports.of('commitGate').map((c) => (c.args[0] as TaskRow).id), [jt.id, jt.id], 're-issued for the gate');
    assert.match(String(h.store.pipelines.get(card)?.last_gate_commit), new RegExp(`-${jt.id}$`));
    const impl = one(h.store, card, 'implement');
    assert.equal(impl.state, 'queued', 'the walk past the gate follows the commit');
    assert.deepEqual(rowsOf(card), []);
  });

  it('snapshotAndReset fails: no retry; the judge rung\'s accept re-issues the reset, then the retry follows', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    h.ports.own(card, 'refs/fleet/x/1/1');
    failFirst(h, 'snapshotAndReset');
    await h.engine.handle(verdict(jt.id, 'send-back', { target: 'tests', rollback_to: 'refs/fleet/x/1/1' }));
    assert.equal(instances(h.store, card, 'tests').length, 1, 'no retry before the reset');
    const [e] = rowsOf(card);
    assert.ok(e);
    assert.match(JSON.stringify(e.trigger), /snapshot|reset/i);
    const esc = one(h.store, card, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(verdict(esc.id, 'accept'));
    assert.deepEqual(h.ports.of('snapshotAndReset').map((c) => c.args), [[card, 'refs/fleet/x/1/1'], [card, 'refs/fleet/x/1/1']]);
    assert.equal(instances(h.store, card, 'tests').length, 2, 'the retry follows the reset');
    h.engine.promote();
    assert.equal(latest(h.store, card, 'tests').state, 'ready');
    assert.deepEqual(rowsOf(card), []);
  });
});

describe('integrate (§4 Integrate)', () => {
  const conflict = { groups: [group('both cards edit parseArgs', 'src/args.ts')] };

  it('conflict → fix carrying the conflict groups, then review, then integrate: no pre-judge, no judge-card; the fix counts a round', async () => {
    const card = await cardAt(h, 'integrate');
    const in1 = latest(h.store, card, 'integrate');
    const pjBefore = instances(h.store, card, 'pre-judge').length;
    const jcBefore = instances(h.store, card, 'judge-card').length;
    const roundsBefore = h.store.pipelines.get(card)?.rounds.review ?? -1;
    await h.engine.handle({ kind: 'script', task: in1.id, ok: false, conflict });
    assert.ok(['done', 'failed', 'cancelled'].includes(state(h.store, in1.id) ?? ''), 'integrate ends');
    assertAttemptEnded(h, in1.id);
    assert.equal(h.store.pipelines.get(card)?.state, 'open', 'a conflict does not close the card');
    const fix = latest(h.store, card, 'fix');
    assert.deepEqual(h.store.tasks.deps(fix.id), [in1.id]);
    assert.match(JSON.stringify(fix.notes), /both cards edit parseArgs/);
    assert.equal(h.store.pipelines.get(card)?.rounds.review, roundsBefore + 1);

    await drain(h, { fix: [{ outcome: 'done' }], review: [accept], integrate: [{ hold: true }] }, { only: (t) => t.root === card });
    assert.deepEqual(nodeNames(h.store, card).slice(-3), ['fix', 'review', 'integrate']);
    assert.equal(instances(h.store, card, 'pre-judge').length, pjBefore);
    assert.equal(instances(h.store, card, 'judge-card').length, jcBefore);
    await h.engine.handle({ kind: 'script', task: latest(h.store, card, 'integrate').id, ok: true });
    assert.equal(h.store.pipelines.get(card)?.state, 'closed');
  });

  it('a clean merge with red unit tests → fix carrying the report, a round counted, then review and integrate', async () => {
    const card = await cardAt(h, 'integrate');
    const in1 = latest(h.store, card, 'integrate');
    const roundsBefore = h.store.pipelines.get(card)?.rounds.review ?? -1;
    const pjBefore = instances(h.store, card, 'pre-judge').length;
    await h.engine.handle({ kind: 'script', task: in1.id, ok: false, report: 'unit tests RED after merge: test/args.test.ts' });
    const fix = latest(h.store, card, 'fix');
    assert.deepEqual(h.store.tasks.deps(fix.id), [in1.id]);
    assert.match(JSON.stringify(fix.notes), /unit tests RED after merge/);
    assert.equal(h.store.pipelines.get(card)?.rounds.review, roundsBefore + 1);
    await drain(h, { fix: [{ outcome: 'done' }], review: [accept], integrate: [{ hold: true }] }, { only: (t) => t.root === card });
    assert.deepEqual(nodeNames(h.store, card).slice(-4), ['integrate', 'fix', 'review', 'integrate']);
    assert.equal(instances(h.store, card, 'pre-judge').length, pjBefore);
  });

  it('one `changes` on that path keeps it: fix → review → integrate', async () => {
    const card = await cardAt(h, 'integrate');
    await h.engine.handle({ kind: 'script', task: latest(h.store, card, 'integrate').id, ok: false, conflict });
    await drain(h, { fix: [{ outcome: 'done' }, { outcome: 'done' }], review: [changes, accept], integrate: [{ hold: true }] },
      { only: (t) => t.root === card });
    assert.deepEqual(nodeNames(h.store, card).slice(-6), ['integrate', 'fix', 'review', 'fix', 'review', 'integrate']);
  });

  it('ruled: a second `changes` on that path returns the card to the full walk, fix → review → pre-judge → judge-card', async () => {
    const card = await cardAt(h, 'integrate');
    await h.engine.handle({ kind: 'script', task: latest(h.store, card, 'integrate').id, ok: false, conflict });
    await drain(h, {
      fix: [{ outcome: 'done' }, { outcome: 'done' }, { outcome: 'done' }], review: [changes, changes, accept],
      'pre-judge': [{ ok: true }], 'judge-card': [{ hold: true }],
    }, { only: (t) => t.root === card });
    assert.deepEqual(nodeNames(h.store, card).slice(-9),
      ['integrate', 'fix', 'review', 'fix', 'review', 'fix', 'review', 'pre-judge', 'judge-card']);
    const jc = latest(h.store, card, 'judge-card');
    assert.deepEqual(h.store.tasks.deps(jc.id), [latest(h.store, card, 'pre-judge').id], 'judge-card only on green');
    await h.engine.handle(verdict(jc.id, 'accept'));
    assert.equal(latest(h.store, card, 'integrate').state, 'queued', 'judge-card accept walks to integrate');
  });
});

describe('rollback_to (§4 Commits and snapshots)', () => {
  it('an owned ref: snapshotAndReset(root, ref) before the retry is ready', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    h.ports.own(card, 'refs/fleet/x/1/1');
    const release = hold(h, 'snapshotAndReset');
    const done = h.engine.handle(verdict(jt.id, 'send-back', { target: 'tests', rollback_to: 'refs/fleet/x/1/1' }));
    await tick();
    assert.deepEqual(h.ports.of('snapshotAndReset').map((c) => c.args), [[card, 'refs/fleet/x/1/1']]);
    const ready = h.engine.promote().filter((id) => h.store.tasks.get(id)?.root === card);
    assert.deepEqual(ready, [], 'nothing of the retry is ready before the reset');
    release();
    await done;
    h.engine.promote();
    assert.equal(latest(h.store, card, 'tests').state, 'ready');
    assert.equal(instances(h.store, card, 'tests').length, 2);
    assertEffectsAfterCommit(h.ports);
  });

  it('a ref the pipeline does not own: the verdict is refused, nothing changes', async () => {
    const card = await cardAt(h, 'judge-tests');
    const jt = latest(h.store, card, 'judge-tests');
    await assert.rejects(h.engine.handle(verdict(jt.id, 'send-back', { target: 'tests', rollback_to: 'refs/fleet/other/9/9/1' })));
    assert.equal(state(h.store, jt.id), 'running');
    assert.deepEqual(nodeNames(h.store, card), ['facts', 'tests', 'judge-tests']);
    assert.deepEqual(h.ports.of('snapshotAndReset'), []);
    assert.equal(h.store.pipelines.get(card)?.rounds.test, 0);
  });
});

describe('steering (§5 lever 3, §4 Routing, G25)', () => {
  /** steer-t: a (local) done, so b (fact-gatherer) is created by handle(). */
  async function toB(): Promise<{ root: TaskId; b: TaskRow }> {
    const root = h.engine.assign(req({ template: 'steer-t' }));
    await step(h, one(h.store, root, 'a').id, { outcome: 'done' });
    return { root, b: one(h.store, root, 'b') };
  }
  const fg = (): AgentType => h.cfg.agents.get('fact-gatherer') as AgentType;

  it('steering on: a new start of an Anthropic type runs as its local_equivalent, recorded on the task', async () => {
    fg().local_equivalent = 'test-writer';
    h.steer.owner = true;
    const { b } = await toB();
    assert.deepEqual(b.performer, { kind: 'agent', type: 'test-writer' });
    assert.equal(b.agent_type, 'test-writer');
    assert.deepEqual(h.ports.of('chooseType'), [], 'one candidate: no Haiku call');
  });

  it('steering off, or a type with no local_equivalent: nothing changes', async () => {
    fg().local_equivalent = 'test-writer';
    const off = await toB();
    assert.equal(off.b.agent_type, 'fact-gatherer');
    h.steer.owner = true;
    delete fg().local_equivalent;
    const none = await toB();
    assert.equal(none.b.agent_type, 'fact-gatherer');
    assert.deepEqual(none.b.performer, { kind: 'agent', type: 'fact-gatherer' });
  });

  it('steering is per account: the second person\'s steering does not steer the owner\'s pipeline', async () => {
    fg().local_equivalent = 'test-writer';
    h.steer.second = true;
    const { b } = await toB();
    assert.equal(b.agent_type, 'fact-gatherer');
  });

  it('two or more candidates are put to chooseType, and its answer is taken', async () => {
    fg().local_equivalent = ['test-writer', 'reviewer'];
    h.steer.owner = true;
    h.ports.chooseType = async (c: string[], t: TaskRow): Promise<string> => {
      h.ports.calls.push({ method: 'chooseType', args: [structuredClone(c), structuredClone(t)], inTx: h.store.db.isTransaction });
      return c[1] as string;
    };
    const { b } = await toB();
    const calls = h.ports.of('chooseType');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args[0], ['test-writer', 'reviewer']);
    assert.equal(calls[0]?.inTx, false, 'awaited outside the transaction');
    assert.equal(b.agent_type, 'reviewer');
    assert.deepEqual(b.performer, { kind: 'agent', type: 'reviewer' });
  });

  it('with the fake\'s default answer the first candidate is taken', async () => {
    fg().local_equivalent = ['test-writer', 'reviewer'];
    h.steer.owner = true;
    const { b } = await toB();
    assert.equal(h.ports.of('chooseType').length, 1);
    assert.equal(b.agent_type, 'test-writer');
  });

  it('a task already running is not touched; the next new start is steered', async () => {
    fg().local_equivalent = 'test-writer';
    const { root, b } = await toB();
    await step(h, b.id, { hold: true });
    h.steer.owner = true;
    h.engine.promote();
    assert.equal(row(h.store, b.id).agent_type, 'fact-gatherer');
    await h.engine.handle(handoff(b.id, 'done'));
    assert.equal(row(h.store, b.id).agent_type, 'fact-gatherer', 'still the type it ran as');
    assert.equal(one(h.store, root, 'c').agent_type, 'test-writer');
  });

  it('single candidate: a spawned card\'s first node is steered too (created in promote)', async () => {
    fg().local_equivalent = 'test-writer';
    h.steer.owner = true;
    const { cards: [c1] } = await specWithCards(h, ['card-1']);
    assert.ok(c1 !== undefined);
    assert.equal(one(h.store, c1, 'facts').agent_type, 'test-writer');
  });

  it('several candidates where nothing can await (assign, promote): claim waits for prepareClaim, which asks chooseType', async () => {
    fg().local_equivalent = ['test-writer', 'reviewer'];
    h.steer.owner = true;
    const card = h.engine.assign(req({ template: 'software-like', input: [group('the card')] }));
    const f = one(h.store, card, 'facts');
    assert.equal(f.agent_type, 'fact-gatherer', 'not chosen yet');
    h.engine.promote();
    assert.throws(() => h.engine.claim(f.id), /prepareClaim/);
    await h.engine.prepareClaim(f.id);
    const calls = h.ports.of('chooseType');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args[0], ['test-writer', 'reviewer']);
    assert.equal(calls[0]?.inTx, false);
    assert.equal(row(h.store, f.id).agent_type, 'test-writer');
    assert.deepEqual(await run(h, f.id), { attempt: 1, replacement: false });
  });

  it('a retry after a failed attempt is a new start: it is steered', async () => {
    fg().local_equivalent = 'test-writer';
    const { b } = await toB();
    await run(h, b.id);
    assert.equal(row(h.store, b.id).agent_type, 'fact-gatherer');
    h.steer.owner = true;
    await h.engine.handle({ kind: 'attempt-failed', task: b.id, failure: 'died' });
    const t = row(h.store, b.id);
    assert.equal(t.state, 'queued');
    assert.equal(t.agent_type, 'test-writer');
    assert.deepEqual(t.performer, { kind: 'agent', type: 'test-writer' });
  });
});
