// Revisions and the card delta (STEP-1-PLAN.md §3 Item 4 "4d", §7 G21, G35; STEP-2-PLAN.md §3 "0d";
// DESIGN.md §4 Revisions, Commits and snapshots, §3 Accounts, §10 fleet_verdict). The rules are pinned in the
// header of test/templates/delta.test.ts. Pure deciders returning Plans over a read-only View.
//
// Records kept on the spec root's `notes` (the root container's): `clarifications` (for the merge
// report), `revision` (the open revision round: its phase and the reqs-change verdict's
// carry_snapshot); on a card root's `notes`: `carry_next` (the carry_snapshot the next instance
// of the implement node takes, consumed by the engine when it creates that node).

import type { TemplateDef } from '../config/types.ts';
import { TERMINAL, type CitationGroup, type Rung, type TaskId } from '../domain.ts';
import type { PipelineRow } from '../store/pipelines.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { CardDelta, EngineEvent } from './engine.ts';
import type { KeptDefect } from './artifacts.ts';
import { closeRung, notesText, recordOf, requeue, retryEscalated, supersedeTask } from './ladder.ts';
import type { NodeCtx } from './plain.ts';
import type { Op, Plan, View } from './plan.ts';
import { revision, type RevisionRecord } from './routing.ts';
import { cardSpawn, successor } from './walk.ts';

export const CARRY_KEY = 'carry_next';
/** D-P7: on a spec approval instance a spec-change made: the requirements are kept, so it is accepted at entry. */
export const REQUIREMENTS_KEPT = 'requirements_kept';

type Verdict = Extract<EngineEvent, { kind: 'verdict' }>;

// ---- the delta's refusals (§4 Revisions: integrated work is never cancelled or restarted) ----

/**
 * Why a delta is refused, or null; `cards` are the spec's card pipelines. In a QA defect round (`qa`, G81) every card is
 * integrated, so a delta adding nothing would apply as a no-op and leave the spec with no open node: refused.
 */
export function deltaRefusal(delta: CardDelta, cards: PipelineRow[], qa = false): string | null {
  if (qa && delta.added.length === 0) return 'a QA defect round\'s delta adds cards for the kept defects not dismissed; it adds none. If none of them needs a card, escalate with the reason: Fable or the person may dismiss them';
  const byRoot = new Map(cards.map((p) => [p.root, p]));
  const changeable = (what: string, root: TaskId): string | null => {
    const p = byRoot.get(root);
    if (p === undefined) return `${what} ${root} is not a card pipeline of the spec`;
    return p.state === 'open' ? null : `${what} ${root} is ${p.state}: integrated work is never cancelled or restarted`;
  };
  for (const r of delta.cancelled) { const why = changeable('cancelled', r); if (why) return why; }
  for (const { root } of delta.revised) { const why = changeable('revised', root); if (why) return why; }
  for (const r of delta.kept) if (!byRoot.has(r)) return `kept ${r} is not a card pipeline of the spec`;
  for (const [i, a] of delta.added.entries()) {
    for (const d of a.deps ?? []) {
      if (!byRoot.has(d)) return `added card ${i}: dep ${d} is not a card pipeline of the spec`;
      if (byRoot.get(d)?.state === 'cancelled') return `added card ${i}: dep ${d} is cancelled`;
    }
    for (const j of a.after ?? []) {
      if (!Number.isInteger(j) || j < 0 || j >= i) return `added card ${i}: after ${j} is not an earlier added card`;
    }
  }
  return null;
}

/**
 * The delta event (ruled): accepted only once a revision round's check-cards has accepted and no
 * delta has been applied since, and applied whole: kept untouched, cancelled as a root cancel,
 * revised restarted, added spawned under the spec's card spawn (so they hold its join).
 */
export function planDelta(v: View, ev: Extract<EngineEvent, { kind: 'delta' }>): Plan {
  const spec = ev.root;
  const rev = revision(v, spec);
  if (rev?.phase !== 'delta') throw new Error(`delta for ${spec}: no revision round awaits one (${rev?.phase ?? 'none open'})`);
  const why = deltaRefusal(ev.delta, cardPipelines(v, spec), rev.qa !== undefined);
  if (why !== null) throw new Error(`delta refused: ${why}`);
  const ops: Op[] = [{ op: 'patch-notes', task: spec, patch: { revision: { ...rev, phase: 'spent' } } },
    // D-P7: a spec change held its escalated card until the delta decided it; a re-approval has already lifted the rest.
    ...cardPipelines(v, spec).filter((p) => p.state === 'open' && p.waiting_reapproval).map((p): Op => ({ op: 'set-reapproval', root: p.root, on: false }))];
  for (const r of ev.delta.cancelled) ops.push({ op: 'cancel-pipeline', root: r });
  if (ev.delta.added.length > 0) ops.push(...spawnAdded(v, spec, ev.delta.added));
  // 3h (G476): a revised card's files are copied from the delta's writer into the card root's own dir.
  for (const { root, card } of ev.delta.revised) ops.push(...planRestart(v, root, card, rev.carry_snapshot, ev.from));
  return ops;
}

/** The spec's card pipelines: children of its card spawn's instances (never its QA pipelines). */
export function cardPipelines(v: View, spec: TaskId): PipelineRow[] {
  const spawn = cardSpawn(v.def(spec));
  if (spawn === undefined) return [];
  return v.children(spec).filter((p) => p.parent_task !== null && v.task(p.parent_task).node === spawn.id);
}

/**
 * Added cards: children of the spec's latest card-spawn instance, deps on existing roots and on
 * earlier added items. When that spawn's join is already done (the delta came after the cards
 * integrated, e.g. after QA), the walk re-enters at a new join instance: the spec's open nodes
 * after the join are superseded and land, QA and merge follow the new join, so they wait for the
 * added cards. The spec's open QA pipelines (one whose qa task a requirements change requeued) are
 * stale then and cancelled in the same transaction: open tasks cancelled, a live worker stopped
 * 'superseded' through the outbox (STEP-2-PLAN §3 0d, G35); closed ones of earlier rounds are
 * untouched. A delta that adds nothing re-enters no walk and cancels nothing.
 */
function spawnAdded(v: View, spec: TaskId, added: CardDelta['added']): Op[] {
  const def = v.def(spec);
  const node = cardSpawn(def);
  const spawn = node && v.nodes(spec).filter((t) => t.node === node.id).at(-1);
  if (!node?.spawn || !spawn) throw new Error(`delta for ${spec}: the spec has no card spawn`);
  const ops: Op[] = [{ op: 'spawn', task: spawn.id, template: node.spawn.template,
    items: added.map((a) => ({ input: a.card, deps: a.after ?? [], roots: a.deps ?? [] })) }];
  const joinAt = def.nodes.findIndex((n) => n.function === 'join' && n.join === node.id);
  const join = joinAt < 0 ? undefined : def.nodes[joinAt];
  const lastJoin = join && v.nodes(spec).filter((t) => t.node === join.id && t.seq > spawn.seq).at(-1);
  if (!join || lastJoin?.state !== 'done') return ops;
  const after = new Set(def.nodes.slice(joinAt + 1).map((n) => n.id));
  for (const t of v.nodes(spec)) if (after.has(t.node)) ops.push(...supersedeTask(t, 'superseded: the delta added cards'));
  // 0d (G35): the old join-qa is superseded first, so the QA cancel is not G34 (b)'s close.
  // Only children spawned by a node past the card join (the QA pipelines), never another spawn's.
  for (const p of v.children(spec)) {
    if (p.state !== 'open' || p.parent_task === null || !after.has(v.task(p.parent_task).node)) continue;
    ops.push({ op: 'supersede', root: p.root, except: [] }, { op: 'close', root: p.root, as: 'cancelled' });
  }
  return [...ops, { op: 'create-node', root: spec, node: join.id, deps: [] }];
}

/**
 * §4 Revisions: a revised card restarts from tests on the same worktree: its open tasks are
 * cancelled (workers stopped, superseded), the worktree snapshotted and reset to the last gate,
 * and only then the rounds reset, the revised card written as the card input, and a fresh
 * restart node created; facts is not re-run. The next implement takes the reviser's carry_snapshot.
 */
export function planRestart(v: View, root: TaskId, card: CitationGroup[], carry: boolean | undefined, from?: TaskId): Op[] {
  const def = v.def(root);
  const then: Plan = [
    { op: 'reset-rounds', root },
    { op: 'write-artifact', task: root, name: def.input, value: card, ...(from !== undefined ? { from } : {}) },
    ...(carry !== undefined ? [{ op: 'patch-notes', task: root, patch: { [CARRY_KEY]: { node: implementNode(def), value: carry } } } as Op] : []),
    { op: 'create-node', root, node: restartNode(def), deps: [] },
  ];
  return [{ op: 'supersede', root, except: [] }, { op: 'snapshot-reset', task: root, root, to: 'last_gate', then }];
}

/** The node a revised card restarts from: the one after the first (tests, after facts). */
function restartNode(def: TemplateDef): string {
  const first = def.nodes[0];
  const n = first && successor(def, first.id);
  if (!n) throw new Error(`template ${def.name}: no node to restart from`);
  return n.id;
}

/** The node that follows the first gate (implement): the one carry_snapshot is for (§4 Revisions). */
export function implementNode(def: TemplateDef): string {
  const gate = def.nodes.find((n) => n.function === 'check' && n.commit === true);
  const n = gate && successor(def, gate.id);
  if (!n) throw new Error(`template ${def.name}: no node after a gate`);
  return n.id;
}

// ---- spec-revision verdicts on a ladder rung (§4 Revisions, G21) ----

/**
 * spec-revision from a rung: a clarification is recorded on the spec root and the escalated task
 * retried (or, with a revised card, the card restarted); a requirements change (the person's requirements or
 * done criteria change) pauses the spec's open cards, parks a re-approval carrying the revised spec,
 * and opens a revision round; a spec change (D-P7: the spec changes, the requirements do not) opens the
 * round with no re-approval and no pause.
 */
export function planRevision(v: View, c: NodeCtx, ev: Verdict): Plan {
  if (c.task.state !== 'running') throw new Error(`verdict for rung ${c.task.id}, which is ${c.task.state}`);
  const rec = recordOf(c.task);
  const esc = rec.kind === 'escalation' ? v.escalation(rec.id) : undefined;
  if (!esc || esc.state !== 'open') throw new Error(`spec-revision on rung ${c.task.id}: no open escalation`);
  const e = v.task(esc.task);
  const spec = specRootOf(v, e.root);
  const notes = typeof ev.notes === 'string' ? { kind: 'clarification' as const, text: ev.notes } : ev.notes;
  const head: Op[] = [...closeRung(c.task, `spec-revision: ${notes.kind}`),
    { op: 'resolve', record: rec, resolution: { decision: 'spec-revision', by: esc.rung, notes, revised: ev.revised } }];
  // G594: the reviser's `revised` file is copied from the rung's own artifact dir into the task that holds it.
  if (notes.kind === 'clarification') return [...head, ...clarification(v, spec, e, notes.text, ev, c.task.id)];
  return [...head, ...reqsChange(v, spec, e, ev, c.task.id, notes.kind === 'spec-change' ? notes.text : undefined)];
}

function clarification(v: View, spec: TaskId, e: TaskRow, text: string, ev: Verdict, rung: TaskId): Op[] {
  const prior = asRecord(v.task(spec).notes).clarifications;
  const ops: Op[] = [{ op: 'patch-notes', task: spec, patch: { clarifications: [...(Array.isArray(prior) ? prior : []), { text, task: e.id }] } }];
  if (ev.revised === undefined) return [...ops, ...retry(e, 'clarification recorded')];
  if (e.root === spec) throw new Error(`clarification with a revised card for task ${e.id}, which is not in a card pipeline`);
  return [...ops, ...planRestart(v, e.root, ev.revised, ev.carry_snapshot, rung)];
}

/**
 * A requirements change, or with `kept` (D-P7, owner 2026-11-15: a revision that keeps the requirements and done criteria needs
 * no re-approval, whatever it does to the spec) a spec change: the approval instance carrying the revised spec is marked
 * REQUIREMENTS_KEPT, so the engine accepts it at entry and decompose follows; the round starts at phase cards and records
 * `spec_change`, so its check-cards judge confirms the requirements are kept with them in hand (owner, 2026-11-15) before
 * the change goes in the merge report (routing.ts specChangeCheck), or turns it into a requirements change (planSpecChangeRefused).
 * Only the escalated card is held (paused) until the delta decides it. Either kind supersedes what an earlier round left
 * open between the approval and the card spawn (a waiting approval, a decompose or check-cards), so exactly one approval
 * is open and it carries the newest spec.
 */
function reqsChange(v: View, spec: TaskId, e: TaskRow, ev: Verdict, rung: TaskId, kept?: string): Op[] {
  const def = v.def(spec);
  const approve = specApproval(def);
  if (approve === undefined) throw new Error(`requirements change on ${spec}: template ${def.name} has no approval to re-run`);
  const specName = approve.in?.[0];
  const carriesSpec = specName !== undefined && ev.revised !== undefined;
  // G81 (owner, 2026-11-15): a requirements change inside an open QA defect round keeps its `qa`: the kept defects still need
  // cards after the re-approval. A spent round's `qa` is not carried (its defects already became cards).
  const prior = revision(v, spec);
  // A spec change while a re-approval is pending joins it: the person's accept is what lifts the cards' pause.
  if (prior?.phase === 'reapproval') kept = undefined;
  // The round's labels and its one-by-one dismissals go with it (owner, 2026-11-15).
  const qa = prior?.qa !== undefined && prior.phase !== 'spent'
    ? { qa: prior.qa, ...(prior.defects ? { defects: prior.defects } : {}), ...(prior.dismissed ? { dismissed: prior.dismissed } : {}) } : {};
  if (kept !== undefined && (specName === undefined || ev.revised === undefined)) throw new Error(`spec change on ${spec}: it needs the revised spec as \`revised\``);
  const rev: RevisionRecord = kept !== undefined
    ? { phase: 'cards', carry_snapshot: ev.carry_snapshot ?? false, ...qa, spec_change: { text: kept, task: e.id } }
    : { phase: 'reapproval', carry_snapshot: ev.carry_snapshot ?? false, ...qa };
  // An escalated card task waits under the pause; one of the spec's own nodes is superseded,
  // since decompose and check-cards run again after the re-approval.
  const first: Op[] = e.root === spec
    ? (TERMINAL.has(e.state) ? [] : [{ op: 'state', task: e.id, to: 'cancelled', reason: 'superseded by the requirements change (§4 Revisions)' }])
    : retry(e, kept !== undefined ? 'spec change: waits for the delta' : 'requirements change: waits for the re-approval');
  const stale = staleRoundNodes(v, spec, approve.id, e.id);
  if (kept !== undefined && specName !== undefined) {
    return [
      ...first, ...stale,
      ...(e.root !== spec ? [{ op: 'set-reapproval', root: e.root, on: true } as Op] : []),
      { op: 'create-node', root: spec, node: approve.id, deps: [],
        fields: { out_artifacts: [specName], notes: { [REQUIREMENTS_KEPT]: true } }, write: [{ name: specName, value: ev.revised, from: rung }] },
      { op: 'patch-notes', task: spec, patch: { revision: rev } },
    ];
  }
  return [
    ...first, ...stale,
    ...cardPipelines(v, spec).filter((p) => p.state === 'open').map((p): Op => ({ op: 'set-reapproval', root: p.root, on: true })),
    { op: 'create-node', root: spec, node: approve.id, deps: [],
      ...(carriesSpec ? { fields: { out_artifacts: [specName] }, write: [{ name: specName, value: ev.revised, from: rung }] } : {}) },
    { op: 'patch-notes', task: spec, patch: { revision: rev } },
  ];
}

/** The spec approval node: the one marked `approval: spec`, else the first non-merge user check. */
function specApproval(def: TemplateDef) {
  return def.nodes.find((n) => n.function === 'check' && n.by === 'user' && n.approval === 'spec')
    ?? def.nodes.find((n) => n.function === 'check' && n.by === 'user' && n.approval !== 'merge');
}

/** Open spec nodes from the approval up to the card spawn (an earlier round's approval, decompose, check-cards), and a
 *  redraft the person's send-back of that approval started (it would end in a second approval), superseded. */
function staleRoundNodes(v: View, spec: TaskId, approve: string, except: TaskId): Op[] {
  const nodes = v.def(spec).nodes;
  const from = nodes.findIndex((n) => n.id === approve);
  const to = nodes.findIndex((n, i) => i > from && n.function === 'spawn');
  const ids = new Set([...nodes.slice(from, to < 0 ? undefined : to).map((n) => n.id), ...(nodes[from]?.send_back ?? [])]);
  return v.nodes(spec).filter((t) => t.id !== except && ids.has(t.node))
    .flatMap((t) => supersedeTask(t, 'superseded by a newer revision of the spec (§4 Revisions)'));
}

/**
 * D-P7 (owner, 2026-11-15): the judge at a spec change's check-cards found a requirement or done criterion that does not
 * hold under the revised spec (its spec-revision of kind reqs-change): the round's delta is dropped, every open card is
 * paused, and the person re-approves the revised spec (the auto-accepted approval instance still holds it), as after a
 * requirements change; decompose and check-cards run again after the accept.
 */
export function planSpecChangeRefused(v: View, c: NodeCtx, ev: Verdict): Plan {
  if (c.task.state !== 'running') throw new Error(`verdict for task ${c.task.id}, which is ${c.task.state}`);
  const spec = c.pipeline.root;
  const rev = revision(v, spec);
  const approve = specApproval(c.def);
  if (approve === undefined || rev?.spec_change === undefined) throw new Error(`spec-revision at ${c.task.id}: no spec change to refuse`);
  const text = notesText(ev.notes);
  const { spec_change: _, ...rest } = rev;
  return [
    { op: 'end-attempt', task: c.task.id, end: { state: 'done' } },
    { op: 'state', task: c.task.id, to: 'done', reason: `the spec change does not keep the requirements: ${text}` },
    ...cardPipelines(v, spec).filter((p) => p.state === 'open').map((p): Op => ({ op: 'set-reapproval', root: p.root, on: true })),
    { op: 'create-node', root: spec, node: approve.id, deps: [] },
    { op: 'patch-notes', task: spec, patch: { revision: { ...rest, phase: 'reapproval' } } },
    { op: 'append-note', task: spec, key: 'spec_approvals', value: { check: c.task.id, decision: 'judge-requirements-changed', by: 'judge', notes: text } },
  ];
}

const retry = (e: TaskRow, reason: string): Op[] => e.state === 'escalated' ? requeue(e, reason) : [];

// ---- dismissing a QA round's kept defects (G81; owner, 2026-11-15: "escalation dismisses") ----

/**
 * Why a rung may not answer an escalation with dismiss-defects, or null. Only Fable or the person, only while the escalated
 * task's pipeline has an open QA defect round (phase cards or delta: a refused delta's escalation sits in delta), and
 * only with a reason. The gate (policy/gate.ts) and planDismissDefects both apply it.
 */
export function dismissRefusal(rev: RevisionRecord | undefined, rung: Rung, reason: string, labels?: unknown): string | null {
  if (rung !== 'fable' && rung !== 'user') return `only Fable or the person may dismiss a QA round's kept defects, not the ${rung} rung: escalate, with notes saying why they should be dismissed`;
  if (rev?.qa === undefined || (rev.phase !== 'cards' && rev.phase !== 'delta')) return 'the escalated task is not in an open QA defect round, so there are no kept defects to dismiss';
  if (reason.trim() === '') return 'a dismissal needs its reason in notes (it goes in the merge report)';
  if (labels === undefined) return null;
  if (!Array.isArray(labels) || labels.length === 0 || !labels.every((l) => typeof l === 'string')) {
    return '`defects` lists the labels of the kept defects to dismiss, e.g. ["D2"]; leave it out to dismiss every kept defect';
  }
  const kept = rev.defects ?? [];
  if (kept.length === 0) return 'this round\'s kept defects have no labels (the round opened before fleetd labelled them): dismiss them all (leave `defects` out), or accept';
  const unknown = labels.find((l) => !kept.some((d) => d.label === l));
  if (unknown !== undefined) return `${String(unknown).slice(0, 20)} is not a kept defect of this round; its labels are ${kept.map((d) => d.label).join(', ')}`;
  const again = labels.find((l) => (rev.dismissed ?? []).some((d) => d.label === l));
  if (again !== undefined) return `${again} is already dismissed`;
  return null;
}

/**
 * Whether these labels leave a kept defect undismissed: a partial dismissal, which retries the escalated task
 * (ladder.ts retryEscalated), so it is routable only where the rung's accept is (ladder.ts acceptRefusal).
 */
export function leavesSome(rev: RevisionRecord | undefined, labels: unknown): boolean {
  return Array.isArray(labels) && undismissed(rev).some((d) => !labels.includes(d.label));
}

/** The round's kept defects not yet dismissed (G81 labels; empty for a round without labels). */
export function undismissed(rev: RevisionRecord | undefined): KeptDefect[] {
  return (rev?.defects ?? []).filter((d) => !(rev?.dismissed ?? []).some((x) => x.label === d.label));
}

type DismissEvent = Verdict | Extract<EngineEvent, { kind: 'user-check' }>;

/**
 * dismiss-defects on an escalation rung (Fable's fleet_verdict, or the person's answer at the user rung). Every kept
 * defect dismissed (no `defects` labels, or labels covering the rest): the escalation resolves, the QA round's open nodes
 * (the escalated decompose or check-cards) are superseded, the round is spent with its `qa` cleared, the dismissal (QA
 * roots, who, why) is recorded on the spec root for the merge report, and the spec goes on to its merge approval.
 * Some of them (owner, 2026-11-15): the round stays open, the labels are recorded on it (`dismissed`) and in
 * `qa_dismissals`, and the escalation resolves as the rung's accept does (ladder.ts retryEscalated), so the retried
 * task sees them marked. A delta that adds no card is still refused while an undismissed defect remains (deltaRefusal).
 */
export function planDismissDefects(v: View, c: NodeCtx, ev: DismissEvent): Plan {
  const want = ev.kind === 'verdict' ? 'running' : 'needs-approval';
  if (c.task.state !== want) throw new Error(`dismiss-defects on rung ${c.task.id}, which is ${c.task.state}`);
  const rec = recordOf(c.task);
  const esc = rec.kind === 'escalation' ? v.escalation(rec.id) : undefined;
  if (!esc || esc.state !== 'open') throw new Error(`dismiss-defects on rung ${c.task.id}: no open escalation`);
  const spec = v.task(esc.task).root;
  const rev = revision(v, spec);
  const reason = ev.kind === 'verdict' ? notesText(ev.notes) : ev.notes ?? '';
  const why = dismissRefusal(rev, esc.rung, reason, ev.defects);
  if (why !== null) throw new Error(`dismiss-defects on rung ${c.task.id}: ${why}`);
  const by = ev.kind === 'user-check' ? ev.by : esc.rung;
  const prior = asRecord(v.task(spec).notes).qa_dismissals;
  const chosen = ev.defects === undefined ? undefined : [...new Set(ev.defects)];
  const entry = { qa: rev?.qa, by, rung: esc.rung, reason, escalation: rec.id,
    ...(chosen !== undefined ? { defects: (rev?.defects ?? []).filter((d) => chosen.includes(d.label)) } : {}) };
  const qaDismissals = [...(Array.isArray(prior) ? prior : []), entry];
  if (leavesSome(rev, chosen)) {
    const chosenLabels = chosen as string[];
    return [
      ...closeRung(c.task, `dismissed ${chosenLabels.join(', ')}`),
      { op: 'resolve', record: rec, resolution: { decision: 'dismiss-defects', by: esc.rung, notes: reason, defects: chosenLabels } },
      { op: 'patch-notes', task: spec, patch: {
        revision: { ...rev, dismissed: [...rev?.dismissed ?? [], ...chosenLabels.map((label) => ({ label, by, reason }))] },
        qa_dismissals: qaDismissals,
      } },
      ...retryEscalated(v, c.task, rec, esc.rung, undefined, '', by),
    ];
  }
  const merge = v.def(spec).nodes.find((n) => n.function === 'check' && n.approval === 'merge');
  if (merge === undefined) throw new Error(`dismiss-defects for ${spec}: template ${v.def(spec).name} has no merge approval`);
  return [
    ...closeRung(c.task, 'dismissed the kept defects'),
    { op: 'resolve', record: rec, resolution: { decision: 'dismiss-defects', by: esc.rung, notes: reason, ...(chosen ? { defects: chosen } : {}) } },
    { op: 'supersede', root: spec, except: [] },
    { op: 'patch-notes', task: spec, patch: {
      revision: { phase: 'spent', carry_snapshot: rev?.carry_snapshot ?? false },
      qa_dismissals: qaDismissals,
    } },
    { op: 'create-node', root: spec, node: merge.id, deps: [] },
  ];
}

/** A card pipeline's spec: the pipeline of its parent task; any other pipeline is its own spec. */
function specRootOf(v: View, root: TaskId): TaskId {
  const p = v.pipeline(root);
  return p.parent_task !== null ? v.task(p.parent_task).root : root;
}

function asRecord(x: unknown): Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : {};
}
