// Sub-item 4d, part 2: the escalation ladder for escalations and questions (STEP-1-PLAN.md §3
// Item 4 "4d" and its review notes, §7 G19, G29; DESIGN.md §3 Accounts, §4 Escalation, States,
// Routing, Commits and snapshots, §10 fleet_verdict, fleet_escalate, fleet_ask). The seam and
// the shared pins are in the header of test/templates/routing.test.ts.
//
// Pinned here:
// - ladder.ts: entryRung('escalation') = 'fleetd', entryRung('question') = 'judge' (a question
//   skips fleetd, §4 Routing); nextRung: fleetd → judge → fable → user, judge with user_only →
//   user, and nextRung('user') throws (the top). userRungAccount(cfg, account): the engineer
//   account (`engineer: true`) when the pipeline's account is not it, else the account itself;
//   with no engineer configured, the account itself (§3 Accounts).
// - Rung nodes (G19): each model or user rung is a node of the escalated (or asking) task's own
//   pipeline: node '@escalation' (or '@question'), fn 'check', no template node, no deps (a dep
//   on the escalated task, which is not terminal, would never let it run), created queued and
//   performed by { kind: 'judge' } at the judge rung, { kind: 'agent', type: 'fable' } with
//   agent_type 'fable' at the fable rung, { kind: 'user' } at the user rung. A user rung node is
//   entered by promote() like a user check: needs-approval, and one ports.raiseIssue({ account:
//   userRungAccount(cfg, pipeline account), root: the pipeline root, ... }) at entry. That
//   routing applies to escalations and questions alike (a reading of §4 Escalation: what the
//   ladder carries to the user is engineering judgement); user checks of a template (spec
//   approval, re-approval, merge approval) stay on the pipeline's account (4c, delta.test.ts).
//   Climbing ends the current rung node (terminal, its attempt row ended as any worker's) and
//   creates the next; the escalations or questions row's `rung` follows. A rung node's
//   completion never walks the template.
// - Resolving an escalation (on the '@escalation' node): verdict `accept` → retry: the escalated
//   task escalated → queued, its next claim n+1 with replacement false (the attempt row was
//   ended when it escalated), with rollback_to checked and applied as on any verdict;
//   verdict `send-back` with a target that is a node of the escalated task's template → that node
//   appended (dep on the rung node), the escalated task cancelled (superseded, §4 States), and the
//   walk resumes after the target as for any send-back; verdict `escalate` → the next rung
//   (user_only skips fable); Fable's `escalate` event (to 'user', or no `to`) → the user rung; a
//   user-check `accept` on the user rung node → retry. Each resolution resolves the escalations
//   row. Not pinned: Fable's verdicts beyond `accept` (they route as the judge's), a user
//   send-back on a rung node.
// - Questions: a `question` event on a running worker task → needs-input, a questions row (rung
//   'judge', the question text), a judge '@question' node, no escalations row; the attempt row
//   stays running (a park is not an attempt end). An `answer` event naming the question (by the
//   rung that answered) → questions.answer (answered_by = that rung), ports.deliverAnswer(asking
//   task row, answer) after the commit, the asking task → running, the rung node ends done. An
//   `escalate` event on the '@question' node → the next rung, as for escalations.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  SAM_PROJECT, answer, assertAttemptEnded, assertEffectsAfterCommit, attemptStates, handoff, hold, instances, latest, nodeNames, one, req,
  row, run, setup, step, tick, verdict, type H,
} from './harness-4d.ts';
import { MAX_ESCALATIONS_PER_NODE, entryRung, nextRung, userRungAccount } from '../../src/templates/ladder.ts';
import type { AccountName, TaskId } from '../../src/domain.ts';
import type { TaskRow } from '../../src/store/tasks.ts';

let h: H;
beforeEach(() => {
  h = setup();
});

const TERMINAL = ['done', 'failed', 'cancelled'];

/** linear's `a`, run through the runner stand-in and escalated by a blocked handoff. */
async function escalatedA(over: { account?: AccountName; project?: string } = {}): Promise<{ root: TaskId; a: TaskRow }> {
  const root = h.engine.assign(req({ template: 'linear', ...over }));
  const a = one(h.store, root, 'a');
  await run(h, a.id);
  await h.engine.handle(handoff(a.id, 'blocked', { summary: 'two readings of the card' }));
  assert.equal(row(h.store, a.id).state, 'escalated');
  assertAttemptEnded(h, a.id);
  return { root, a: row(h.store, a.id) };
}

/** The latest rung node of a pipeline. */
const rung = (root: TaskId, kind: '@escalation' | '@question' = '@escalation'): TaskRow => latest(h.store, root, kind);

/** Climb an escalated `a` to the user rung (judge with user_only). */
async function toUserRung(root: TaskId): Promise<TaskRow> {
  const j = rung(root);
  await run(h, j.id);
  await h.engine.handle(verdict(j.id, 'escalate', { user_only: true, notes: 'a product call' }));
  const u = rung(root);
  assert.deepEqual(u.performer, { kind: 'user' });
  h.engine.promote();
  return row(h.store, u.id);
}

// ---------------------------------------------------------------------------------------------

describe('ladder.ts pure helpers', () => {
  it('entryRung: escalations enter at fleetd, questions at the judge', () => {
    assert.equal(entryRung('escalation'), 'fleetd');
    assert.equal(entryRung('question'), 'judge');
  });

  it('nextRung: fleetd → judge → fable → user; user_only skips fable; user is the top', () => {
    assert.equal(nextRung('fleetd'), 'judge');
    assert.equal(nextRung('judge'), 'fable');
    assert.equal(nextRung('judge', { user_only: true }), 'user');
    assert.equal(nextRung('fable'), 'user');
    assert.throws(() => nextRung('user'));
  });

  it('userRungAccount: the second person\'s ladder reaches the engineer; the owner\'s stays with the owner', () => {
    assert.equal(userRungAccount(h.cfg, 'second'), 'owner');
    assert.equal(userRungAccount(h.cfg, 'owner'), 'owner');
    const owner = h.cfg.accounts.get('owner');
    assert.ok(owner);
    const { engineer: _drop, ...plain } = owner;
    h.cfg.accounts.set('owner', plain);
    assert.equal(userRungAccount(h.cfg, 'second'), 'second', 'no engineer configured: the account itself');
  });
});

describe('ladder for escalations (§4 Escalation, G19)', () => {
  it('fleetd passes what its rules cannot settle to a judge rung node: no deps, no template node, ready on promote', async () => {
    const { root, a } = await escalatedA();
    const [e] = h.store.escalations.open(a.id);
    assert.ok(e);
    assert.equal(e.rung, 'judge');
    assert.match(JSON.stringify(e.trigger), /blocked/);
    const j = one(h.store, root, '@escalation');
    assert.equal(j.fn, 'check');
    assert.deepEqual(j.performer, { kind: 'judge' });
    assert.equal(j.root, root, 'a node of the escalated task\'s own pipeline');
    assert.deepEqual(h.store.tasks.deps(j.id), []);
    assert.equal(j.state, 'queued');
    assert.ok(h.engine.promote().includes(j.id));
    assert.ok(!nodeNames(h.store, root).includes('b'));
  });

  it('judge accept → retry: escalated → queued, resolved; the next claim is n+1, not a replacement (4b note)', async () => {
    const { root, a } = await escalatedA();
    const [e] = h.store.escalations.open(a.id);
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle(verdict(j.id, 'accept', { notes: 'take the stricter reading' }));
    assert.equal(row(h.store, a.id).state, 'queued');
    assert.ok(TERMINAL.includes(row(h.store, j.id).state));
    assert.equal(h.store.escalations.get(e?.id ?? -1)?.state, 'resolved');
    assert.deepEqual(h.store.escalations.open(a.id), []);
    assert.deepEqual(await run(h, a.id), { attempt: 2, replacement: false });
    assert.deepEqual(attemptStates(h.store, a.id).map((x) => x.n), [1, 2]);
    await h.engine.handle(handoff(a.id, 'done'));
    assert.deepEqual(nodeNames(h.store, root), ['a', '@escalation', 'b'], 'the rung node never walks; a does');
  });

  it('a node that escalated MAX_ESCALATIONS_PER_NODE times lands its next escalation on the user (owner, 2026-11-10)', async () => {
    const { root, a } = await escalatedA();
    for (let i = 1; i < MAX_ESCALATIONS_PER_NODE; i++) {   // each judge accept retries a, which blocks again
      const j = rung(root);
      assert.deepEqual(j.performer, { kind: 'judge' }, `escalation ${i} is still a judge's`);
      await run(h, j.id);
      await h.engine.handle(verdict(j.id, 'accept'));
      await run(h, a.id);
      await h.engine.handle(handoff(a.id, 'blocked', { summary: 'the same wall' }));
    }
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle(verdict(j.id, 'accept'));
    await run(h, a.id);
    await h.engine.handle(handoff(a.id, 'blocked', { summary: 'the same wall' }));
    const [e] = h.store.escalations.open(a.id);
    assert.equal(e?.rung, 'user');
    assert.deepEqual(rung(root).performer, { kind: 'user' });
  });

  it('judge send-back to a template node: the new node supersedes the escalated task (cancelled)', async () => {
    const { root, a } = await escalatedA();
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle(verdict(j.id, 'send-back', { target: 'a', notes: 'start over from the brief' }));
    assert.equal(row(h.store, a.id).state, 'cancelled');
    const a2 = latest(h.store, root, 'a');
    assert.notEqual(a2.id, a.id);
    assert.equal(a2.state, 'queued');
    assert.deepEqual(h.store.tasks.deps(a2.id), [j.id]);
    assert.deepEqual(h.store.escalations.open(a.id), []);
    await step(h, a2.id, { outcome: 'done' });
    assert.equal(latest(h.store, root, 'b').state, 'queued', 'the walk resumes after the target');
  });

  it('judge send-back to a node the template does not have is refused', async () => {
    const { root, a } = await escalatedA();
    const j = rung(root);
    await run(h, j.id);
    await assert.rejects(h.engine.handle(verdict(j.id, 'send-back', { target: 'no-such-node' })));
    assert.equal(row(h.store, j.id).state, 'running');
    assert.equal(row(h.store, a.id).state, 'escalated');
  });

  it('judge escalate → Fable rung; Fable escalate → user rung, which raises an issue; the user\'s accept retries', async () => {
    const { root, a } = await escalatedA();
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle(verdict(j.id, 'escalate', { notes: 'architecture call' }));
    assert.ok(TERMINAL.includes(row(h.store, j.id).state));
    const f = rung(root);
    assert.notEqual(f.id, j.id);
    assert.deepEqual(f.performer, { kind: 'agent', type: 'fable' });
    assert.equal(f.agent_type, 'fable');
    assert.deepEqual(h.store.tasks.deps(f.id), []);
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'fable');
    assert.deepEqual(h.ports.issues(), []);

    await run(h, f.id);
    await h.engine.handle({ kind: 'escalate', task: f.id, to: 'user', reason: 'needs the owner', citations: [] });
    assert.ok(TERMINAL.includes(row(h.store, f.id).state));
    const u = rung(root);
    assert.deepEqual(u.performer, { kind: 'user' });
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'user');
    const ready = h.engine.promote();
    assert.ok(!ready.includes(u.id), 'a user rung is never handed to the scheduler');
    assert.equal(row(h.store, u.id).state, 'needs-approval');
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', root]]);
    assertEffectsAfterCommit(h.ports);

    await answer(h, u.id, { user: 'accept' });
    assert.equal(row(h.store, a.id).state, 'queued');
    assert.deepEqual(h.store.escalations.open(a.id), []);
  });

  it('judge with user_only skips Fable straight to the user', async () => {
    const { root, a } = await escalatedA();
    const u = await toUserRung(root);
    assert.equal(u.state, 'needs-approval');
    assert.equal(instances(h.store, root, '@escalation').filter((t) => t.agent_type === 'fable').length, 0);
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'user');
    assert.equal(h.ports.issues().length, 1);
  });

  it('on the second person\'s pipeline the user rung goes to the engineer account (§3 Accounts)', async () => {
    const { root } = await escalatedA({ account: 'second', project: SAM_PROJECT });
    await toUserRung(root);
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', root]]);
  });

  it('attempts exhausted reaches the judge rung like any escalation', async () => {
    const root = h.engine.assign(req({ template: 'linear', max_attempts: 1 }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'attempt-failed', task: a.id, failure: 'died' });
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'judge');
    assert.deepEqual(one(h.store, root, '@escalation').performer, { kind: 'judge' });
  });

  it('a rung node out of attempts climbs (judge → Fable → user) and never escalates itself (2026-11-06: 19k tasks)', async () => {
    const root = h.engine.assign(req({ template: 'linear', max_attempts: 1 }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'attempt-failed', task: a.id, failure: 'died' });
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle({ kind: 'attempt-failed', task: j.id, failure: 'died' });
    assert.equal(row(h.store, j.id).state, 'failed');
    assert.deepEqual(h.store.escalations.open(j.id), [], 'the rung node is not escalated itself');
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'fable');
    const f = rung(root);
    assert.equal(f.agent_type, 'fable');
    await run(h, f.id);
    await h.engine.handle({ kind: 'attempt-failed', task: f.id, failure: 'died' });
    assert.equal(row(h.store, f.id).state, 'failed');
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'user');
    const u = rung(root);
    assert.deepEqual(u.performer, { kind: 'user' });
    assert.ok(!h.engine.promote().includes(u.id), 'the user rung is never launched');
    assert.equal(instances(h.store, root, '@escalation').length, 3, 'one rung node per rung, bounded');
    assert.equal(h.store.escalations.open(a.id).length, 1);
  });

  it('a harness failure goes to the user before any model rung (owner, 2026-11-08), and so does a rung\'s own', async () => {
    const root = h.engine.assign(req({ template: 'linear', max_attempts: 1 }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'attempt-failed', task: a.id, failure: 'harness' });
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'user');
    assert.deepEqual(rung(root).performer, { kind: 'user' }, 'no judge or Fable rung');

    const root2 = h.engine.assign(req({ template: 'linear', max_attempts: 1 }));
    const b = one(h.store, root2, 'a');
    await run(h, b.id);
    await h.engine.handle({ kind: 'attempt-failed', task: b.id, failure: 'died' });
    const j = rung(root2);
    await run(h, j.id);
    await h.engine.handle({ kind: 'attempt-failed', task: j.id, failure: 'harness' });
    assert.equal(h.store.escalations.open(b.id)[0]?.rung, 'user', 'the judge rung\'s harness failure skips Fable');
  });

  it('the judge\'s accept of an attempts escalation allows one more attempt (max_attempts + 1, as a retry)', async () => {
    const root = h.engine.assign(req({ template: 'linear', max_attempts: 1 }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'attempt-failed', task: a.id, failure: 'died' });
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle(verdict(j.id, 'accept'));
    assert.equal(row(h.store, a.id).state, 'queued');
    assert.equal(row(h.store, a.id).max_attempts, 2);
    assert.equal(row(h.store, a.id).failed_attempts, 1);
    assert.deepEqual(await run(h, a.id), { attempt: 2, replacement: false });
  });

  it('a climb goes up: an escalate naming the current rung or one below is refused', async () => {
    const { root, a } = await escalatedA();
    const j = rung(root);
    await run(h, j.id);
    await h.engine.handle(verdict(j.id, 'escalate'));
    const f = rung(root);
    await run(h, f.id);
    await assert.rejects(h.engine.handle({ kind: 'escalate', task: f.id, to: 'fable', reason: 'r', citations: [] }));
    assert.equal(row(h.store, f.id).state, 'running');
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'fable');
  });

  it('rollback_to on the retry: an owned ref is reset to before the task is ready again', async () => {
    const { root, a } = await escalatedA();
    const j = rung(root);
    await run(h, j.id);
    h.ports.own(root, 'refs/fleet/r/a/1/1');
    const release = hold(h, 'snapshotAndReset');
    const done = h.engine.handle(verdict(j.id, 'accept', { rollback_to: 'refs/fleet/r/a/1/1' }));
    await tick();
    assert.deepEqual(h.ports.of('snapshotAndReset').map((c) => c.args), [[root, 'refs/fleet/r/a/1/1']]);
    assert.ok(!h.engine.promote().includes(a.id));
    assert.notEqual(row(h.store, a.id).state, 'ready');
    release();
    await done;
    assert.ok(h.engine.promote().includes(a.id));
  });

  it('rollback_to a ref the pipeline does not own: refused, the escalation stands', async () => {
    const { root, a } = await escalatedA();
    const j = rung(root);
    await run(h, j.id);
    await assert.rejects(h.engine.handle(verdict(j.id, 'accept', { rollback_to: 'refs/fleet/elsewhere/1/1/1' })));
    assert.equal(row(h.store, a.id).state, 'escalated');
    assert.equal(row(h.store, j.id).state, 'running');
    assert.equal(h.store.escalations.open(a.id).length, 1);
    assert.deepEqual(h.ports.of('snapshotAndReset'), []);
  });
});

describe('ladder for questions (§4 Routing, Escalation; §6 fleet_ask)', () => {
  async function askingA(over: { account?: AccountName; project?: string } = {}): Promise<{ root: TaskId; a: TaskRow; q: number }> {
    const root = h.engine.assign(req({ template: 'linear', ...over }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'question', task: a.id, question: 'which fixture does the card mean?', citations: [] });
    const [q] = h.store.questions.open(a.id);
    assert.ok(q, 'a question record');
    return { root, a: row(h.store, a.id), q: q.id };
  }

  it('question → needs-input, a question record at the judge rung, a judge @question node; fleetd is skipped', async () => {
    const { root, a, q } = await askingA();
    assert.equal(a.state, 'needs-input');
    const rec = h.store.questions.get(q);
    assert.equal(rec?.rung, 'judge');
    assert.equal(rec?.question, 'which fixture does the card mean?');
    assert.deepEqual(h.store.escalations.open(), [], 'a question is never an escalations row');
    assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'running' }], 'a park does not end the attempt');
    const qn = one(h.store, root, '@question');
    assert.equal(qn.fn, 'check');
    assert.deepEqual(qn.performer, { kind: 'judge' });
    assert.deepEqual(h.store.tasks.deps(qn.id), []);
    assert.ok(h.engine.promote().includes(qn.id));
  });

  it('judge answer → deliverAnswer after the commit, the task running again on the same attempt', async () => {
    const { root, a, q } = await askingA();
    const qn = rung(root, '@question');
    await run(h, qn.id);
    await h.engine.handle({ kind: 'answer', question: q, answer: 'test/fixtures/basic', by: 'judge' });
    const calls = h.ports.of('deliverAnswer');
    assert.equal(calls.length, 1);
    assert.equal((calls[0]?.args[0] as TaskRow).id, a.id);
    assert.equal(calls[0]?.args[1], 'test/fixtures/basic');
    assertEffectsAfterCommit(h.ports);
    assert.equal(row(h.store, a.id).state, 'running');
    const rec = h.store.questions.get(q);
    assert.equal(rec?.state, 'answered');
    assert.equal(rec?.answered_by, 'judge');
    assert.equal(row(h.store, qn.id).state, 'done');
    assertAttemptEnded(h, qn.id);
    assert.deepEqual(attemptStates(h.store, a.id), [{ n: 1, state: 'running' }], 'the asking attempt goes on');
    await h.engine.handle(handoff(a.id, 'done'));
    assert.equal(latest(h.store, root, 'b').state, 'queued');
  });

  it('judge escalates to Fable, Fable to the user, who answers', async () => {
    const { root, a, q } = await askingA();
    const qn = rung(root, '@question');
    await run(h, qn.id);
    await h.engine.handle({ kind: 'escalate', task: qn.id, to: 'fable', reason: 'a design question', citations: [] });
    assert.ok(TERMINAL.includes(row(h.store, qn.id).state));
    assert.equal(h.store.questions.get(q)?.rung, 'fable');
    const f = rung(root, '@question');
    assert.deepEqual(f.performer, { kind: 'agent', type: 'fable' });
    assert.equal(row(h.store, a.id).state, 'needs-input', 'still waiting');

    await run(h, f.id);
    await h.engine.handle({ kind: 'escalate', task: f.id, to: 'user', reason: 'the owner decides', citations: [] });
    assert.equal(h.store.questions.get(q)?.rung, 'user');
    const u = rung(root, '@question');
    assert.deepEqual(u.performer, { kind: 'user' });
    h.engine.promote();
    assert.equal(row(h.store, u.id).state, 'needs-approval');
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', root]]);

    await h.engine.handle({ kind: 'answer', question: q, answer: 'keep the flag', by: 'user' });
    assert.equal(row(h.store, a.id).state, 'running');
    assert.equal(h.store.questions.get(q)?.answered_by, 'user');
    assert.equal(h.ports.of('deliverAnswer').length, 1);
  });

  it('on the second person\'s pipeline a question reaching the user rung goes to the engineer account', async () => {
    const { root, q } = await askingA({ account: 'second', project: SAM_PROJECT });
    const qn = rung(root, '@question');
    await run(h, qn.id);
    await h.engine.handle({ kind: 'escalate', task: qn.id, to: 'fable', reason: 'r', citations: [] });
    const f = rung(root, '@question');
    await run(h, f.id);
    await h.engine.handle({ kind: 'escalate', task: f.id, to: 'user', reason: 'r', citations: [] });
    h.engine.promote();
    assert.equal(h.store.questions.get(q)?.rung, 'user');
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', root]],
      'an engineering question goes to the owner, not to her');
  });
});
