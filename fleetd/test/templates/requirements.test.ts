// D-P7's requirements half (owner, 2026-11-15; DESIGN §4 The software stack, Revisions, §12 merge.json `spec_approval`):
//
// - A node's `ask_rung: fable` sends its questions to Fable first (the spec writer's design questions), not the judge.
// - A `returned` handoff from a node reading the input of a pipeline a person started hands the requirements back:
//   the node ends done with outcome returned, the root's notes keep `returned { task, summary }`, the pipeline is
//   cancelled, and nothing climbs the ladder (no escalation, no question, no rung node). Anywhere else it is refused
//   (routing.ts returnRefusal; the gate denies it in-turn as gate.returned).
// - A spec approval (`approval: spec`) waits for the person as before; each decision is appended to the root's
//   `spec_approvals` with the notes text. With merge.json `spec_approval: notice` it is accepted at entry, recorded as
//   `notice`, and its person gets a `spec-drafted` issue carrying the draft's summary; a re-approval (a requirements
//   change) still waits; a user check without the marker (deploy's) is untouched.
// - A spec-revision of kind `spec-change` (the spec changes, the requirements do not) needs no re-approval: the approval
//   instance carrying the revised spec is accepted at entry (`requirements_kept`), the round opens at phase cards with
//   only the escalated card held until the delta decides it, and decompose follows. Its check-cards judge (owner,
//   2026-11-15) confirms the requirements are kept, and only then is it listed with the clarifications (judge_confirmed);
//   a spec-revision of kind scope-change there turns it into a re-approval. Any revision supersedes an earlier round's
//   open approval, decompose and check-cards, so one approval is open and it carries the newest spec.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  PROJECT, answer, group, handoff, instances, latest, nodeNames, one, req, row, run, setup, specWithCards, step, verdict, type H,
} from './harness-4d.ts';
import { drain } from '../helpers/drain.ts';
import { returnRefusal } from '../../src/templates/routing.ts';
import type { TemplateDef } from '../../src/config/types.ts';
import type { TaskId } from '../../src/domain.ts';

let h: H;

/** spec-like with D-P7's markers: the draft's questions go to Fable, the approve node is the spec approval. */
const SPEC_D7 = 'spec-d7';
/** A user check with no `approval` marker (deploy's shape). */
const ASK_FIRST: TemplateDef = {
  name: 'ask-first', input: 'request', workspace: 'git',
  nodes: [{ id: 'approve', function: 'check', by: 'user', in: ['request'] }, { id: 'go', function: 'act', by: 'script:test', in: ['request'] }],
};

beforeEach(() => {
  h = setup();
  const base = structuredClone(h.cfg.templates.get('spec-like')!);
  const def: TemplateDef = {
    ...base, name: SPEC_D7,
    nodes: base.nodes.map((n) => n.id === 'draft' ? { ...n, ask_rung: 'fable' as const } : n.id === 'approve' ? { ...n, approval: 'spec' as const } : n),
  };
  h.cfg.templates.set(SPEC_D7, def);
  h.cfg.templates.set(ASK_FIRST.name, structuredClone(ASK_FIRST));
});

const notice = (): void => { h.cfg.projects.get(PROJECT)!.merge!.spec_approval = 'notice'; };
const notes = (id: TaskId): Record<string, unknown> => (row(h.store, id).notes ?? {}) as Record<string, unknown>;

async function drafted(summary = 'Adds sub(a, b); acceptance 1-3.'): Promise<TaskId> {
  const root = h.engine.assign(req({ template: SPEC_D7, input: 'requirements and done criteria' }));
  await step(h, one(h.store, root, 'draft').id, { outcome: 'done', summary, artifacts: { spec: [group('spec v1')] } });
  h.engine.promote();
  return root;
}

describe('D-P7: the spec writer\'s questions', () => {
  it('ask_rung fable: a draft\'s question enters at Fable; the judge is skipped', async () => {
    const root = h.engine.assign(req({ template: SPEC_D7 }));
    const draft = one(h.store, root, 'draft');
    await run(h, draft.id);
    await h.engine.handle({ kind: 'question', task: draft.id, question: 'which of two patterns does the design want?', citations: [] });
    const [q] = h.store.questions.open(draft.id);
    assert.equal(q?.rung, 'fable');
    assert.deepEqual(one(h.store, root, '@question').performer, { kind: 'agent', type: 'fable' });
  });
});

describe('D-P7: returned requirements go back to the person, never up the ladder', () => {
  it('a returned draft ends done, keeps the questions on the root, cancels the pipeline; no rung is created', async () => {
    const root = h.engine.assign(req({ template: SPEC_D7 }));
    const draft = one(h.store, root, 'draft');
    await run(h, draft.id);
    const summary = '1. No done criteria: how do you know it is finished? 2. Requirement 2 conflicts with DESIGN §4 Merge.';
    await h.engine.handle(handoff(draft.id, 'done', { outcome: 'returned', summary }));
    assert.equal(row(h.store, draft.id).state, 'done');
    assert.equal(h.store.attempts.byTask(draft.id).at(-1)?.outcome, 'returned');
    assert.deepEqual(notes(root).returned, { task: draft.id, summary });
    assert.equal(h.store.pipelines.get(root)?.state, 'cancelled');
    assert.deepEqual(h.store.escalations.open(), []);
    assert.deepEqual(h.store.questions.open(draft.id), []);
    assert.deepEqual(nodeNames(h.store, root), ['draft'], 'no approve, no @escalation, no @question');
    assert.deepEqual(h.ports.issues(), [], 'no issue for a rung: the completion (close.ts) tells the person');
  });

  it('returnRefusal: only a node reading the input of a pipeline a person started', () => {
    const spec = h.cfg.templates.get(SPEC_D7)!;
    assert.equal(returnRefusal(spec, 'draft', null), null);
    assert.match(returnRefusal(spec, 'decompose', null) ?? '', /does not work from them/);
    const card = h.cfg.templates.get('software-like')!;
    assert.match(returnRefusal(card, 'facts', 7) ?? '', /does not work from them/, 'a spawned card pipeline has a parent');
  });

  it('a returned handoff the rule refuses throws, and nothing changes', async () => {
    const root = await drafted();
    await answer(h, one(h.store, root, 'approve').id, { user: 'accept' });
    const decompose = one(h.store, root, 'decompose');
    await run(h, decompose.id);
    await assert.rejects(h.engine.handle(handoff(decompose.id, 'done', { outcome: 'returned' })), /does not work from them/);
    assert.equal(row(h.store, decompose.id).state, 'running');
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
  });
});

describe('D-P7: the spec approval, its trial record and the notice', () => {
  it('by default it waits for the person; each decision is kept with the notes text', async () => {
    const root = await drafted();
    const first = one(h.store, root, 'approve');
    assert.equal(row(h.store, first.id).state, 'needs-approval');
    await answer(h, first.id, { user: 'send-back', notes: 'keep the CLI flag name', by: 'owner' });
    await step(h, latest(h.store, root, 'draft').id, { outcome: 'done', artifacts: { spec: [group('spec v2')] } });
    h.engine.promote();
    const second = latest(h.store, root, 'approve');
    await answer(h, second.id, { user: 'accept', by: 'owner' });
    assert.deepEqual(notes(root).spec_approvals, [
      { check: first.id, decision: 'send-back', by: 'owner', notes: 'keep the CLI flag name' },
      { check: second.id, decision: 'accept', by: 'owner' },
    ]);
  });

  it('notice: accepted at entry, recorded, and a spec-drafted issue with the summary for the pipeline\'s person; nothing parks', async () => {
    notice();
    const root = await drafted('Adds sub(a, b) to src/add.mjs.');
    const approve = one(h.store, root, 'approve');
    assert.equal(row(h.store, approve.id).state, 'done');
    assert.equal(one(h.store, root, 'decompose').state, 'ready');
    assert.deepEqual(notes(root).spec_approvals, [{ check: approve.id, decision: 'notice', reason: 'spec approval is a notice for this project (merge.json spec_approval)' }]);
    const issues = h.ports.issues();
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.kind, 'spec-drafted');
    assert.equal(issues[0]?.account, 'owner');
    assert.equal(issues[0]?.root, root);
    assert.match(issues[0]?.text ?? '', /Cancel pipeline[\s\S]*Adds sub\(a, b\) to src\/add\.mjs\./);
    assert.ok(!h.store.tasks.byRoot(root).some((t) => t.state === 'needs-approval'));
  });

  it('notice reaches no user check without the spec marker', async () => {
    notice();
    const root = h.engine.assign(req({ template: ASK_FIRST.name, input: 'publish' }));
    h.engine.promote();
    assert.equal(one(h.store, root, 'approve').state, 'needs-approval');
  });
});

describe('D-P7: §4 Revisions\' line is the requirements and done criteria', () => {
  async function blockedCard(): Promise<{ spec: TaskId; c1: TaskId; impl: TaskId; esc: TaskId }> {
    const { specRoot, cards: [c1] } = await specWithCards(h, ['card-1', 'card-2'], { template: SPEC_D7 });
    assert.ok(c1 !== undefined);
    notice();   // after the first approval: the record and the absence of a notice hold in either mode
    await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c1 && t.node !== '@escalation' });
    const impl = latest(h.store, c1, 'implement');
    const esc = one(h.store, c1, '@escalation');
    await run(h, esc.id);
    return { spec: specRoot, c1, impl: impl.id, esc: esc.id };
  }

  /** A spec change on card 1's escalation; the auto-accepted approval instance and decompose follow. */
  async function specChanged(): Promise<{ spec: TaskId; c1: TaskId; impl: TaskId; again: TaskId; before: number }> {
    const { spec, c1, impl, esc } = await blockedCard();
    const before = h.ports.issues().length;
    await h.engine.handle(verdict(esc, 'spec-revision', { notes: { kind: 'spec-change', text: 'acceptance 2 was untestable as written' }, revised: [group('spec v2')] }));
    h.engine.promote();
    return { spec, c1, impl, again: latest(h.store, spec, 'approve').id, before };
  }
  const rev = (spec: TaskId) => notes(spec).revision as { phase?: string; spec_change?: unknown };
  /** Decompose hands off and its delta is laid; check-cards is next, ready. */
  async function toCheckCards(spec: TaskId): Promise<TaskId> {
    await step(h, latest(h.store, spec, 'decompose').id, { outcome: 'done' });
    h.ports.setArtifact(latest(h.store, spec, 'decompose').id, 'delta', { kept: h.store.tasks.children(spec), revised: [], cancelled: [], added: [] });
    h.engine.promote();
    return latest(h.store, spec, 'check-cards').id;
  }

  it('spec-change: no re-approval; only the escalated card is held; the round records the change for check-cards\' judge', async () => {
    const { spec, c1, impl, again, before } = await specChanged();
    assert.equal(instances(h.store, spec, 'approve').length, 2);
    assert.equal(row(h.store, again).state, 'done', 'accepted at entry');
    assert.deepEqual(h.ports.artifact(again, 'spec'), [group('spec v2')]);
    assert.equal(latest(h.store, spec, 'decompose').state, 'ready');
    assert.deepEqual(rev(spec).spec_change, { text: 'acceptance 2 was untestable as written', task: impl });
    assert.equal(rev(spec).phase, 'cards');
    const c2 = h.store.tasks.children(spec).find((r) => r !== c1)!;
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, true, 'the escalated card waits for the delta');
    assert.equal(h.store.pipelines.get(c2)?.waiting_reapproval, false, 'the other cards go on');
    assert.equal(row(h.store, impl).state, 'queued', 'retried, held by the pause');
    assert.equal(notes(spec).clarifications, undefined, 'nothing in the merge report until a judge confirms it');
    assert.equal(h.ports.issues().length, before, 'no notice and no approval issue for a spec change');
  });

  it('a judge confirms it at check-cards with the requirements in hand: then the merge report lists it as confirmed, and the delta releases the held card', async () => {
    const { spec, c1, impl } = await specChanged();
    const check = await toCheckCards(spec);
    await step(h, check, { decision: 'accept' });
    assert.deepEqual(notes(spec).clarifications, [{ text: 'acceptance 2 was untestable as written', task: impl, spec_change: true, judge_confirmed: check }]);
    assert.equal(rev(spec).phase, 'spent');
    assert.equal(rev(spec).spec_change, undefined);
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, false);
  });

  it('the judge finds a requirement changes (spec-revision, scope-change): the person re-approves the revised spec; every card waits', async () => {
    const { spec, c1 } = await specChanged();
    const check = await toCheckCards(spec);
    await step(h, check, { decision: 'spec-revision', notes: { kind: 'scope-change', text: 'done criterion 3 no longer holds' } } as never);
    h.engine.promote();
    const ask = latest(h.store, spec, 'approve');
    assert.equal(row(h.store, ask.id).state, 'needs-approval');
    assert.equal(rev(spec).phase, 'reapproval');
    assert.equal(rev(spec).spec_change, undefined);
    for (const c of h.store.tasks.children(spec)) assert.equal(h.store.pipelines.get(c)?.waiting_reapproval, true);
    assert.equal(notes(spec).clarifications, undefined);
    assert.deepEqual((notes(spec).spec_approvals as unknown[]).at(-1),
      { check, decision: 'judge-requirements-changed', by: 'judge', notes: 'done criterion 3 no longer holds' });
    await answer(h, ask.id, { user: 'accept', by: 'owner' });
    h.engine.promote();
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, false);
    assert.equal(latest(h.store, spec, 'decompose').state, 'ready', 'decompose runs again after the accept');
  });

  it('a scope change arriving mid spec-change round supersedes its open decompose and check-cards; nothing lands before the re-approval', async () => {
    const { spec, c1 } = await specChanged();
    const c2 = h.store.tasks.children(spec).find((r) => r !== c1)!;
    await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c2 && t.node !== '@escalation' });
    const esc2 = one(h.store, c2, '@escalation');
    await run(h, esc2.id);
    const check = await toCheckCards(spec);
    await h.engine.handle(verdict(esc2.id, 'spec-revision', { notes: { kind: 'scope-change', text: 'requirement 2 cannot hold' }, revised: [group('spec v3')] }));
    h.engine.promote();
    assert.equal(row(h.store, check).state, 'cancelled', 'the earlier round\'s check-cards is superseded');
    assert.equal(rev(spec).phase, 'reapproval');
    const open = instances(h.store, spec, 'approve').filter((t) => t.state === 'needs-approval');
    assert.equal(open.length, 1);
    assert.deepEqual(h.ports.artifact(open[0]!.id, 'spec'), [group('spec v3')]);
    assert.ok(instances(h.store, spec, 'decompose').every((t) => t.state === 'done' || t.state === 'cancelled'));
    for (const c of [c1, c2]) assert.equal(h.store.pipelines.get(c)?.waiting_reapproval, true);
  });

  it('two rungs deciding in sequence while a re-approval waits: exactly one approval is open, with the newest spec', async () => {
    const { spec, c1, esc } = await blockedCard();
    const c2 = h.store.tasks.children(spec).find((r) => r !== c1)!;
    await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c2 && t.node !== '@escalation' });
    const esc2 = one(h.store, c2, '@escalation');
    await run(h, esc2.id);
    await h.engine.handle(verdict(esc, 'spec-revision', { notes: { kind: 'scope-change', text: 'requirement 2 cannot hold' }, revised: [group('spec v2')] }));
    h.engine.promote();
    const first = latest(h.store, spec, 'approve').id;
    await h.engine.handle(verdict(esc2.id, 'spec-revision', { notes: { kind: 'spec-change', text: 'split acceptance 2' }, revised: [group('spec v3')] }));
    h.engine.promote();
    assert.equal(row(h.store, first).state, 'cancelled', 'the older waiting approval is superseded');
    const open = instances(h.store, spec, 'approve').filter((t) => t.state === 'needs-approval');
    assert.equal(open.length, 1);
    assert.deepEqual(h.ports.artifact(open[0]!.id, 'spec'), [group('spec v3')]);
    assert.equal(rev(spec).phase, 'reapproval');
    await answer(h, open[0]!.id, { user: 'accept', by: 'owner' });
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, false);
    assert.equal(h.store.pipelines.get(c2)?.waiting_reapproval, false);
    assert.equal(instances(h.store, spec, 'decompose').filter((t) => t.state !== 'done' && t.state !== 'cancelled').length, 1, 'one decompose follows');
  });

  it('a rung deciding while the person\'s send-back of a re-approval is being redrafted supersedes the redraft: one approval', async () => {
    const { spec, c1, esc } = await blockedCard();
    const c2 = h.store.tasks.children(spec).find((r) => r !== c1)!;
    await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c2 && t.node !== '@escalation' });
    const esc2 = one(h.store, c2, '@escalation');
    await run(h, esc2.id);
    await h.engine.handle(verdict(esc, 'spec-revision', { notes: { kind: 'scope-change', text: 'requirement 2 cannot hold' }, revised: [group('spec v2')] }));
    h.engine.promote();
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'send-back', notes: 'keep the flag', by: 'owner' });
    h.engine.promote();
    const redraft = latest(h.store, spec, 'draft');
    assert.notEqual(redraft.state, 'done', 'the send-back started a redraft');
    await h.engine.handle(verdict(esc2.id, 'spec-revision', { notes: { kind: 'spec-change', text: 'split acceptance 2' }, revised: [group('spec v3')] }));
    h.engine.promote();
    assert.equal(row(h.store, redraft.id).state, 'cancelled', 'the redraft would have ended in a second approval');
    const open = instances(h.store, spec, 'approve').filter((t) => t.state === 'needs-approval');
    assert.equal(open.length, 1);
    assert.deepEqual(h.ports.artifact(open[0]!.id, 'spec'), [group('spec v3')]);
  });

  it('scope-change (the requirements change): the person re-approves, even in notice mode', async () => {
    const { spec, c1, esc } = await blockedCard();
    await h.engine.handle(verdict(esc, 'spec-revision', { notes: { kind: 'scope-change', text: 'requirement 2 cannot hold' }, revised: [group('spec v2')] }));
    h.engine.promote();
    const again = latest(h.store, spec, 'approve');
    assert.equal(row(h.store, again.id).state, 'needs-approval');
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, true);
    await answer(h, again.id, { user: 'accept', by: 'owner' });
    assert.deepEqual((notes(spec).spec_approvals as unknown[]).at(-1), { check: again.id, decision: 'accept', by: 'owner', reapproval: true });
  });
});
