// Routing rules (STEP-1-PLAN.md §2.4, §3 Item 4 "4d", §7 G4, G20, G25, G29, G34, G35; DESIGN.md
// §4 Routing, Outcomes and gates, Integrate, Commits and snapshots, Escalation, States, Land and
// QA, §5 lever 3, §10 fleet_handoff, fleet_verdict). The rules are pinned in the header of
// test/templates/routing.test.ts. Pure deciders returning Plans over a read-only View; the plain
// paths fall back to plain.ts. The ladder is ladder.ts; revisions and the delta are delta.ts.

import type { AgentType, Backend, NodeDef, TemplateDef } from '../config/types.ts';
import { TERMINAL, type AttemptFailure, type RoundName, type Rung, type TaskId } from '../domain.ts';
import type { TaskRow } from '../store/tasks.ts';
import { DEFECTS, labelDefects, type KeptDefect } from './artifacts.ts';
import type { EngineEvent } from './engine.ts';
import { ESCALATION_NODE, QUESTION_NODE, grantRound, isRungNode, recordOf, supersedeTask, landingRung, nextRung, notesText, openRungNode, requeue, withRollback } from './ladder.ts';
import { planSpecChangeRefused } from './delta.ts';
import { SPEC_APPROVALS, planEvent as planPlain, planJoin as planPlainJoin, type NodeCtx, type TemplateNodeCtx } from './plain.ts';
import type { AppendFields, Op, Plan, View } from './plan.ts';
import { RETRYABLE_STATES } from './states.ts';
import { cardSpawn, nodeDef, successor } from './walk.ts';

const isOpen = (t: TaskRow): boolean => !TERMINAL.has(t.state);

// ---- pure helpers pinned by the tests ----

/** §5 lever 3, G25: the types a new start of this one may run as (a list is G25's future form). */
export function steeringCandidates(agent: AgentType): string[] {
  const le = agent.local_equivalent;
  if (le === undefined) return [];
  return typeof le === 'string' ? [le] : [...le];
}

/** A gate is a judge check with commit: true (§4 Templates). */
export function isGate(n: NodeDef): boolean {
  return n.function === 'check' && n.by === 'judge' && n.commit === true;
}

/** §4 Escalation: rounds exhausted at a gate go one rung above its judge (Fable); elsewhere they enter at fleetd. */
export function roundsExhaustedRung(node: NodeDef): Rung {
  return isGate(node) ? nextRung('judge') : 'fleetd';
}

/**
 * §5 lever 3, §4 Routing: a new start of an Anthropic type under steering runs as its
 * local_equivalent; one candidate is taken by rule, several are put to chooseType (Haiku).
 */
export function steerDecision(agent: (AgentType & { backend: Backend }) | undefined, on: boolean):
  { type: string } | { choose: string[] } | null {
  if (!on || agent === undefined || agent.backend !== 'claude') return null;
  const c = steeringCandidates(agent);
  if (c.length === 0) return null;
  return c.length === 1 ? { type: c[0] as string } : { choose: c };
}

// ---- node events ----

type NodeEvent = Extract<EngineEvent, { kind: 'handoff' | 'verdict' | 'script' | 'user-check' | 'external' }>;

/** A template node's event: 4d's rules first, the plain paths of plain.ts otherwise. */
export function planNodeEvent(v: View, c: TemplateNodeCtx, ev: NodeEvent): Plan {
  switch (ev.kind) {
    case 'handoff': return planHandoff(v, c, ev);
    case 'verdict': return planVerdict(v, c, ev);
    case 'script': return planScript(v, c, ev);
    case 'user-check': return [...planPlain(c, ev), ...reapprovalAccepted(v, c, ev), ...specDecision(v, c, ev)];
    case 'external': return planPlain(c, ev);
  }
}

/** §10 fleet_handoff: done walks on, gave-up is an attempt failure, blocked a direct escalation, returned (D-P7) ends the pipeline. */
function planHandoff(v: View, c: TemplateNodeCtx, ev: Extract<NodeEvent, { kind: 'handoff' }>): Plan {
  requireRunning(c.task, 'handoff');
  if (c.task.performer?.kind !== 'agent') throw new Error(`handoff for task ${c.task.id}, not performed by an agent type`);
  const handoff = { outcome: ev.outcome, summary: ev.summary, citations: ev.citations, ...(ev.review ? { review: ev.review } : {}) };
  if (ev.outcome === 'gave-up') return planAttemptFailure(c.task, 'gave-up', handoff);   // §4 Escalation "Attempt failures"
  if (ev.outcome === 'returned') {
    const why = returnRefusal(c.def, c.node.id, c.pipeline.parent_task);
    if (why !== null) throw new Error(`returned handoff from task ${c.task.id}: ${why}`);
    // D-P7 (owner, 2026-10-27 and 2026-11-15): the requirements go back to the person with the writer's questions, never
    // up the ladder; requirements are not a template node, so the pipeline ends and the person's chat assigns again.
    return [end(c.task, 'done', { outcome: 'returned', handoff }), { op: 'set', task: c.task.id, fields: { handoff } },
      { op: 'state', task: c.task.id, to: 'done', reason: 'returned the requirements to the person with questions' },
      { op: 'patch-notes', task: c.pipeline.root, patch: { returned: { task: c.task.id, summary: ev.summary } } },
      { op: 'cancel-pipeline', root: c.pipeline.root }];
  }
  if (ev.outcome === 'blocked') {                                                          // §4 Escalation "Direct escalations"
    return [end(c.task, 'done', { outcome: 'blocked', handoff }), { op: 'set', task: c.task.id, fields: { handoff } },
      escalate(c.task, { kind: 'blocked', summary: ev.summary })];
  }
  if (c.node.function === 'check' && ev.review === undefined) {
    throw new Error(`handoff from review task ${c.task.id} without review: required from a review task (§10)`);
  }
  const head: Op[] = [end(c.task, 'done', { outcome: 'done', handoff }), { op: 'set', task: c.task.id, fields: { handoff } }];
  if (ev.review === 'changes') {                                                            // §4 Outcomes: changes → fix, then review
    return [...head, ...sendBackCounted(c, { target: firstTarget(c.node), fields: { notes: { review: ev.summary, from: c.task.id } },
      reason: 'review: changes' })];
  }
  if (c.node.function === 'check' && onIntegratePath(v, c)) {                               // §4 Integrate: fix → review → integrate
    return [...head, { op: 'state', task: c.task.id, to: 'done', reason: 'review accept' },
      { op: 'append', after: c.task.id, node: integrateNode(c)?.id as string }];
  }
  return [...head, ...complete(c, c.node.function === 'check' ? 'review accept' : undefined)];
}

/** §10 fleet_verdict at a judge check: accept (a gate commits first), send-back counted, escalate. */
function planVerdict(v: View, c: TemplateNodeCtx, ev: Extract<NodeEvent, { kind: 'verdict' }>): Plan {
  requireRunning(c.task, 'verdict');
  if (c.task.performer?.kind !== 'judge' || c.node.function !== 'check') throw new Error(`verdict on ${c.node.id}, not a judge check`);
  if (ev.rollback_to !== undefined && !v.ownsRef(c.task.root, ev.rollback_to)) {          // §4 Commits: checked before anything
    throw new Error(`rollback_to ${ev.rollback_to} does not belong to pipeline ${c.task.root}`);
  }
  const head = end(c.task, 'done');
  const notes = notesText(ev.notes);
  switch (ev.decision) {
    case 'accept':
      if (specChangeCheck(revision(v, c.pipeline.root), c.def, c.node.id)) return [head, ...specChangeConfirmed(v, c), ...complete(c, 'accept', v)];
      if (isGate(c.node)) {                                                                  // §4 Commits: fleetd commits at the gate
        return [head, { op: 'state', task: c.task.id, to: 'done', reason: 'gate accept' },
          { op: 'commit-gate', task: c.task.id, then: [{ op: 'advance', from: c.task.id }] }];
      }
      return [head, ...complete(c, 'accept', v)];
    case 'send-back': {
      const allowed = c.node.send_back ?? [];
      const target = ev.target ?? (allowed.length === 1 ? allowed[0] : undefined);
      if (target === undefined || !allowed.includes(target)) {
        throw new Error(`send-back from ${c.node.id} to ${String(ev.target)}: not one of its targets (${allowed.join(', ')})`);
      }
      return [head, ...sendBackCounted(c, { target, fields: { notes: { send_back: notes, from: c.task.id } },
        reason: notes ? `send-back: ${notes}` : 'send-back', rollback: ev.rollback_to === undefined ? undefined : { v, ref: ev.rollback_to } })];
    }
    case 'escalate':                                                                         // §4 Escalation: one rung above the judge
      return [head, escalate(c.task, { kind: 'verdict-escalate', notes }, ev.user_only === true ? 'user' : nextRung('judge'))];
    case 'spec-revision':
      // D-P7 (owner, 2026-11-15): the judge confirming a spec change finds the requirements change after all.
      if (specChangeCheck(revision(v, c.pipeline.root), c.def, c.node.id) && typeof ev.notes === 'object' && ev.notes.kind === 'reqs-change') {
        return planSpecChangeRefused(v, c, ev);
      }
      throw new Error(`spec-revision at template check ${c.node.id}: revisions are routed from a ladder rung in step 1 (G35)`);
    case 'dismiss-defects':
      throw new Error(`dismiss-defects at template check ${c.node.id}: only an escalation rung dismisses a QA round's kept defects (G81)`);
  }
}

/** A script's result: ok walks on; reland (merge's target-taken, G241) appends the template's land; red at a check appends its send-back; red at integrate goes back to the card. */
function planScript(v: View, c: TemplateNodeCtx, ev: Extract<NodeEvent, { kind: 'script' }>): Plan {
  requireRunning(c.task, 'script result');
  if (c.task.performer?.kind !== 'script') throw new Error(`script result for task ${c.task.id}, not performed by a script`);
  const head = end(c.task, 'done');
  if (ev.ok) return [head, ...complete(c, 'script ok', v)];
  const land = ev.reland === true ? c.def.nodes.find((n) => n.by === 'script:land') : undefined;
  if (land !== undefined) {                                                                 // §4 Merge: target taken in → QA again (G241)
    return [head, { op: 'state', task: c.task.id, to: 'done', reason: 'the target moved and was taken in: land and QA again' },
      { op: 'append', after: c.task.id, node: land.id, fields: { notes: { report: ev.report ?? '' } } }];
  }
  if (c.node.on_conflict !== undefined) return [head, ...integrateFailed(c, ev)];
  if (c.node.function === 'check' && (c.node.send_back ?? []).length > 0) {                 // §4 Outcomes: red pre-judge → fix
    return [head, ...sendBackCounted(c, { target: firstTarget(c.node), fields: { notes: { report: ev.report ?? '' } }, reason: 'red run' })];
  }
  return [head, escalate(c.task, { kind: 'script-failed', node: c.node.id, report: ev.report ?? '' })];
}

/** §4 Integrate: a conflict or a red unit-test run goes back to the losing card as a fix, counting a review round. */
function integrateFailed(c: TemplateNodeCtx, ev: Extract<NodeEvent, { kind: 'script' }>): Op[] {
  const target = c.node.on_conflict as string;
  const notes = ev.conflict !== undefined ? { conflict: ev.conflict.groups } : { report: ev.report ?? '' };
  const back = nodeDef(c.def, target).returns_to;
  const round = back !== undefined ? nodeDef(c.def, back).rounds : undefined;
  return sendBackCounted(c, { target, fields: { notes }, reason: ev.conflict !== undefined ? 'integrate conflict' : 'integrate: unit tests red', round });
}

/**
 * A send-back that counts the node's round (§4 Templates "check"): the check ends done and the
 * target alone is appended; the send-back that would take the counter past its limit escalates
 * the check instead (§4 Escalation "rounds exhausted"). A rollback_to defers the target until the
 * reset resolves.
 */
interface SendBack {
  target: string; fields: AppendFields; reason: string;
  /** The round counted; the check's own `rounds` when absent. */
  round?: RoundName;
  rollback?: { v: View; ref: string };
}

function sendBackCounted(c: TemplateNodeCtx, o: SendBack): Op[] {
  const round = o.round ?? c.node.rounds;
  if (round !== undefined && c.pipeline.rounds[round] >= c.pipeline.round_limits[round]) {
    const trigger = { kind: 'rounds', round, limit: c.pipeline.round_limits[round], node: c.node.id };
    return [escalate(c.task, trigger, landingRung(trigger, roundsExhaustedRung(c.node)))];
  }
  const append: Op = { op: 'append', after: c.task.id, node: o.target, fields: o.fields };
  return [
    { op: 'state', task: c.task.id, to: 'done', reason: o.reason },
    ...(round !== undefined ? [{ op: 'bump-round', root: c.pipeline.root, round } as Op] : []),
    ...(o.rollback !== undefined ? withRollback(o.rollback.v, c.task, o.rollback.ref, [append]) : [append]),
  ];
}

/**
 * A completed node walks on, except a check whose successor is a spawn during a revision round
 * (G35): when the spawn already made the cards, the spec waits at its running join and the delta
 * carries the change; when it has not run yet (the revision came before the cards), the walk
 * spawns them and the round is spent.
 */
function complete(c: TemplateNodeCtx, reason?: string, v?: View): Op[] {
  const done: Op = { op: 'state', task: c.task.id, to: 'done', reason };
  const walk: Op = { op: 'advance', from: c.task.id };
  const next = successor(c.def, c.node.id);
  if (v === undefined || c.node.function !== 'check' || next?.function !== 'spawn' || revisionPhase(v, c.pipeline.root) !== 'cards') {
    return [done, walk];
  }
  const spawned = v.nodes(c.pipeline.root).some((t) => t.node === next.id && v.spawned(t.id).length > 0);
  // A spec change's record ends with its check (specChangeConfirmed).
  const { spec_change: _, ...rec } = revision(v, c.pipeline.root) ?? { phase: 'cards' as const, carry_snapshot: false };
  const round = (phase: RevisionRecord['phase']): Op =>
    ({ op: 'patch-notes', task: c.pipeline.root, patch: { revision: { ...rec, phase } } });
  if (!spawned) return [done, round('spent'), walk];
  // 3h (G483): the latest done holder of the spawn's list (the revision round's decompose) delivers its delta.json.
  const over = next.spawn?.over;
  const from = v.nodes(c.pipeline.root).filter((t) => t.state === 'done' && over !== undefined && t.out_artifacts.includes(over)).at(-1);
  if (from === undefined) throw new Error(`revision round of ${c.pipeline.root}: no done node holds ${String(over)} to deliver a delta`);
  return [done, round('delta'), { op: 'deliver-delta', task: from.id, spec: c.pipeline.root, from: from.id }];
}

/**
 * D-P7's trial (owner, 2026-11-15): while the person still approves drafted specs, each decision at the spec approval is
 * kept on the root, with the notes text itself (artifact dirs expire), so the record can show when the approval may go.
 */
function specDecision(v: View, c: TemplateNodeCtx, ev: Extract<NodeEvent, { kind: 'user-check' }>): Op[] {
  if (c.node.approval !== 'spec') return [];
  const reapproval = revisionPhase(v, c.pipeline.root) === 'reapproval';
  return [{ op: 'append-note', task: c.pipeline.root, key: SPEC_APPROVALS, value: {
    check: c.task.id, decision: ev.decision, by: ev.by, ...(ev.notes ? { notes: ev.notes } : {}), ...(reapproval ? { reapproval: true } : {}),
  } }];
}

/** §4 Revisions: the re-approval's accept lifts the pause on the spec's cards; decompose follows. */
function reapprovalAccepted(v: View, c: TemplateNodeCtx, ev: Extract<NodeEvent, { kind: 'user-check' }>): Op[] {
  if (ev.decision !== 'accept' || c.node.approval === 'merge' || revisionPhase(v, c.pipeline.root) !== 'reapproval') return [];
  return [
    ...v.children(c.pipeline.root).filter((p) => p.waiting_reapproval).map((p): Op => ({ op: 'set-reapproval', root: p.root, on: false })),
    { op: 'patch-notes', task: c.pipeline.root, patch: { revision: { ...revision(v, c.pipeline.root), phase: 'cards' } } },
  ];
}

/**
 * §4 Integrate (ruled): after a failed integrate, review's accept goes straight back to integrate
 * until review has asked for changes twice on that path; then the full walk (pre-judge, judge-card).
 */
function onIntegratePath(v: View, c: TemplateNodeCtx): boolean {
  const integ = integrateNode(c);
  if (integ === undefined) return false;
  const nodes = v.nodes(c.pipeline.root);
  const last = nodes.filter((t) => t.node === integ.id).at(-1);
  if (last === undefined) return false;
  const changes = nodes.filter((t) => t.node === c.node.id && t.seq > last.seq
    && (t.handoff as { review?: string } | null)?.review === 'changes').length;
  return changes < 2;
}

const integrateNode = (c: NodeCtx): NodeDef | undefined => c.def.nodes.find((n) => n.on_conflict !== undefined);

// ---- attempts (§4 Escalation "Attempt failures", §5 Endpoint outage, G29) ----

/**
 * A session that ends while parked (asking, or on a held call): its question or ask is
 * withdrawn, the question's rung node cancelled, and the task back to running, so the attempt
 * failure or outage is routed as from running.
 */
function unpark(v: View, t: TaskRow): { ops: Op[]; task: TaskRow } {
  if (t.state !== 'needs-input' && t.state !== 'needs-approval') return { ops: [], task: t };
  const ops: Op[] = [];
  for (const q of v.openQuestions(t.id)) {
    const node = openRungNode(v, t.root, QUESTION_NODE, { kind: 'question', id: q.id });
    ops.push({ op: 'withdraw', target: { kind: 'question', id: q.id } }, ...(node ? supersedeTask(node, 'the asking session ended') : []));
  }
  for (const a of v.pendingAsks(t.id)) ops.push({ op: 'withdraw', target: { kind: 'ask', id: a } });
  ops.push({ op: 'state', task: t.id, to: 'running', reason: 'the session ended while parked' });
  return { ops, task: { ...t, state: 'running' } };
}

/** An attempt failure, from running or from a park (the session died while waiting). */
export function planAttemptFailed(v: View, t: TaskRow, failure: AttemptFailure, handoff: unknown): Plan {
  const u = unpark(v, t);
  if (isRungNode(u.task) && u.task.failed_attempts + 1 >= u.task.max_attempts) return [...u.ops, ...planRungSpent(v, u.task, failure, handoff)];
  return [...u.ops, ...planAttemptFailure(u.task, failure, handoff)];
}

/**
 * A rung node out of attempts climbs its record to the next rung; it never escalates itself. Escalating a rung
 * node opened a new ladder (and a new rung node) per failure: with every launch failing, task ids ran past 19,000
 * (2026-11-06, a project with no merge.json). The climb ends at the user rung, which never launches.
 */
function planRungSpent(v: View, t: TaskRow, failure: AttemptFailure, handoff: unknown): Plan {
  const rec = recordOf(t);
  const row = rec.kind === 'escalation' ? v.escalation(rec.id) : v.question(rec.id);
  const ops: Op[] = [end(t, 'failed', { failure, ...(handoff !== undefined ? { handoff } : {}) }),
    { op: 'set', task: t.id, fields: { failed_attempts: t.failed_attempts + 1 } },
    { op: 'state', task: t.id, to: 'failed', reason: `the ${row?.rung ?? '?'} rung's attempts are spent: ${failure}` }];
  if (row === undefined || row.state !== 'open' || row.rung === 'user') return ops;
  // A rung's own harness failure skips the model rungs above it, as an escalation's does (ladder.ts isHarness).
  return [...ops, { op: 'climb', record: rec, to: failure === 'harness' ? 'user' : nextRung(row.rung) }];
}

/** Under max_attempts: failed → queued with the handoff kept (a new start, steered); at max: escalated. */
export function planAttemptFailure(t: TaskRow, failure: AttemptFailure, handoff: unknown): Plan {
  requireRunning(t, `attempt failure (${failure})`);
  const n = t.failed_attempts + 1;
  const ops: Op[] = [end(t, 'failed', { failure, ...(handoff !== undefined ? { handoff } : {}) }),
    { op: 'set', task: t.id, fields: { failed_attempts: n, ...(handoff !== undefined ? { handoff } : {}) } }];
  if (n < t.max_attempts) {
    return [...ops, { op: 'state', task: t.id, to: 'failed', reason: `attempt ${t.attempt} failed: ${failure}` },
      { op: 'state', task: t.id, to: 'queued', reason: `retry ${n + 1} of ${t.max_attempts}` }, { op: 'steer', task: t.id }];
  }
  return [...ops, escalate(t, { kind: 'attempts', failure, failed: n, max_attempts: t.max_attempts })];
}

/** G29: an endpoint outage requeues with no attempt used; the attempts row stays running (a park is withdrawn first). */
export function planOutage(v: View, t: TaskRow, reason = 'endpoint outage'): Plan {
  const u = unpark(v, t);
  if (u.task.state !== 'running' && u.task.state !== 'assigned') throw new Error(`outage for task ${t.id}, which is ${t.state}`);
  return [...u.ops, { op: 'state', task: t.id, to: 'queued', reason: `${reason}: no attempt used` }];
}

/** fleet_escalate from a worker (a reviewer's included: a reviewer is never a rung, §4 Escalation). */
export function planWorkerEscalate(t: TaskRow, ev: Extract<EngineEvent, { kind: 'escalate' }>): Plan {
  requireRunning(t, 'escalate');
  return [end(t, 'done', { ended_by: 'fleet_escalate' }),
    escalate(t, { kind: 'fleet_escalate', reason: ev.reason, citations: ev.citations })];
}

/** §4 States: a held tool call parks the task; its answer resumes it (the gate's events). */
export function planParked(t: TaskRow, ev: Extract<EngineEvent, { kind: 'parked' | 'unparked' }>): Plan {
  return ev.kind === 'parked'
    ? [{ op: 'state', task: t.id, to: 'needs-approval', reason: `ask ${ev.ask} waits on a person` }]
    : [{ op: 'state', task: t.id, to: 'running', reason: `ask ${ev.ask} answered` }];
}

/**
 * `/fleet retry` (§10 fleet_retry; the socket's retry): a failed, escalated or dep-failed task
 * returns to queued (ladder.ts requeue: a new start, one more attempt at max_attempts). An
 * escalated task's open escalations are resolved and their open rung nodes cancelled; one that a round limit raised
 * grants one more round of that kind, `by` the retrying account (owner, 2026-11-15: a person's retry asks it to run again).
 */
export function planRetry(v: View, t: TaskRow, by = 'user'): Plan {
  if (!RETRYABLE_STATES.has(t.state)) throw new Error(`retry of task ${t.id}, which is ${t.state}: not retryable`);
  const ops: Op[] = [];
  if (t.state === 'escalated') {
    let granted = false;   // one round per retry, and one notes patch (grantRound reads round_grants from the view)
    for (const e of v.openEscalations(t.id)) {
      const rec = { kind: 'escalation', id: e.id } as const;
      const node = openRungNode(v, t.root, ESCALATION_NODE, rec);
      const grant: Op[] = granted ? [] : grantRound(v, t, e.trigger as { kind?: string; round?: unknown } | null, by, rec);
      granted ||= grant.length > 0;
      ops.push({ op: 'resolve', record: rec, resolution: { decision: 'retry', by: 'user' } },
        ...(node ? supersedeTask(node, 'superseded by a retry') : []), ...grant);
    }
  }
  // A person's retry carries no rung's notes: an earlier accept's are dropped (first-turn.ts quotes `guidance`).
  return [...ops, { op: 'patch-notes', task: t.id, patch: { guidance: null } }, ...requeue(t, 'retry')];
}

// ---- promote-time rules ----

/**
 * G20 (ruled): a dep that ended cancelled cancels the dependent, and a pipeline left with no open
 * node closes cancelled; a dep that ended failed is not settled by rule and escalates (§4 States).
 */
export function planDepFailed(v: View, t: TaskRow, depStates: { id: TaskId; state: string }[]): Plan {
  const failed = depStates.find((d) => d.state === 'failed');
  if (failed !== undefined) return [escalate(t, { kind: 'dep-failed', dep: failed.id })];
  const dep = depStates.find((d) => d.state === 'cancelled');
  const ops: Op[] = [{ op: 'state', task: t.id, to: 'cancelled', reason: `dep ${dep?.id ?? '?'} cancelled (G20)` }];
  if (!v.nodes(t.root).some((x) => x.id !== t.id && isOpen(x))) ops.push({ op: 'close', root: t.root, as: 'cancelled' });
  return ops;
}

/**
 * A join whose spawn instance's children are all closed or cancelled: every child cancelled →
 * the parent closes cancelled (G34 b); QA found defects → the spec re-enters at the node that
 * produces its cards, counting rounds.qa, or escalates past the limit (§4 Land and QA,
 * Escalation); otherwise the plain release.
 */
export function planJoinRelease(v: View, c: TemplateNodeCtx, spawn: TaskRow): Plan {
  const kids = v.spawned(spawn.id);
  if (kids.length > 0 && kids.every((k) => k.state === 'cancelled')) return [{ op: 'cancel-pipeline', root: c.pipeline.root }];
  if (!kids.some((k) => hasDefects(v, k.root))) return planPlainJoin(c);
  const { rounds, round_limits: limits } = c.pipeline;
  if (rounds.qa >= limits.qa) return [escalate(c.task, { kind: 'rounds', round: 'qa', limit: limits.qa, node: c.node.id })];
  // G81: the re-entry is a revision round (§4 Revisions: "the same mechanics QA's defects use"): the decompose gets the
  // existing cards and the defects of the QA pipelines named in `qa`, and writes a delta adding cards (delta.ts).
  const qa = kids.filter((k) => hasDefects(v, k.root)).map((k) => k.root);
  const revision: RevisionRecord = { phase: 'cards', carry_snapshot: false, qa, defects: labelDefects(qa, (r) => latestDefects(v, r)) };
  return [{ op: 'state', task: c.task.id, to: 'done', reason: 'QA found defects' }, { op: 'bump-round', root: c.pipeline.root, round: 'qa' },
    { op: 'patch-notes', task: c.pipeline.root, patch: { revision } },
    { op: 'append', after: c.task.id, node: reentryNode(c).id }];
}

/**
 * QA found defects: the latest done task of the QA pipeline holding a `defects[]` list (triage's defects.json, G81)
 * holds a non-empty one; the holder first-turn.ts qaDefects delivers (an older triage's list is superseded).
 */
function hasDefects(v: View, root: TaskId): boolean {
  const d = latestDefects(v, root);
  return Array.isArray(d) && d.length > 0;
}

function latestDefects(v: View, root: TaskId): unknown {
  const t = v.nodes(root).filter((x) => x.state === 'done' && x.out_artifacts.includes(DEFECTS)).at(-1);
  return t === undefined ? undefined : v.artifact(t, DEFECTS);
}

/** The node producing the list the template's first spawn is over (decompose in spec-like). */
function reentryNode(c: NodeCtx): NodeDef {
  const over = cardSpawn(c.def)?.spawn?.over;
  const n = c.def.nodes.find((x) => over !== undefined && (x.out ?? []).includes(over));
  if (n === undefined) throw new Error(`template ${c.def.name}: no node produces the first spawn's list`);
  return n;
}

// ---- shared ----

/**
 * D-P7: why a task may not end with a `returned` handoff, or null. It hands a person's requirements back, so only a node
 * that reads the input of a pipeline a person started (no parent) may: the spec's facts and draft, a direct task.
 */
export function returnRefusal(def: Pick<TemplateDef, 'input' | 'nodes'>, node: string, parent: TaskId | null): string | null {
  const reads = def.nodes.find((n) => n.id === node)?.in?.includes(def.input) === true;
  return parent === null && reads ? null
    : 'returned hands a person\'s requirements back to them, and this task does not work from them: end with done, blocked or gave-up, or escalate';
}

/** A direct escalation: escalated with its trigger, entering the ladder (ladder.ts) at `entry`. */
export function escalate(t: TaskRow, trigger: { kind: string } & Record<string, unknown>, entry: Rung = 'fleetd'): Op {
  return { op: 'escalate', task: t.id, trigger, reason: `escalated: ${trigger.kind}`, rung: landingRung(trigger, entry) };
}

function end(t: TaskRow, state: 'done' | 'failed', more: Omit<Extract<Op, { op: 'end-attempt' }>['end'], 'state'> = {}): Op {
  return { op: 'end-attempt', task: t.id, end: { state, ...more } };
}

function firstTarget(n: NodeDef): string {
  const t = n.send_back?.[0];
  if (t === undefined) throw new Error(`check ${n.id} names no send_back target`);
  return t;
}

function requireRunning(t: TaskRow, what: string): void {
  if (t.state !== 'running') throw new Error(`${what} for task ${t.id} (${t.node}), which is ${t.state}, not running`);
}

// ---- revision rounds (records on the spec root's notes; delta.ts writes them) ----

/** Whether the pipeline has a revision round open: from the requirements change until its delta is applied. */
export function revisionOpen(v: View, root: TaskId): boolean {
  const phase = revisionPhase(v, root);
  return phase !== undefined && phase !== 'spent';
}

/**
 * §4 Revisions: while a spec's revision round is open its join does not release and its nodes
 * after the join (land, QA, merge) stay queued, so nothing lands before the delta is applied.
 */
export function revisionHolds(v: View, t: TaskRow): boolean {
  if (!revisionOpen(v, t.root)) return false;
  const nodes = v.def(t.root).nodes;
  const join = nodes.findIndex((n) => n.function === 'join');
  const at = nodes.findIndex((n) => n.id === t.node);
  return join >= 0 && at > join;
}

/** `qa` (G81): set on a QA defect round, the roots of the QA pipelines that found defects. */
/** `defects`: those pipelines' kept defects under fleetd's labels (artifacts.ts labelDefects), set with `qa`. */
/** `dismissed`: the labels a rung dismissed one by one while the round stays open (delta.ts planDismissDefects). */
/** `spec_change` (D-P7): set by a spec change (delta.ts reqsChange) until its check-cards judge decides it. */
export interface RevisionRecord {
  phase: 'reapproval' | 'cards' | 'delta' | 'spent'; carry_snapshot: boolean; qa?: TaskId[];
  defects?: KeptDefect[]; dismissed?: DismissedDefect[];
  spec_change?: { text: string; task: TaskId };
}

export interface DismissedDefect { label: string; by: string; reason: string }

/**
 * D-P7 (owner, 2026-11-15): a spec change is the reviser's word that the requirements and done criteria still hold, so a
 * judge checks it with them in hand: the judge check that leads to the card spawn (check-cards) in the round it opened.
 */
export function specChangeCheck(rev: RevisionRecord | undefined, def: TemplateDef, node: string): boolean {
  if (rev?.spec_change === undefined || rev.phase !== 'cards') return false;
  const n = def.nodes.find((x) => x.id === node);
  return n?.function === 'check' && n.by === 'judge' && successor(def, node)?.function === 'spawn';
}

/** The judge confirmed a spec change keeps the requirements: it goes in the merge report as such. */
function specChangeConfirmed(v: View, c: TemplateNodeCtx): Op[] {
  const sc = revision(v, c.pipeline.root)?.spec_change;
  if (sc === undefined) return [];
  return [{ op: 'append-note', task: c.pipeline.root, key: 'clarifications', value: { text: sc.text, task: sc.task, spec_change: true, judge_confirmed: c.task.id } }];
}

export function revision(v: View, specRoot: TaskId): RevisionRecord | undefined {
  const n = v.task(specRoot).notes;
  return typeof n === 'object' && n !== null ? (n as { revision?: RevisionRecord }).revision : undefined;
}

export const revisionPhase = (v: View, specRoot: TaskId): RevisionRecord['phase'] | undefined => revision(v, specRoot)?.phase;
