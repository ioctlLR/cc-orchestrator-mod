// Sub-item 4d, part 3: revisions, the card delta, QA rounds, dep-failed in a spec and G34's spawn
// and cancel rules (STEP-1-PLAN.md §3 Item 4 "4d" and its review notes, §7 G5, G20, G21, G34,
// G35; DESIGN.md §3 Accounts, §4 Revisions, Templates, Land and QA, Escalation, Cleanup, §10
// fleet_verdict). The seam and the shared pins are in the header of
// test/templates/routing.test.ts; rung nodes in ladder.test.ts's.
//
// Pinned here ("ruled" marks the 4d test review's rulings):
// - spec-revision verdict (on a ladder '@escalation' node, here the judge's) carries G21's
//   `notes: { kind, text }`. The reviser's `carry_snapshot` and `revised` ride on the verdict
//   (ruled: carry_snapshot is the reviser's, §4 Revisions, §10, never the delta's).
// - kind 'clarification': the text is recorded on the spec root task's `notes` (for the merge
//   report); no pipeline gets waiting_reapproval, no spec node is created, no issue is raised;
//   the escalation resolves. Without `revised`, the escalated task is retried (→ queued). With
//   `revised` (a revised card: the escalation is in a card pipeline), that card restarts: the
//   escalated task cancelled (superseded), as for a delta's revised card below, with the
//   verdict's carry_snapshot.
// - kind 'reqs-change' with `revised` (the revised spec's groups): the escalation resolves and
//   the escalated task returns to queued; waiting_reapproval is set on each of the spec's open
//   card pipelines (not closed ones, not the spec, G21 as amended); a new instance of the spec's
//   (non-merge) user check, `approve`, is created and entered by promote: needs-approval with one
//   issue for the spec pipeline's account (a plain decision about her own work, §3 Accounts).
//   Running tasks of a paused card finish; their successors stay queued. The re-approval's
//   accept clears waiting_reapproval and walks on: decompose and check-cards run again,
//   decompose's `spec` input resolving to a task whose `spec` artifact is the revised spec (so
//   an implicit parent, which has no spec artifact, gets one, 4c review note). In that
//   revision round check-cards' accept creates no new spawn-cards instance: the spec waits at
//   its running join and the delta event carries the change (G35).
// - `delta` event for a spec root. Ruled: accepted only once a revision round's check-cards has
//   accepted and no delta has been applied since; any other delta is refused. A delta is
//   applied whole or refused whole (handle() rejects, nothing changes, the round stays open),
//   also when deltaRefusal names a reason: a cancelled or revised root that is not one of the
//   spec's open card pipelines (integrated work is never cancelled or restarted, §4 Revisions),
//   or a kept root that is not a card pipeline of the spec.
//   kept → untouched. cancelled → those card pipelines cancelled as a root cancel does (running
//   workers stopped, 'cancel'); a card depending on one is then cancelled by fleetd's dep-failed
//   rule (routing.test.ts). added → one new child pipeline per item under the spec's latest
//   spawn-cards task (the spawn whose join still waits, so the added card holds it), the parent's
//   account and project, the item's card as its input, its first node's deps the item's `deps`
//   (existing card roots) plus the roots of the earlier added items its `after` names.
//   revised → ports.snapshotAndReset(card root, 'last_gate'), and only once it resolves a fresh
//   tests instance (nothing of the card ready before); the card pipeline's open tasks are
//   cancelled (a running worker stopped, 'superseded'); its rounds reset to 0; the revised card
//   becomes the card input of the new tests (inputs(tests).card's artifact); facts is not
//   re-run; the next implement instance carries the revision round's reqs-change verdict's
//   carry_snapshot.
// - 3h (STEP-3-PLAN §3 3h, G483; delta-emit.test.ts): the delta is no longer sent by the test. It is laid as the
//   revision decompose's `delta` artifact (FakePorts.setArtifact(dec, 'delta', …), standing in for its delta.json)
//   before check-cards accepts, and the engine's deliver-delta effect applies it within that accept's handle()
//   (FakePorts.deliverDelta returns the laid value; nothing laid → refused "missing"). A hand-sent `delta` event is
//   kept only where a test pins planDelta's own guards (no round, round spent, a refused delta not spending it).
// - QA (spec-like): QA found defects when a qa task's `defects[]` list (defects.json, G81) is non-empty
//   (anything else, e.g. drain's default [], is none, so 4c's full walk still reaches merge
//   approval). At the join-qa release, defects → the spec re-enters at decompose (rounds.qa
//   bumped; the walk then runs check-cards, then, as a revision round (G81 below), the delta's
//   new join-cards, land, spawn-qa, join-qa again); none → merge-approval. A re-entry past round_limits.qa (the third with limit 2)
//   escalates instead (trigger kind 'rounds', naming qa): no further decompose, no
//   merge-approval, the spec stays open. Which task carries it is not pinned.
//   G81: the re-entry opens a revision round on the spec root (`revision: { phase 'cards',
//   carry_snapshot false, qa: [roots of the QA pipelines that found defects] }`), so the decompose
//   writes a delta (laid here as its `delta`), check-cards' accept delivers it, and the added cards
//   spawn under the existing card spawn (one spawn-cards instance, a new join-cards). A QA round's
//   delta adding no card is refused (deltaRefusal's `qa`: every card is integrated, so it would leave
//   the spec with no open node). A qa task that wrote no `defects[]` list (its handoff citations
//   only) is not defects; in production the gate refuses that handoff (G81, owner 2026-11-15).
// - Step 2 sub-item 0d (STEP-2-PLAN §3 "0d", G35's open note; §4 Revisions, Land and QA): a
//   QA pipeline is open at delta time when the requirements change came from inside it (its qa task
//   blocked, the escalation's reqs-change verdict requeued that task, and nothing pauses a QA
//   pipeline: set-reapproval covers card pipelines only). After QA the spec's cards are all
//   integrated, so the only delta that changes anything then adds cards (cancelled/revised are
//   refused, above). Pinned: a delta that adds cards once the card join is done (the walk re-enters at a
//   new join, so land and QA run again) cancels each of the spec's open QA pipelines in the same
//   handle(): pipeline state 'cancelled', its open tasks cancelled, a running worker stopped
//   with 'superseded' (its attempt row ended), a queued or ready one cancelled with no stopTask;
//   the spec stays open (the QA cancel is not G34 (b)'s "every child cancelled" close: the old
//   join-qa is superseded first), the added card holds the new join-cards, and QA pipelines of
//   earlier rounds (closed) are untouched. A delta with no QA pipeline open is unchanged (the
//   "requirements change after QA" test: all its QA pipelines are closed). Only an added card cancels
//   the open QA pipelines: a delta that adds nothing after QA (kept only, after a requirements change
//   from QA) re-enters no walk and cancels nothing: the QA pipeline stays open, its requeued qa
//   task becomes ready (and no worker is stopped), and the spec stays open. Not pinned: the op
//   order inside the transaction ("before the new cards spawn" is not observable).
// - G34 (a) a spawn over an empty list escalates (trigger kind 'spawn-empty') with no children
//   and no join; it enters at fleetd and so reaches the judge. (b) When every child of a spawn
//   instance ended cancelled, the parent pipeline closes cancelled instead of walking on. (c) A
//   cancel stops `assigned` and `needs-input` workers too (ports.stopTask(task, 'cancel')), not
//   parked user checks.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  SAM_PROJECT, answer, assertAttemptEnded, type Answer, drain, group, handoff, hold, instances, latest, nodeNames, nodesOf, one, openNodes, req,
  row, run, setup, specOf, specWithCards, state, step, tick, trigger, verdict, type H,
} from './harness-4d.ts';
import { deltaRefusal } from '../../src/templates/delta.ts';
import type { CitationGroup, TaskId } from '../../src/domain.ts';
import type { PipelineRow } from '../../src/store/pipelines.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { CardDelta } from '../../src/templates/engine.ts';

let h: H;
beforeEach(() => {
  h = setup();
});

const notLadder = (root: TaskId) => (t: TaskRow): boolean => t.root === root && t.node !== '@escalation';
const snapshot = (root: TaskId): [TaskId, string][] => nodesOf(h.store, root).map((t) => [t.id, t.state]);

function delta(over: Partial<CardDelta>): CardDelta {
  return { kept: [], revised: [], cancelled: [], added: [], ...over } as CardDelta;
}
const applyDelta = (spec: TaskId, d: Partial<CardDelta>): Promise<void> =>
  h.engine.handle({ kind: 'delta', root: spec, delta: delta(d) });
/** 3h: the latest decompose's delta laid (its delta.json), then check-cards accepts: the engine delivers it. */
async function acceptWith(spec: TaskId, d: Partial<CardDelta>): Promise<void> {
  h.ports.setArtifact(latest(h.store, spec, 'decompose').id, 'delta', delta(d));
  await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
}

/** Drive a card to `implement` and have it hand off blocked; the judge rung node running. */
async function blockedAtImplement(card: TaskId): Promise<{ impl: TaskRow; esc: TaskRow }> {
  await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: notLadder(card) });
  const impl = latest(h.store, card, 'implement');
  assert.equal(impl.state, 'escalated');
  assertAttemptEnded(h, impl.id);
  const esc = one(h.store, card, '@escalation');
  await run(h, esc.id);
  return { impl, esc: row(h.store, esc.id) };
}

/**
 * Three cards: card 1 integrated (closed), card 2 at implement (passed judge-tests after one
 * send-back, so rounds.test 1 and a last gate), card 3 with tests held running; with
 * `dependent`, a card 4 depending on card 3 (its facts queued).
 */
async function threeCards(o: { dependent?: boolean; account?: string; project?: string } = {}):
  Promise<{ spec: TaskId; c1: TaskId; c2: TaskId; c3: TaskId; c4?: TaskId }> {
  const specs = ['card-1', 'card-2', 'card-3', ...(o.dependent ? [{ card: 'card-4', deps: [2] }] : [])];
  const over = o.account !== undefined ? { account: o.account, project: o.project ?? null } : {};
  const { specRoot, cards: [c1, c2, c3, c4] } = await specWithCards(h, specs, over);
  assert.ok(c1 !== undefined && c2 !== undefined && c3 !== undefined);
  await drain(h, {}, { defaults: true, only: (t) => t.root === c1 });
  assert.equal(h.store.pipelines.get(c1)?.state, 'closed');
  await drain(h, { 'judge-tests': [{ decision: 'send-back', target: 'tests' }, { decision: 'accept' }], implement: [{ hold: true }] },
    { defaults: true, only: (t) => t.root === c2 });
  assert.equal(latest(h.store, c2, 'implement').state, 'running');
  await drain(h, { tests: [{ hold: true }] }, { defaults: true, only: (t) => t.root === c3 });
  assert.equal(latest(h.store, c3, 'tests').state, 'running');
  return { spec: specRoot, c1, c2, c3, ...(c4 !== undefined ? { c4 } : {}) };
}

const reqsChange = (esc: TaskId, revised: CitationGroup[], carry?: boolean) =>
  verdict(esc, 'spec-revision', {
    notes: { kind: 'reqs-change', text: 'drop the --json flag' }, revised, ...(carry !== undefined ? { carry_snapshot: carry } : {}),
  });

type Cards = { spec: TaskId; c1: TaskId; c2: TaskId; c3: TaskId; c4?: TaskId };

/**
 * threeCards, then card 2's implement hands off blocked and its judge rung returns a scope
 * change; the re-approval is accepted and decompose runs again: check-cards is next, the point
 * where a delta is laid (3h).
 */
async function untilAccept(o: { carry_snapshot?: boolean; dependent?: boolean } = {}): Promise<Cards> {
  const cards = await threeCards({ dependent: o.dependent });
  const impl = latest(h.store, cards.c2, 'implement');
  await h.engine.handle(handoff(impl.id, 'blocked'));
  const esc = one(h.store, cards.c2, '@escalation');
  await run(h, esc.id);
  await h.engine.handle(reqsChange(esc.id, [group('spec v2')], o.carry_snapshot));
  h.engine.promote();
  await answer(h, latest(h.store, cards.spec, 'approve').id, { user: 'accept' });
  await step(h, latest(h.store, cards.spec, 'decompose').id, { outcome: 'done' });
  return cards;
}

/** untilAccept, then check-cards accepts with `delta` laid (default: every card kept). */
async function revisionRound(o: { carry_snapshot?: boolean; dependent?: boolean; delta?: (c: Cards) => Partial<CardDelta> } = {}): Promise<Cards> {
  const cards = await untilAccept(o);
  await acceptWith(cards.spec, o.delta?.(cards) ?? { kept: [cards.c1, cards.c2, cards.c3, ...(cards.c4 !== undefined ? [cards.c4] : [])] });
  return cards;
}

// ---------------------------------------------------------------------------------------------

describe('delta.ts pure helper', () => {
  it('deltaRefusal: integrated (closed) cards are never cancelled or revised; roots must be the spec\'s cards', async () => {
    const { spec, c1, c2, c3 } = await threeCards();
    const cards = h.store.tasks.children(spec).map((r) => h.store.pipelines.get(r) as PipelineRow);
    assert.equal(cards.length, 3);
    assert.equal(deltaRefusal(delta({ kept: [c2], cancelled: [c3] }), cards), null);
    assert.equal(deltaRefusal(delta({ revised: [{ root: c2, card: [group('v2')] }] }), cards), null);
    assert.equal(typeof deltaRefusal(delta({ cancelled: [c1] }), cards), 'string');
    assert.equal(typeof deltaRefusal(delta({ revised: [{ root: c1, card: [group('v2')] }] }), cards), 'string');
    assert.equal(typeof deltaRefusal(delta({ kept: [spec] }), cards), 'string', 'not a card pipeline of the spec');
  });
});

describe('revisions (§4 Revisions, G21)', () => {
  it('a clarification is recorded on the spec root for the merge report and changes nothing else', async () => {
    const { specRoot, cards: [c1, c2] } = await specWithCards(h, ['card-1', 'card-2']);
    assert.ok(c1 !== undefined && c2 !== undefined);
    const { impl, esc } = await blockedAtImplement(c1);
    const specNodes = nodeNames(h.store, specRoot);
    const issues = h.ports.issues().length;
    const e = h.store.escalations.open(impl.id)[0];

    await h.engine.handle(verdict(esc.id, 'spec-revision', { notes: { kind: 'clarification', text: '"fast" means p95 under 100 ms' } }));
    assert.match(JSON.stringify(row(h.store, specRoot).notes), /p95 under 100 ms/);
    for (const p of [specRoot, c1, c2]) assert.equal(h.store.pipelines.get(p)?.waiting_reapproval, false);
    assert.deepEqual(nodeNames(h.store, specRoot), specNodes, 'no re-approval, no new spec node');
    assert.equal(h.ports.issues().length, issues);
    assert.equal(h.store.escalations.get(e?.id ?? -1)?.state, 'resolved');
    assert.equal(row(h.store, impl.id).state, 'queued', 'the escalated task is retried');
    assertAttemptEnded(h, esc.id);
  });

  it('a clarification with a revised card restarts that card from tests, with the verdict\'s carry_snapshot', async () => {
    const { specRoot, cards: [c1] } = await specWithCards(h, ['card-1', 'card-2']);
    assert.ok(c1 !== undefined);
    const { impl, esc } = await blockedAtImplement(c1);
    assert.ok(h.store.pipelines.get(c1)?.last_gate_commit, 'judge-tests committed');
    const specNodes = nodeNames(h.store, specRoot);
    await h.engine.handle(verdict(esc.id, 'spec-revision', {
      notes: { kind: 'clarification', text: 'the card meant the short flag' }, revised: [group('card-1 v2')], carry_snapshot: true,
    }));
    assert.deepEqual(h.ports.of('snapshotAndReset').map((c) => c.args), [[c1, 'last_gate']]);
    assert.equal(row(h.store, impl.id).state, 'cancelled', 'superseded by the restart');
    assert.deepEqual(h.store.escalations.open(impl.id), []);
    assert.deepEqual(h.store.pipelines.get(c1)?.rounds, { test: 0, review: 0, qa: 0 });
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, false);
    assert.deepEqual(nodeNames(h.store, specRoot), specNodes, 'no re-approval');
    assert.match(JSON.stringify(row(h.store, specRoot).notes), /the short flag/);
    const t2 = latest(h.store, c1, 'tests');
    assert.ok(t2.seq > impl.seq);
    const holder = h.engine.inputs(t2.id).card;
    assert.ok(holder !== undefined);
    assert.deepEqual(h.ports.artifact(holder, 'card'), [group('card-1 v2')]);
    await drain(h, { tests: [{ outcome: 'done' }], 'judge-tests': [{ decision: 'accept' }], implement: [{ hold: true }] },
      { only: (t) => t.root === c1 });
    const impl2 = latest(h.store, c1, 'implement');
    assert.notEqual(impl2.id, impl.id);
    assert.equal(impl2.carry_snapshot, true);
  });

  it('a requirements change pauses the unintegrated cards, parks a re-approval, runs decompose and check-cards again, and ends in an applied delta', async () => {
    const { spec, c1, c2, c3 } = await threeCards();
    const impl2 = latest(h.store, c2, 'implement');
    await h.engine.handle(handoff(impl2.id, 'blocked'));
    const esc = one(h.store, c2, '@escalation');
    await run(h, esc.id);
    const issuesBefore = h.ports.issues().length;
    const approvesBefore = instances(h.store, spec, 'approve').length;

    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    assert.deepEqual(h.store.escalations.open(impl2.id), []);
    assert.equal(row(h.store, impl2.id).state, 'queued');
    assert.equal(h.store.pipelines.get(c2)?.waiting_reapproval, true);
    assert.equal(h.store.pipelines.get(c3)?.waiting_reapproval, true);
    assert.equal(h.store.pipelines.get(c1)?.waiting_reapproval, false, 'integrated: not paused');
    assert.equal(h.store.pipelines.get(spec)?.waiting_reapproval, false, 'the spec itself is not paused (G21 amended)');

    const approve2 = latest(h.store, spec, 'approve');
    assert.equal(instances(h.store, spec, 'approve').length, approvesBefore + 1);
    h.engine.promote();
    assert.equal(row(h.store, approve2.id).state, 'needs-approval');
    assert.deepEqual(h.ports.issues().slice(issuesBefore).map((i) => [i.account, i.root]), [['owner', spec]]);

    // A running task of a paused card finishes; what follows it stays queued.
    const t3 = latest(h.store, c3, 'tests');
    await h.engine.handle(handoff(t3.id, 'done'));
    const jt3 = latest(h.store, c3, 'judge-tests');
    const ready = h.engine.promote();
    assert.ok(!ready.includes(jt3.id) && !ready.includes(impl2.id));
    assert.equal(row(h.store, jt3.id).state, 'queued');

    // No delta while the re-approval is pending.
    await assert.rejects(applyDelta(spec, { kept: [c2, c3] }));

    await answer(h, approve2.id, { user: 'accept' });
    assert.equal(h.store.pipelines.get(c2)?.waiting_reapproval, false);
    assert.equal(h.store.pipelines.get(c3)?.waiting_reapproval, false);
    const d2 = latest(h.store, spec, 'decompose');
    assert.deepEqual(h.store.tasks.deps(d2.id), [approve2.id]);
    const specHolder = h.engine.inputs(d2.id).spec;
    assert.ok(specHolder !== undefined);
    assert.deepEqual(h.ports.artifact(specHolder, 'spec'), [group('spec v2')], 'decompose reads the revised spec');
    assert.ok(h.engine.promote().includes(jt3.id), 'the pause is lifted');

    await step(h, d2.id, { outcome: 'done' });
    await assert.rejects(applyDelta(spec, { kept: [c2, c3] }), 'not before check-cards accepts');
    await acceptWith(spec, { kept: [c3], revised: [{ root: c2, card: [group('card-2 v2')] }] });
    h.engine.promote();
    assert.equal(instances(h.store, spec, 'spawn-cards').length, 1, 'the revision round spawns nothing: the delta carries it');
    assert.equal(one(h.store, spec, 'join-cards').state, 'running');
    assert.equal(h.store.tasks.children(spec).length, 3);
    assert.ok(latest(h.store, c2, 'tests').seq > impl2.seq, 'card 2 restarted from tests');
    assert.equal(row(h.store, impl2.id).state, 'cancelled');
  });

  it('on the second person\'s spec the re-approval goes to her account (a plain decision about her own work)', async () => {
    const { specRoot, cards: [c1] } = await specWithCards(h, ['card-1'], { account: 'second', project: SAM_PROJECT });
    assert.ok(c1 !== undefined);
    const { esc } = await blockedAtImplement(c1);
    const before = h.ports.issues().length;
    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    h.engine.promote();
    assert.deepEqual(h.ports.issues().slice(before).map((i) => [i.account, i.root]), [['second', specRoot]]);
  });

  it('a card under an implicit spec parent: the revision gives the parent its spec artifact', async () => {
    const card = h.engine.assign(req({ template: 'software-like', input: [group('the card')] }));
    const spec = specOf(h.store, card);
    const { esc } = await blockedAtImplement(card);
    await h.engine.handle(reqsChange(esc.id, [group('spec v2, from the card')]));
    assert.equal(h.store.pipelines.get(card)?.waiting_reapproval, true);
    const approve2 = latest(h.store, spec, 'approve');
    assert.equal(instances(h.store, spec, 'approve').length, 2);
    h.engine.promote();
    assert.equal(row(h.store, approve2.id).state, 'needs-approval');
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', spec]]);
    await answer(h, approve2.id, { user: 'accept' });
    const d2 = latest(h.store, spec, 'decompose');
    const holder = h.engine.inputs(d2.id).spec;
    assert.ok(holder !== undefined);
    assert.deepEqual(h.ports.artifact(holder, 'spec'), [group('spec v2, from the card')]);
  });
});

describe('revision rounds: the spec itself (4d review, try 1)', () => {
  it('a requirements change from an escalated spec node supersedes it: after the re-approval one walk, through decompose again', async () => {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await step(h, one(h.store, spec, 'draft').id, { outcome: 'done', artifacts: { spec: [group('spec v1')] } });
    h.engine.promote();
    await answer(h, one(h.store, spec, 'approve').id, { user: 'accept' });
    const d1 = one(h.store, spec, 'decompose');
    await step(h, d1.id, { outcome: 'blocked' });
    const esc = one(h.store, spec, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    assert.equal(state(h.store, d1.id), 'cancelled', 'superseded, not requeued: no second walk');
    h.engine.promote();
    const approve2 = latest(h.store, spec, 'approve');
    assert.equal(approve2.state, 'needs-approval');
    await answer(h, approve2.id, { user: 'accept' });
    assert.equal(instances(h.store, spec, 'decompose').filter((t) => t.state !== 'cancelled').length, 1);
    const d2 = latest(h.store, spec, 'decompose');
    assert.deepEqual(h.store.tasks.deps(d2.id), [approve2.id]);
    await step(h, d2.id, { outcome: 'done' });
    await step(h, one(h.store, spec, 'check-cards').id, { decision: 'accept' });
    h.engine.promote();
    assert.equal(one(h.store, spec, 'spawn-cards').state, 'done', 'no cards existed yet: the round spawns them');
    assert.equal(h.store.tasks.children(spec).length, 1);
    assert.equal(one(h.store, spec, 'join-cards').state, 'running');
  });

  it('while the round is open the spec\'s join holds: nothing after it runs until the delta is applied', async () => {
    const { specRoot: spec, cards: [c1, c2] } = await specWithCards(h, ['card-1', 'card-2']);
    assert.ok(c1 !== undefined && c2 !== undefined);
    await drain(h, {}, { defaults: true, only: (t) => t.root === c1 });
    const { esc } = await blockedAtImplement(c2);
    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    await h.engine.handle({ kind: 'cancel', task: c2 });
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'running', 'every card closed, but the re-approval is pending');
    assert.deepEqual(instances(h.store, spec, 'land'), []);
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'accept' });
    await step(h, latest(h.store, spec, 'decompose').id, { outcome: 'done' });
    // 3h: nothing laid, so the deliver-delta effect is refused ("missing"); the join still holds.
    const dec = latest(h.store, spec, 'decompose').id;
    await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'running', 'still held: the delta is not applied');
    assert.deepEqual(instances(h.store, spec, 'land'), []);
    // The delta laid, the judge rung over the refusal accepts: the effect is re-issued and delivers.
    h.ports.setArtifact(dec, 'delta', delta({ kept: [c1] }));
    const rung = latest(h.store, spec, '@escalation');
    await run(h, rung.id);
    await h.engine.handle(verdict(rung.id, 'accept'));
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'done');
    assert.equal(one(h.store, spec, 'land').state, 'ready');
  });

  it('a revised card\'s open question is withdrawn with the superseded task', async () => {
    const { spec, c3 } = await untilAccept();
    const t3 = latest(h.store, c3, 'tests');
    await h.engine.handle({ kind: 'question', task: t3.id, question: 'which fixture?', citations: [] });
    const [q] = h.store.questions.open(t3.id);
    assert.ok(q);
    await acceptWith(spec, { revised: [{ root: c3, card: [group('card-3 v2')] }] });
    assert.equal(state(h.store, t3.id), 'cancelled');
    assert.equal(h.store.questions.get(q.id)?.state, 'withdrawn');
    assert.ok(h.ports.stopped().some((x) => x.task === t3.id && x.why === 'superseded'));
  });
});

describe('the card delta (§4 Revisions)', () => {
  it('ruled: a delta outside a revision round is refused', async () => {
    const { spec, c2, c3 } = await threeCards();
    const before = [snapshot(c2), snapshot(c3)];
    await assert.rejects(applyDelta(spec, { kept: [c2], cancelled: [c3] }), 'no revision round');
    assert.deepEqual([snapshot(c2), snapshot(c3)], before);
    assert.equal(h.store.pipelines.get(c3)?.state, 'open');
  });

  it('ruled: one delta per revision round', async () => {
    const { spec, c2, c3 } = await revisionRound({ delta: (c) => ({ kept: [c.c2, c.c3] }) });
    await assert.rejects(applyDelta(spec, { kept: [c2], cancelled: [c3] }), 'the round\'s delta is spent');
    assert.equal(h.store.pipelines.get(c3)?.state, 'open');
  });

  it('kept: untouched', async () => {
    const { spec, c2, c3 } = await untilAccept();
    const before = [snapshot(c2), snapshot(c3)];
    const stops = h.ports.stopped().length;
    await acceptWith(spec, { kept: [c2, c3] });
    assert.deepEqual([snapshot(c2), snapshot(c3)], before);
    assert.equal(h.ports.stopped().length, stops);
    assert.deepEqual(h.ports.of('snapshotAndReset'), []);
  });

  it('revised: snapshot and reset to the last gate, then restart from tests with rounds reset; the reviser\'s carry_snapshot on the new implement', async () => {
    const { spec, c2, c3 } = await untilAccept({ carry_snapshot: true });
    assert.equal(h.store.pipelines.get(c2)?.rounds.test, 1);
    assert.ok(h.store.pipelines.get(c2)?.last_gate_commit);
    const impl1 = latest(h.store, c2, 'implement');
    const tests3 = latest(h.store, c3, 'tests');
    assert.equal(tests3.state, 'running');
    const release = hold(h, 'snapshotAndReset');
    const done = acceptWith(spec, {
      revised: [{ root: c2, card: [group('card-2 v2')] }, { root: c3, card: [group('card-3 v2')] }],
    });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(h.ports.of('snapshotAndReset')[0]?.args, [c2, 'last_gate']);
    assert.deepEqual(h.engine.promote().filter((id) => [c2, c3].includes(h.store.tasks.get(id)?.root ?? -1)), [],
      'nothing of a revised card is ready before its reset');
    release();
    await done;
    assert.deepEqual(h.ports.of('snapshotAndReset').map((c) => c.args), [[c2, 'last_gate'], [c3, 'last_gate']]);

    assert.equal(row(h.store, impl1.id).state, 'cancelled');
    assert.equal(row(h.store, tests3.id).state, 'cancelled');
    assert.ok(h.ports.stopped().some((s) => s.task === tests3.id && s.why === 'superseded'), 'a running worker is stopped, superseded');
    assert.deepEqual(h.store.pipelines.get(c2)?.rounds, { test: 0, review: 0, qa: 0 });
    assert.equal(h.store.pipelines.get(c2)?.state, 'open');
    const t2 = latest(h.store, c2, 'tests');
    assert.ok(t2.seq > impl1.seq, 'a fresh tests instance');
    assert.equal(instances(h.store, c2, 'facts').length, 1, 'facts is not re-run');
    const cardHolder = h.engine.inputs(t2.id).card;
    assert.ok(cardHolder !== undefined);
    assert.deepEqual(h.ports.artifact(cardHolder, 'card'), [group('card-2 v2')]);

    await drain(h, { tests: [{ outcome: 'done' }], 'judge-tests': [{ decision: 'accept' }], implement: [{ hold: true }] },
      { only: (t) => t.root === c2 });
    const impl2 = latest(h.store, c2, 'implement');
    assert.notEqual(impl2.id, impl1.id);
    assert.equal(impl2.carry_snapshot, true);
    assert.equal(impl1.carry_snapshot, false);
  });

  it('cancelled: those unintegrated card pipelines are cancelled, their running workers stopped', async () => {
    const { spec, c2, c3 } = await untilAccept();
    const t3 = latest(h.store, c3, 'tests');
    await acceptWith(spec, { kept: [c2], cancelled: [c3] });
    assert.equal(h.store.pipelines.get(c3)?.state, 'cancelled');
    assert.equal(state(h.store, c3), 'cancelled');
    assert.equal(state(h.store, t3.id), 'cancelled');
    assert.ok(h.ports.stopped().some((s) => s.task === t3.id && s.why === 'cancel'));
    assert.equal(h.store.pipelines.get(spec)?.state, 'open');
    assert.equal(h.store.pipelines.get(c2)?.state, 'open');
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'running', 'card 2 still holds the join');
  });

  it('cancelled: a card depending on a cancelled card is cancelled with it (dep-failed, G20), and the join counts it closed', async () => {
    const { spec, c2, c3, c4 } = await untilAccept({ dependent: true });
    assert.ok(c4 !== undefined);
    const f4 = one(h.store, c4, 'facts');
    assert.deepEqual(h.store.tasks.deps(f4.id), [c3]);
    await acceptWith(spec, { kept: [c2], cancelled: [c3] });
    h.engine.promote();
    assert.equal(state(h.store, f4.id), 'cancelled');
    assert.equal(h.store.pipelines.get(c4)?.state, 'cancelled');
    assert.deepEqual(h.store.escalations.open().filter((e) => h.store.tasks.get(e.task)?.root === c4), []);
    await drain(h, {}, { defaults: true, only: (t) => t.root === c2 });
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'done', 'cards 3 and 4 cancelled, 1 and 2 closed');
    assert.equal(one(h.store, spec, 'land').state, 'ready');
  });

  it('added: new child pipelines under the same spec, with deps on existing and on earlier added cards, holding the join', async () => {
    const { spec, c1, c2, c3 } = await untilAccept();
    await acceptWith(spec, {
      kept: [c2, c3],
      added: [{ card: [group('card-4')], deps: [c2] }, { card: [group('card-5')], after: [0] }],
    });
    const kids = h.store.tasks.children(spec);
    assert.equal(kids.length, 5);
    const byCard = (c: string): TaskId => kids.find((k) => JSON.stringify(h.ports.artifact(k, 'card')) === JSON.stringify([group(c)])) as TaskId;
    const c4 = byCard('card-4');
    const c5 = byCard('card-5');
    assert.ok(c4 !== undefined && c5 !== undefined && ![c1, c2, c3].includes(c4));
    for (const k of [c4, c5]) {
      const p = h.store.pipelines.get(k);
      assert.ok(p);
      assert.equal(p.template, 'software-like');
      assert.equal(p.account, 'owner');
      assert.equal(p.state, 'open');
      const parent = row(h.store, p.parent_task as TaskId);
      assert.equal(parent.root, spec);
      assert.equal(parent.node, 'spawn-cards');
      assert.equal(row(h.store, k).project, row(h.store, spec).project);
    }
    const f4 = one(h.store, c4, 'facts');
    const f5 = one(h.store, c5, 'facts');
    assert.deepEqual(h.store.tasks.deps(f4.id), [c2]);
    assert.deepEqual(h.store.tasks.deps(f5.id), [c4], 'an added card can depend on another added card');
    const ready = h.engine.promote();
    assert.ok(!ready.includes(f4.id) && !ready.includes(f5.id));

    // Cards 2 and 3 close; the added cards still hold the join; then they close too.
    await h.engine.handle(handoff(latest(h.store, c3, 'tests').id, 'done'));
    await drain(h, {}, { defaults: true, only: (t) => t.root === c2 || t.root === c3 });
    assert.equal(h.store.pipelines.get(c2)?.state, 'closed');
    assert.equal(h.store.pipelines.get(c3)?.state, 'closed');
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'running');
    await drain(h, {}, { defaults: true, only: (t) => t.root === c4 || t.root === c5 });
    h.engine.promote();
    assert.equal(one(h.store, spec, 'join-cards').state, 'done');
    assert.equal(one(h.store, spec, 'land').state, 'ready');
  });

  it('integrated pipelines are never cancelled or revised by a delta: refused whole, the round still open', async () => {
    const { spec, c1, c2, c3 } = await untilAccept();
    const before = [snapshot(c2), snapshot(c3)];
    const stops = h.ports.stopped().length;
    // 3h: the laid delta is refused at the effect (an escalation on the decompose, G483), nothing applied.
    await acceptWith(spec, { kept: [c2], cancelled: [c3, c1] });
    assert.equal(h.store.pipelines.get(c3)?.state, 'open', 'the laid delta is refused');
    await assert.rejects(applyDelta(spec, { kept: [c2], cancelled: [c3, c1] }),
      (err: Error) => typeof err.message === 'string' && err.message.length > 0);
    await assert.rejects(applyDelta(spec, { revised: [{ root: c1, card: [group('card-1 v2')] }] }));
    assert.equal(h.store.pipelines.get(c1)?.state, 'closed');
    assert.equal(h.store.pipelines.get(c3)?.state, 'open', 'nothing of a refused delta is applied');
    assert.deepEqual([snapshot(c2), snapshot(c3)], before);
    assert.equal(h.ports.stopped().length, stops);
    assert.deepEqual(h.ports.of('snapshotAndReset'), []);
    await applyDelta(spec, { kept: [c2], cancelled: [c3] });
    assert.equal(h.store.pipelines.get(c3)?.state, 'cancelled', 'a refused delta does not spend the round');
  });
});

describe('dep-failed in a spec (G20): /fleet cancel of a card another depends on', () => {
  it('the dependent card is cancelled with it; the join counts both closed and the spec walks on', async () => {
    const { specRoot, cards: [c1, c2, c3] } = await specWithCards(h, ['card-1', { card: 'card-2', deps: [0] }, 'card-3']);
    assert.ok(c1 !== undefined && c2 !== undefined && c3 !== undefined);
    const f2 = one(h.store, c2, 'facts');
    await h.engine.handle({ kind: 'cancel', task: c1 });
    h.engine.promote();
    assert.equal(state(h.store, f2.id), 'cancelled');
    assert.equal(h.store.pipelines.get(c2)?.state, 'cancelled');
    assert.deepEqual(h.store.escalations.open(), []);
    await drain(h, {}, { defaults: true, only: (t) => t.root === c3 });
    h.engine.promote();
    assert.equal(one(h.store, specRoot, 'join-cards').state, 'done');
    assert.equal(one(h.store, specRoot, 'land').state, 'ready');
  });
});

/** G81: a QA round's decompose answer: its delta (adding one card) laid as its delta.json, then the handoff. */
const fix = (name: string): Answer => ({ event: (t) => {
  h.ports.setArtifact(t.id, 'delta', delta({ added: [{ card: [group(name)] }] }));
  return handoff(t.id, 'done');
} });

describe('QA rounds (§4 Land and QA, Escalation defaults)', () => {
  const defects = (...d: string[]) => ({ outcome: 'done', artifacts: { 'defects[]': d.map((x) => ({ description: x, citations: [group(x)] })) } }) as const;
  const ci = { external: 'success' } as const;

  async function runSpec(qa: ReturnType<typeof defects>[], decompose: Answer[] = [{ outcome: 'done' }, fix('fix-1'), fix('fix-2')]): Promise<TaskId> {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci, ci, ci, ci], qa, decompose },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    return spec;
  }
  const cardsOf = (spec: TaskId): PipelineRow[] => h.store.tasks.children(spec)
    .map((k) => h.store.pipelines.get(k) as PipelineRow).filter((p) => p.template === 'software-like');

  it('defects re-enter the spec at decompose, counting rounds.qa; a clean QA run goes on to merge approval', async () => {
    const spec = await runSpec([defects('crash on empty input'), defects()]);
    assert.equal(h.store.pipelines.get(spec)?.rounds.qa, 1);
    assert.equal(instances(h.store, spec, 'decompose').length, 2);
    // G81: the re-entry's delta adds one card under the existing card spawn; the first card set is not spawned again.
    assert.equal(instances(h.store, spec, 'spawn-cards').length, 1, 'no second card spawn');
    assert.equal(cardsOf(spec).length, 2, 'the first card and the one added card');
    assert.equal(instances(h.store, spec, 'join-cards').length, 2, 'the added card held a new join');
    assert.equal(instances(h.store, spec, 'land').length, 2);
    assert.equal(instances(h.store, spec, 'spawn-qa').length, 2);
    const firstJoinQa = instances(h.store, spec, 'join-qa')[0] as TaskRow;
    assert.ok(latest(h.store, spec, 'decompose').seq > firstJoinQa.seq, 're-entered after the first QA');
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
  });

  it('G81: hasDefects reads the latest holder: an older non-empty list and a newer [] do not re-enter', async () => {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [{ hold: true }] }, { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoot = h.store.tasks.children(spec).find((k) => h.store.pipelines.get(k)?.template === 'qa-like') as TaskId;
    const held = latest(h.store, qaRoot, 'qa');
    const older = h.store.tasks.insert({ template: 'qa-like', node: 'qa', fn: 'produce', root: qaRoot, seq: held.seq - 1, state: 'done',
      out_artifacts: ['defects[]'], performer: { kind: 'agent', type: 'reviewer' }, agent_type: 'reviewer', max_attempts: 2,
      budget_active_ms: 1, created_by: 'test' } as never);
    h.ports.setArtifact(older, 'defects[]', [{ description: 'old', citations: [group('old')] }]);
    h.ports.setArtifact(held.id, 'defects[]', []);
    await h.engine.handle(handoff(held.id, 'done'));
    h.engine.promote();
    await drain(h, {}, { defaults: true, only: (t) => t.node !== '@escalation' });
    assert.equal(h.store.pipelines.get(spec)?.rounds.qa, 0, 'no re-entry');
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
  });

  it('G81: a clean triage\'s defects.json [] releases plainly: no re-entry, no revision round', async () => {
    const spec = await runSpec([defects()]);
    assert.equal(h.store.pipelines.get(spec)?.rounds.qa, 0);
    assert.equal(instances(h.store, spec, 'decompose').length, 1);
    assert.equal((row(h.store, spec).notes as { revision?: unknown } | null)?.revision, undefined);
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
  });

  it('G81: the QA re-entry is a revision round naming the QA pipelines that found defects; its delta is applied', async () => {
    // Round 1's two QA runs: one finds a defect, one none; the re-entry's decompose waits (held) for its first turn.
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci, ci], qa: [defects('d1'), defects()],
      land: [{ ok: true, artifacts: { 'qa-runs[]': [{ input: 'run-a' }, { input: 'run-b' }] } }],
      decompose: [{ outcome: 'done' }, { hold: true }] }, { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoots = h.store.tasks.children(spec).filter((k) => h.store.pipelines.get(k)?.template === 'qa-like');
    const found = qaRoots.filter((k) => Array.isArray(h.ports.artifact(latest(h.store, k, 'qa').id, 'defects[]'))
      && (h.ports.artifact(latest(h.store, k, 'qa').id, 'defects[]') as unknown[]).length > 0);
    assert.equal(found.length, 1);
    const rev = (row(h.store, spec).notes as { revision?: { phase: string; qa?: TaskId[] } }).revision;
    assert.deepEqual(rev, { phase: 'cards', carry_snapshot: false, qa: found, defects: [{ label: 'D1', qa: found[0], description: 'd1' }] });
    const before = cardsOf(spec).map((p) => p.root);
    const dec = latest(h.store, spec, 'decompose');
    assert.equal(dec.state, 'running');
    h.ports.setArtifact(dec.id, 'delta', delta({ kept: before, added: [{ card: [group('fix-d1')], deps: [before[0] as TaskId] }] }));
    await h.engine.handle(handoff(dec.id, 'done'));
    await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
    assert.equal((row(h.store, spec).notes as { revision?: { phase: string } }).revision?.phase, 'spent');
    assert.equal(instances(h.store, spec, 'spawn-cards').length, 1, 'no second card spawn');
    assert.deepEqual(cardsOf(spec).map((p) => p.root).filter((r) => !before.includes(r)).length, 1, 'exactly the added card');
    h.engine.promote();
    assert.equal(latest(h.store, spec, 'join-cards').state, 'running', 'a new join waits for the added card');
    const added = cardsOf(spec).find((p) => !before.includes(p.root)) as PipelineRow;
    assert.equal(h.store.pipelines.get(before[0] as TaskId)?.state, 'closed', 'its dep is an integrated card');
    assert.ok(nodesOf(h.store, added.root).some((t) => t.state === 'ready'), 'the added card, depending on an integrated card, starts');
  });

  it('G81: a qa task that wrote no defects list (its handoff citations only) does not re-enter; the gate refuses that handoff', async () => {
    const viaHandoff: Answer = { event: (t) => handoff(t.id, 'done', { citations: [group('the QA run report')] }) };
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [viaHandoff] }, { defaults: true, only: (t) => t.node !== '@escalation' });
    assert.equal(h.store.pipelines.get(spec)?.rounds.qa, 0);
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
  });

  it('G81 (owner, 2026-11-15): a requirements change inside an open QA round keeps its `qa`; after re-approval the delta still adds cards', async () => {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [defects('d1')], decompose: [{ outcome: 'done' }, { hold: true }] },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoots = h.store.tasks.children(spec).filter((k) => h.store.pipelines.get(k)?.template === 'qa-like');
    const before = cardsOf(spec).map((p) => p.root);
    await h.engine.handle(handoff(latest(h.store, spec, 'decompose').id, 'blocked'));
    const esc = one(h.store, spec, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    const rev = (): unknown => (row(h.store, spec).notes as { revision?: unknown }).revision;
    const labels = [{ label: 'D1', qa: qaRoots[0], description: 'd1' }];
    assert.deepEqual(rev(), { phase: 'reapproval', carry_snapshot: false, qa: qaRoots, defects: labels });
    h.engine.promote();
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'accept' });
    assert.deepEqual(rev(), { phase: 'cards', carry_snapshot: false, qa: qaRoots, defects: labels }, 'the re-approval keeps the QA record');
    const dec = latest(h.store, spec, 'decompose');
    // Still a QA round: a delta adding nothing is refused, one adding a card is applied.
    h.ports.setArtifact(dec.id, 'delta', delta({ kept: before, added: [{ card: [group('fix-d1')] }] }));
    await step(h, dec.id, { event: (t) => handoff(t.id, 'done') });
    await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
    assert.equal((rev() as { phase: string }).phase, 'spent');
    assert.equal(cardsOf(spec).length, before.length + 1);
    assert.equal(instances(h.store, spec, 'spawn-cards').length, 1);
  });

  /** G81: a spec whose QA round 1 kept a defect; the re-entry decompose hands off blocked; its escalation's judge rung runs. */
  async function qaRoundEscalated(): Promise<{ spec: TaskId; dec: TaskRow; qaRoots: TaskId[]; judgeRung: TaskRow }> {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [defects('d1')], decompose: [{ outcome: 'done' }, { hold: true }] },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoots = h.store.tasks.children(spec).filter((k) => h.store.pipelines.get(k)?.template === 'qa-like');
    const dec = latest(h.store, spec, 'decompose');
    await h.engine.handle(handoff(dec.id, 'blocked', { summary: 'the defect is already fixed by card 1' }));
    const judgeRung = latest(h.store, spec, '@escalation');
    await run(h, judgeRung.id);
    return { spec, dec, qaRoots, judgeRung };
  }

  /** The spec released to merge approval by a dismissal: the round spent, `qa` cleared, the dismissal recorded. */
  function assertDismissed(spec: TaskId, dec: TaskRow, qaRoots: TaskId[], by: string, rung: string, reason: string): void {
    const notes = row(h.store, spec).notes as { revision?: unknown; qa_dismissals?: unknown[] };
    assert.deepEqual(notes.revision, { phase: 'spent', carry_snapshot: false });
    assert.equal(notes.qa_dismissals?.length, 1);
    assert.deepEqual({ ...(notes.qa_dismissals?.[0] as object), escalation: undefined }, { qa: qaRoots, by, rung, reason, escalation: undefined });
    assert.equal(state(h.store, dec.id), 'cancelled', 'the escalated decompose is superseded');
    h.engine.promote();
    const open = nodesOf(h.store, spec).filter((t) => !['done', 'cancelled', 'failed'].includes(t.state));
    assert.deepEqual(open.map((t) => [t.node, t.state]), [['merge-approval', 'needs-approval']], 'only the merge approval is open');
    assert.ok(h.store.escalations.open().every((e) => h.store.tasks.get(e.task)?.root !== spec), 'no open escalation is left');
    assert.equal(cardsOf(spec).length, 1, 'no card added');
  }

  it('G81 (owner, 2026-11-15): Fable dismisses the kept defects; the spec goes to merge approval', async () => {
    const { spec, dec, qaRoots, judgeRung } = await qaRoundEscalated();
    // The judge rung may not dismiss (the gate denies it in-turn; the engine refuses it too): it escalates.
    await assert.rejects(h.engine.handle(verdict(judgeRung.id, 'dismiss-defects', { notes: 'fixed' })), /only Fable or the person/);
    await h.engine.handle(verdict(judgeRung.id, 'escalate', { notes: 'the defect looks fixed; Fable to decide' }));
    const fableRung = latest(h.store, spec, '@escalation');
    assert.notEqual(fableRung.id, judgeRung.id);
    await run(h, fableRung.id);
    await assert.rejects(h.engine.handle(verdict(fableRung.id, 'dismiss-defects', { notes: '' })), /needs its reason/);
    await h.engine.handle(verdict(fableRung.id, 'dismiss-defects', { notes: 'card 1 already fixed it' }));
    assertDismissed(spec, dec, qaRoots, 'fable', 'fable', 'card 1 already fixed it');
  });

  it('G81: the person dismisses the kept defects at the user rung', async () => {
    const { spec, dec, qaRoots, judgeRung } = await qaRoundEscalated();
    await h.engine.handle(verdict(judgeRung.id, 'escalate', { notes: 'a call for the person', user_only: true }));
    const userRung = latest(h.store, spec, '@escalation');
    h.engine.promote();
    assert.equal(state(h.store, userRung.id), 'needs-approval');
    await h.engine.handle({ kind: 'user-check', task: userRung.id, decision: 'dismiss-defects', notes: 'not a real defect', by: 'owner' } as never);
    assertDismissed(spec, dec, qaRoots, 'owner', 'user', 'not a real defect');
    // A template user check (the merge approval) is never a dismissal.
    await assert.rejects(h.engine.handle({ kind: 'user-check', task: one(h.store, spec, 'merge-approval').id, decision: 'dismiss-defects',
      notes: 'x', by: 'owner' } as never), /only an escalation rung/);
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
  });

  it('G81: a dismissal outside a QA round is refused, nothing changing', async () => {
    const { cards: [c1] } = await specWithCards(h, ['card-1']);
    await drain(h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c1 && t.node !== '@escalation' });
    const esc = one(h.store, c1 as TaskId, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(verdict(esc.id, 'escalate', { notes: 'up' }));
    const fable = latest(h.store, c1 as TaskId, '@escalation');
    await run(h, fable.id);
    await assert.rejects(h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'x' })), /not in an open QA defect round/);
    assert.equal(state(h.store, fable.id), 'running', 'nothing changed');
  });

  // ---- per-defect dismissal (owner, 2026-11-15; spec 274) ----

  type Rev = { phase: string; defects?: { label: string; qa: TaskId; description: string }[]; dismissed?: { label: string; by: string; reason: string }[] };
  const revOf = (spec: TaskId): Rev => (row(h.store, spec).notes as { revision: Rev }).revision;
  const dismissalsOf = (spec: TaskId): Record<string, unknown>[] => (row(h.store, spec).notes as { qa_dismissals?: Record<string, unknown>[] }).qa_dismissals ?? [];

  /** QA keeps two defects in one run; the re-entry decompose is held running. */
  async function twoDefects(): Promise<{ spec: TaskId; qaRoot: TaskId; before: TaskId[]; dec: TaskRow }> {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [defects('dates off by one', 'flaky clock test')], decompose: [{ outcome: 'done' }, { hold: true }] },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoot = h.store.tasks.children(spec).find((k) => h.store.pipelines.get(k)?.template === 'qa-like') as TaskId;
    return { spec, qaRoot, before: cardsOf(spec).map((p) => p.root), dec: latest(h.store, spec, 'decompose') };
  }

  it('spec 274 replayed: D1 and D2 kept, the delta covers D1, check-cards escalates, Fable dismisses D2 only; check-cards is retried, accepts, and D1\'s card spawns', async () => {
    const { spec, qaRoot, before, dec } = await twoDefects();
    assert.deepEqual(revOf(spec).defects, [{ label: 'D1', qa: qaRoot, description: 'dates off by one' }, { label: 'D2', qa: qaRoot, description: 'flaky clock test' }]);
    h.ports.setArtifact(dec.id, 'delta', delta({ kept: before, added: [{ card: [group('fix-dates')] }] }));
    await h.engine.handle(handoff(dec.id, 'done'));
    const checkCards = latest(h.store, spec, 'check-cards');
    await step(h, checkCards.id, { decision: 'escalate', notes: 'D2 has no card' });
    const fable = latest(h.store, spec, '@escalation');
    await run(h, fable.id);
    await assert.rejects(h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'x', defects: ['D7'] })), /D7 is not a kept defect/);
    await h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'the clock test is flaky, not the code', defects: ['D2'] }));
    // The round stays open with D2 marked; the escalated check-cards is retried, as the rung's accept would.
    assert.equal(revOf(spec).phase, 'cards');
    assert.deepEqual(revOf(spec).dismissed, [{ label: 'D2', by: 'fable', reason: 'the clock test is flaky, not the code' }]);
    assert.equal(state(h.store, checkCards.id), 'queued');
    assert.deepEqual(dismissalsOf(spec).map((x) => ({ ...x, escalation: undefined })), [{ qa: [qaRoot], by: 'fable', rung: 'fable',
      reason: 'the clock test is flaky, not the code', escalation: undefined, defects: [{ label: 'D2', qa: qaRoot, description: 'flaky clock test' }] }]);
    assert.ok(h.store.escalations.open().every((e) => h.store.tasks.get(e.task)?.root !== spec), 'the escalation is resolved');
    await step(h, checkCards.id, { decision: 'accept' });
    assert.equal(revOf(spec).phase, 'spent');
    assert.equal(cardsOf(spec).length, before.length + 1, 'D1\'s card spawned');
  });

  it('per-defect dismissal: one by one; an empty delta is still refused while D1 is undismissed; dismissing the last one releases to merge approval', async () => {
    const { spec, before, dec } = await twoDefects();
    await h.engine.handle(handoff(dec.id, 'blocked', { summary: 'D2 is not real' }));
    const judge = latest(h.store, spec, '@escalation');
    await run(h, judge.id);
    await h.engine.handle(verdict(judge.id, 'escalate', { notes: 'a call for the person', user_only: true }));
    const user = latest(h.store, spec, '@escalation');
    h.engine.promote();
    await h.engine.handle({ kind: 'user-check', task: user.id, decision: 'dismiss-defects', notes: 'not real', by: 'owner', defects: ['D2'] } as never);
    assert.equal(state(h.store, dec.id), 'queued', 'the escalated decompose is retried');
    // Its delta adds nothing while D1 stands: refused at the effect (escalated), the round left open.
    h.ports.setArtifact(dec.id, 'delta', delta({ kept: before }));
    await step(h, dec.id, { outcome: 'done' });
    await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
    assert.equal(revOf(spec).phase, 'delta');
    const refusedRung = latest(h.store, spec, '@escalation');
    await run(h, refusedRung.id);
    await h.engine.handle(verdict(refusedRung.id, 'escalate', { notes: 'up' }));
    const fable = latest(h.store, spec, '@escalation');
    await run(h, fable.id);
    await assert.rejects(h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'x', defects: ['D2'] })), /D2 is already dismissed/);
    // D1 is the last undismissed one: the labels cover the rest, so this is the dismissal of all of them.
    await h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'card 1 fixed it', defects: ['D1'] }));
    assert.deepEqual(revOf(spec), { phase: 'spent', carry_snapshot: false });
    assert.deepEqual(dismissalsOf(spec).map((x) => (x.defects as { label: string }[]).map((d) => d.label)), [['D2'], ['D1']]);
    h.engine.promote();
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
    assert.equal(cardsOf(spec).length, before.length, 'no card added');
  });

  it('per-defect dismissal: one list naming every kept defect is the dismissal of all: merge approval', async () => {
    const { spec, before, dec } = await twoDefects();
    await h.engine.handle(handoff(dec.id, 'blocked'));
    const judge = latest(h.store, spec, '@escalation');
    await run(h, judge.id);
    await h.engine.handle(verdict(judge.id, 'escalate', { notes: 'up' }));
    const fable = latest(h.store, spec, '@escalation');
    await run(h, fable.id);
    await h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'both fixed', defects: ['D1', 'D2'] }));
    assert.deepEqual(revOf(spec), { phase: 'spent', carry_snapshot: false });
    assert.deepEqual((dismissalsOf(spec)[0]!.defects as { label: string }[]).map((d) => d.label), ['D1', 'D2']);
    h.engine.promote();
    assert.equal(one(h.store, spec, 'merge-approval').state, 'needs-approval');
    assert.equal(cardsOf(spec).length, before.length);
  });

  it('per-defect dismissal: a requirements change carries the labels and dismissals', async () => {
    const { spec, dec, qaRoot } = await twoDefects();
    await h.engine.handle(handoff(dec.id, 'blocked'));
    const judge = latest(h.store, spec, '@escalation');
    await run(h, judge.id);
    await h.engine.handle(verdict(judge.id, 'escalate', { notes: 'up' }));
    const fable = latest(h.store, spec, '@escalation');
    await run(h, fable.id);
    await h.engine.handle(verdict(fable.id, 'dismiss-defects', { notes: 'D1 dup', defects: ['D1'] }));
    await step(h, dec.id, { outcome: 'blocked' });
    const again = latest(h.store, spec, '@escalation');
    await run(h, again.id);
    await h.engine.handle(reqsChange(again.id, [group('spec v2')]));
    assert.deepEqual(revOf(spec), { phase: 'reapproval', carry_snapshot: false, qa: [qaRoot],
      defects: [{ label: 'D1', qa: qaRoot, description: 'dates off by one' }, { label: 'D2', qa: qaRoot, description: 'flaky clock test' }],
      dismissed: [{ label: 'D1', by: 'fable', reason: 'D1 dup' }] });
  });

  it('G81: a QA round\'s delta that adds no card is refused (escalated), the round left open', async () => {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [defects('d1')], decompose: [{ outcome: 'done' }, { hold: true }] },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    const before = cardsOf(spec).map((p) => p.root);
    const dec = latest(h.store, spec, 'decompose');
    h.ports.setArtifact(dec.id, 'delta', delta({ kept: before }));
    await h.engine.handle(handoff(dec.id, 'done'));
    await step(h, latest(h.store, spec, 'check-cards').id, { decision: 'accept' });
    assert.equal((row(h.store, spec).notes as { revision?: { phase: string } }).revision?.phase, 'delta', 'not spent');
    assert.deepEqual(cardsOf(spec).map((p) => p.root), before);
    assert.ok(h.store.escalations.open().some((e) => h.store.tasks.get(e.task)?.root === spec), 'the refusal escalates');
  });

  it('a requirements change after QA: added cards are card pipelines, QA pipelines untouched, land again only after a new join', async () => {
    const spec = await runSpec([defects('d1'), defects('d2'), defects('d3')]);
    const joinQa = latest(h.store, spec, 'join-qa');
    assert.equal(joinQa.state, 'escalated');
    const qaOf = (): [TaskId, string | undefined][] => h.store.tasks.children(spec)
      .filter((k) => h.store.pipelines.get(k)?.template === 'qa-like').map((k) => [k, h.store.pipelines.get(k)?.state]);
    const qaBefore = qaOf();
    assert.equal(qaBefore.length, 3);
    assert.deepEqual(qaBefore.map(([, s]) => s), ['closed', 'closed', 'closed'], 'no QA pipeline is open (0d: nothing to cancel)');
    const esc = one(h.store, spec, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(reqsChange(esc.id, [group('spec v3')]));
    assert.equal(state(h.store, joinQa.id), 'cancelled', 'a spec node escalated: superseded');
    assert.deepEqual((row(h.store, spec).notes as { revision?: unknown }).revision, { phase: 'reapproval', carry_snapshot: false },
      'G81: a spent QA round\'s `qa` is not carried into the requirements change');
    h.engine.promote();
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'accept' });
    await step(h, latest(h.store, spec, 'decompose').id, { outcome: 'done' });
    const lands = instances(h.store, spec, 'land').length;
    const spawns = instances(h.store, spec, 'spawn-cards').length;
    // 3h: a laid delta keeping a QA pipeline is refused at the effect (not a card of the spec); nothing changes.
    await acceptWith(spec, { kept: [qaBefore[0]?.[0] as TaskId] });
    assert.deepEqual(qaOf(), qaBefore);
    assert.equal(instances(h.store, spec, 'spawn-cards').length, spawns);
    await applyDelta(spec, { added: [{ card: [group('card-x')] }] });

    const cx = h.store.tasks.children(spec)
      .find((k) => JSON.stringify(h.ports.artifact(k, 'card')) === JSON.stringify([group('card-x')]));
    assert.ok(cx !== undefined);
    const p = h.store.pipelines.get(cx);
    assert.equal(p?.template, 'software-like');
    assert.equal(row(h.store, p?.parent_task as TaskId).node, 'spawn-cards');
    assert.equal(instances(h.store, spec, 'spawn-cards').length, spawns, 'under the existing card spawn');
    assert.deepEqual(qaOf(), qaBefore, 'QA pipelines untouched');

    h.engine.promote();
    assert.equal(latest(h.store, spec, 'join-cards').state, 'running', 'a new join waits for the added card');
    assert.equal(instances(h.store, spec, 'land').length, lands, 'no land before it');
    await drain(h, {}, { defaults: true, only: (t) => t.root === cx });
    h.engine.promote();
    assert.equal(latest(h.store, spec, 'join-cards').state, 'done');
    assert.equal(instances(h.store, spec, 'land').length, lands + 1);
    assert.equal(latest(h.store, spec, 'land').state, 'ready');
  });

  it('owner, 2026-11-15: a retry at the QA limit grants one more QA round; the next exhaustion escalates again', async () => {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    const script = { approve: [{ user: 'accept' as const }], ci: [ci, ci, ci, ci], qa: [defects('d1'), defects('d2'), defects('d3'), defects('d4')],
      decompose: [{ outcome: 'done' } as Answer, fix('fix-1'), fix('fix-2'), fix('fix-3')] };
    await drain(h, script, { defaults: true, only: (t) => t.node !== '@escalation' });
    const joinQa = latest(h.store, spec, 'join-qa');
    assert.equal(joinQa.state, 'escalated');
    const [esc] = h.store.escalations.open(joinQa.id);
    const judgeRung = latest(h.store, spec, '@escalation');
    await run(h, judgeRung.id);
    await h.engine.handle(verdict(judgeRung.id, 'accept', { notes: 'one more QA round' }));
    assert.equal(h.store.pipelines.get(spec)?.round_limits.qa, 3);
    assert.deepEqual((row(h.store, spec).notes as { round_grants?: unknown }).round_grants, [{ round: 'qa', by: 'judge', escalation: esc!.id }]);
    await drain(h, script, { defaults: true, only: (t) => t.node !== '@escalation' });
    assert.equal(h.store.pipelines.get(spec)?.rounds.qa, 3, 'the third QA round ran');
    assert.equal(instances(h.store, spec, 'decompose').length, 4);
    const again = latest(h.store, spec, 'join-qa');
    assert.equal(again.state, 'escalated', 'the fourth QA with defects escalates again');
    assert.equal((h.store.escalations.open(again.id)[0]?.trigger as { limit?: number }).limit, 3);
  });

  it('the third QA round with limit 2 escalates instead of re-entering', async () => {
    const spec = await runSpec([defects('d1'), defects('d2'), defects('d3')]);
    assert.equal(h.store.pipelines.get(spec)?.round_limits.qa, 2);
    assert.equal(h.store.pipelines.get(spec)?.rounds.qa, 2);
    assert.equal(instances(h.store, spec, 'decompose').length, 3, 'no fourth decompose');
    assert.deepEqual(instances(h.store, spec, 'merge-approval'), []);
    assert.equal(h.store.pipelines.get(spec)?.state, 'open');
    const rows = h.store.escalations.open().filter((e) => h.store.tasks.get(e.task)?.root === spec);
    assert.equal(rows.length, 1);
    assert.equal((rows[0]?.trigger as { kind?: string } | null)?.kind, 'rounds');
    assert.match(JSON.stringify(rows[0]?.trigger), /qa/);
  });
});

describe('0d: a delta after QA cancels the stale QA pipeline (G35 open note, §4 Revisions)', () => {
  const ci = { external: 'success' } as const;
  const isQa = (k: TaskId): boolean => h.store.pipelines.get(k)?.template === 'qa-like';

  /**
   * A spec walked through land and spawn-qa; its one QA pipeline's qa task hands off blocked; the
   * judge rung's requirements change requeues it; re-approval, decompose and check-cards accept. Returns
   * the spec, the QA pipeline and its qa task (queued, or held running with `running`).
   */
  async function reqsChangeFromQa(o: { running: boolean; delta: (spec: TaskId) => Partial<CardDelta> }): Promise<{ spec: TaskId; qaRoot: TaskId; qaTask: TaskRow }> {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci], qa: [{ outcome: 'blocked' }] },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoots = h.store.tasks.children(spec).filter(isQa);
    assert.equal(qaRoots.length, 1, 'one QA pipeline');
    const qaRoot = qaRoots[0] as TaskId;
    const blocked = latest(h.store, qaRoot, 'qa');
    assert.equal(blocked.state, 'escalated');
    assert.equal(latest(h.store, spec, 'join-qa').state, 'running', 'join-qa waits on the QA pipeline');
    const esc = one(h.store, qaRoot, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    assert.equal(state(h.store, blocked.id), 'queued', 'the requirements change requeues the qa task');
    assert.equal(h.store.pipelines.get(qaRoot)?.waiting_reapproval, false, 'a QA pipeline is not paused');
    h.engine.promote();
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'accept' });
    await step(h, latest(h.store, spec, 'decompose').id, { outcome: 'done' });
    if (o.running) await run(h, blocked.id);
    const qaTask = row(h.store, blocked.id);   // as it was when the delta came
    assert.equal(h.store.pipelines.get(qaRoot)?.state, 'open');
    await acceptWith(spec, o.delta(spec));    // 3h: laid, delivered within the accept
    return { spec, qaRoot, qaTask };
  }

  const ADD_X = (): Partial<CardDelta> => ({ added: [{ card: [group('card-x')] }] });

  function addedCard(spec: TaskId): TaskId {
    const cx = h.store.tasks.children(spec)
      .find((k) => JSON.stringify(h.ports.artifact(k, 'card')) === JSON.stringify([group('card-x')]));
    assert.ok(cx !== undefined, 'the added card exists');
    return cx;
  }

  it('a running qa task: the QA pipeline is cancelled, its worker stopped superseded; the spec stays open', async () => {
    const { spec, qaRoot, qaTask } = await reqsChangeFromQa({ running: true, delta: ADD_X });
    assert.equal(qaTask.state, 'running');
    const stopsBefore = 0;   // the delta is applied within reqsChangeFromQa (3h)
    const cx = addedCard(spec);

    assert.equal(h.store.pipelines.get(qaRoot)?.state, 'cancelled', 'the stale QA pipeline is cancelled');
    assert.equal(state(h.store, qaTask.id), 'cancelled');
    assert.notEqual(instances(h.store, spec, 'join-qa')[0]?.state, 'running', 'the old join-qa is not left running');
    assert.deepEqual(openNodes(h.store, qaRoot), [], 'nothing of the QA pipeline is left open');
    assert.ok(h.ports.stopped().slice(stopsBefore).some((s) => s.task === qaTask.id && s.why === 'superseded'),
      'the running qa worker is stopped, superseded');
    assertAttemptEnded(h, qaTask.id, 'cancelled');

    assert.equal(h.store.pipelines.get(spec)?.state, 'open', 'the spec is not closed by the QA cancel (G34 b)');
    h.engine.promote();
    assert.equal(latest(h.store, spec, 'join-cards').state, 'running', 'the added card holds a new join');
    await drain(h, {}, { defaults: true, only: (t) => t.root === cx });
    h.engine.promote();
    assert.equal(latest(h.store, spec, 'join-cards').state, 'done');
    assert.equal(latest(h.store, spec, 'land').state, 'ready', 'land runs again after the new join');
    assert.equal(h.store.pipelines.get(qaRoot)?.state, 'cancelled', 'and the old QA pipeline stays cancelled');
  });

  it('a queued qa task: the QA pipeline is cancelled with no stopTask for it', async () => {
    const { spec, qaRoot, qaTask } = await reqsChangeFromQa({ running: false, delta: ADD_X });
    assert.ok(['queued', 'ready'].includes(qaTask.state), `qa task is ${qaTask.state}`);
    addedCard(spec);
    assert.equal(h.store.pipelines.get(qaRoot)?.state, 'cancelled');
    assert.equal(state(h.store, qaTask.id), 'cancelled');
    assert.ok(!h.ports.stopped().some((s) => s.task === qaTask.id), 'no worker to stop');
    assert.equal(h.store.pipelines.get(spec)?.state, 'open');
    h.engine.promote();
    assert.equal(h.store.tasks.ready().some((t) => t.id === qaTask.id), false, 'the stale qa task never becomes ready');
  });

  it('a delta that adds nothing (kept only): the QA pipeline stays open, its qa task becomes ready, the spec stays open', async () => {
    let cards: TaskId[] = [];
    let stopsBefore = -1;
    const { spec, qaRoot, qaTask } = await reqsChangeFromQa({ running: false, delta: (sp) => {
      cards = h.store.tasks.children(sp).filter((k) => !isQa(k));
      stopsBefore = h.ports.stopped().length;
      return { kept: cards };
    } });
    assert.ok(cards.length > 0, 'the spec has card pipelines');
    h.engine.promote();
    assert.equal(h.store.pipelines.get(qaRoot)?.state, 'open', 'nothing cancels the QA pipeline');
    assert.equal(state(h.store, qaTask.id), 'ready', 'the requeued qa task becomes ready');
    assert.ok(h.store.tasks.ready().some((t) => t.id === qaTask.id));
    assert.deepEqual(h.ports.stopped().slice(stopsBefore), [], 'no worker stopped');
    assert.equal(h.store.pipelines.get(spec)?.state, 'open');
    assert.equal(instances(h.store, spec, 'join-cards').every((t) => t.state !== 'running'), true, 'no new join');
  });

  it('QA pipelines of earlier rounds (closed) are untouched; only the open one is cancelled', async () => {
    const defects = (...d: string[]) => ({ outcome: 'done', artifacts: { 'defects[]': d.map((x) => ({ description: x, citations: [group(x)] })) } }) as const;
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    // Round 1's QA finds a defect (closed, re-enter); round 2's qa task blocks.
    await drain(h, { approve: [{ user: 'accept' }], ci: [ci, ci], qa: [defects('d1'), { outcome: 'blocked' }], decompose: [{ outcome: 'done' }, fix('fix-1')] },
      { defaults: true, only: (t) => t.node !== '@escalation' });
    const qaRoots = h.store.tasks.children(spec).filter(isQa);
    assert.equal(qaRoots.length, 2);
    const [oldQa, liveQa] = qaRoots as [TaskId, TaskId];
    assert.equal(h.store.pipelines.get(oldQa)?.state, 'closed');
    assert.equal(h.store.pipelines.get(liveQa)?.state, 'open');
    const oldClosedAt = h.store.pipelines.get(oldQa)?.closed_at;
    const esc = one(h.store, liveQa, '@escalation');
    await run(h, esc.id);
    await h.engine.handle(reqsChange(esc.id, [group('spec v2')]));
    h.engine.promote();
    await answer(h, latest(h.store, spec, 'approve').id, { user: 'accept' });
    await step(h, latest(h.store, spec, 'decompose').id, { outcome: 'done' });
    await acceptWith(spec, ADD_X());
    addedCard(spec);
    assert.equal(h.store.pipelines.get(oldQa)?.state, 'closed', 'an earlier round\'s QA pipeline is untouched');
    assert.equal(h.store.pipelines.get(oldQa)?.closed_at, oldClosedAt);
    assert.equal(h.store.pipelines.get(liveQa)?.state, 'cancelled');
    assert.equal(h.store.pipelines.get(spec)?.state, 'open');
  });
});

describe('G34: spawn and cancel edge cases', () => {
  it('(a) a spawn over an empty list escalates at fleetd (spawn-empty): no children, no join', async () => {
    const spec = h.engine.assign(req({ template: 'spec-like', input: 'requirements' }));
    await step(h, one(h.store, spec, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    await answer(h, one(h.store, spec, 'approve').id, { user: 'accept' });
    await step(h, one(h.store, spec, 'decompose').id, { outcome: 'done', artifacts: { 'cards[]': [] } });
    await step(h, one(h.store, spec, 'check-cards').id, { decision: 'accept' });
    h.engine.promote();
    const sp = one(h.store, spec, 'spawn-cards');
    assert.equal(sp.state, 'escalated');
    assert.equal(trigger(sp).kind, 'spawn-empty');
    assert.deepEqual(h.store.tasks.children(spec), []);
    assert.deepEqual(instances(h.store, spec, 'join-cards'), []);
    assert.equal(h.store.escalations.open(sp.id)[0]?.rung, 'judge');
    assert.deepEqual(one(h.store, spec, '@escalation').performer, { kind: 'judge' });
  });

  it('(b) when every card of a spawn ended cancelled the spec closes cancelled, landing nothing', async () => {
    const { specRoot, cards: [c1, c2] } = await specWithCards(h, ['card-1', 'card-2']);
    assert.ok(c1 !== undefined && c2 !== undefined);
    await h.engine.handle({ kind: 'cancel', task: c1 });
    await h.engine.handle({ kind: 'cancel', task: c2 });
    h.engine.promote();
    assert.equal(h.store.pipelines.get(specRoot)?.state, 'cancelled');
    assert.equal(state(h.store, specRoot), 'cancelled');
    assert.equal(one(h.store, specRoot, 'join-cards').state, 'cancelled');
    assert.deepEqual(instances(h.store, specRoot, 'land'), []);
  });

  it('(b) one card cancelled and one integrated: the spec walks on to land', async () => {
    const { specRoot, cards: [c1, c2] } = await specWithCards(h, ['card-1', 'card-2']);
    assert.ok(c1 !== undefined && c2 !== undefined);
    await h.engine.handle({ kind: 'cancel', task: c1 });
    await drain(h, {}, { defaults: true, only: (t) => t.root === c2 });
    h.engine.promote();
    assert.equal(h.store.pipelines.get(specRoot)?.state, 'open');
    assert.equal(one(h.store, specRoot, 'land').state, 'ready');
  });

  it('(c) cancel stops an assigned worker (claimed, not started)', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const a = one(h.store, root, 'a');
    h.engine.promote();
    h.engine.claim(a.id);
    assert.equal(state(h.store, a.id), 'assigned');
    await h.engine.handle({ kind: 'cancel', task: root });
    assert.equal(state(h.store, a.id), 'cancelled');
    assert.deepEqual(h.ports.stopped(), [{ task: a.id, why: 'cancel' }]);
  });

  it('(c) cancel stops a needs-input worker (its session alive, waiting on an answer)', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'question', task: a.id, question: 'which?', citations: [] });
    assert.equal(state(h.store, a.id), 'needs-input');
    await h.engine.handle({ kind: 'cancel', task: root });
    assert.equal(state(h.store, a.id), 'cancelled');
    assert.ok(h.ports.stopped().some((s) => s.task === a.id && s.why === 'cancel'));
  });

  it('(c) cancel stops a worker parked on a held call (needs-approval) and ends its attempt row', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'parked', task: a.id, ask: 1 });
    assert.equal(state(h.store, a.id), 'needs-approval');
    await h.engine.handle({ kind: 'cancel', task: root });
    assert.equal(state(h.store, a.id), 'cancelled');
    assert.deepEqual(h.ports.stopped(), [{ task: a.id, why: 'cancel' }]);
    assertAttemptEnded(h, a.id, 'cancelled');
  });

  it('(c) cancel closes the cancelled tasks\' records: an escalation resolved, a question withdrawn', async () => {
    const r1 = h.engine.assign(req({ template: 'linear' }));
    const a1 = one(h.store, r1, 'a');
    await run(h, a1.id);
    await h.engine.handle(handoff(a1.id, 'blocked'));
    const r2 = h.engine.assign(req({ template: 'linear' }));
    const a2 = one(h.store, r2, 'a');
    await run(h, a2.id);
    await h.engine.handle({ kind: 'question', task: a2.id, question: 'which?', citations: [] });
    await h.engine.handle({ kind: 'cancel', task: r1 });
    await h.engine.handle({ kind: 'cancel', task: r2 });
    assert.deepEqual(h.store.escalations.open(), []);
    assert.deepEqual(h.store.questions.open(), []);
    assert.equal(state(h.store, one(h.store, r1, '@escalation').id), 'cancelled');
    assert.equal(state(h.store, one(h.store, r2, '@question').id), 'cancelled');
  });

  it('(c) a parked user check is cancelled without a stop', async () => {
    const root = h.engine.assign(req({ template: 'spec-like' }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    const approve = one(h.store, root, 'approve');
    assert.equal(approve.state, 'needs-approval');
    await h.engine.handle({ kind: 'cancel', task: root });
    assert.equal(state(h.store, approve.id), 'cancelled');
    assert.deepEqual(h.ports.stopped(), []);
  });
});
