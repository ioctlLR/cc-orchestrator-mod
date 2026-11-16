// The escalation ladder for escalations and questions (STEP-1-PLAN.md §3 Item 4 "4d", §7 G19,
// G35; DESIGN.md §3 Accounts, §4 Escalation, Routing, States, Commits and snapshots, §10
// fleet_verdict, fleet_escalate, fleet_answer). The rules are pinned in the header of
// test/templates/ladder.test.ts. Pure deciders returning Plans; the engine applies them.
//
// A rung is carried out by a rung node (G19): node '@escalation' or '@question' of the escalated
// (or asking) task's own pipeline, fn 'check', no template node, no deps, whose `trigger` links
// it to its record ({ escalation: id } or { question: id }). The engine creates rung nodes for
// the 'escalate', 'ladder-open', 'ask' and 'climb' ops.

import type { FleetConfig } from '../config/types.ts';
import { TERMINAL, type AccountName, type RoundName, type Rung, type TaskId } from '../domain.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from './engine.ts';
import type { NodeCtx } from './plain.ts';
import type { LadderRecord, Op, Plan, View } from './plan.ts';
import { isLiveWorker } from './walk.ts';

export const ESCALATION_NODE = '@escalation';
export const QUESTION_NODE = '@question';

// ---- the ladder's shape (§4 Escalation) ----

/** §4 Routing: an escalation enters at fleetd; a question skips it and starts at the judge. */
export function entryRung(kind: 'escalation' | 'question'): Rung {
  return kind === 'question' ? 'judge' : 'fleetd';
}

/** §4 Escalation: fleetd → judge → fable → user; the judge may mark it user-only and skip Fable. */
export function nextRung(from: Rung, o: { user_only?: boolean } = {}): Rung {
  switch (from) {
    case 'fleetd': return 'judge';
    case 'judge': return o.user_only === true ? 'user' : 'fable';
    case 'fable': return 'user';
    case 'user': throw new Error('the user is the top of the ladder');
  }
}

const ORDER: readonly Rung[] = ['fleetd', 'judge', 'fable', 'user'];

/** Whether `to` is above `from` on the ladder (a climb never goes down or stays). */
export function isAbove(to: Rung, from: Rung): boolean {
  return ORDER.indexOf(to) > ORDER.indexOf(from);
}

/** §3 Accounts: what reaches the user rung goes to the engineer account; with none, the pipeline's. */
export function userRungAccount(cfg: FleetConfig, account: AccountName): AccountName {
  const engineer = [...cfg.accounts.values()].find((a) => a.engineer === true);
  return engineer?.name ?? account;
}

/**
 * Where an escalation lands after fleetd's rules (§4 Escalation; G35): they act on the trigger
 * only and settle none of step 1's triggers but dep-failed on a cancelled dep (routing.ts settles
 * that before escalating), so every other trigger (an external check's failure included, G22 as
 * ruled for 4d) climbs to the judge in the same transaction; a harness failure goes to the user (isHarness).
 */
export function fleetdRung(trigger: unknown): Rung {
  return isHarness(trigger) ? 'user' : nextRung('fleetd');
}

/**
 * A harness failure (the fleet's own launch or config, not the task's work) goes to the user before any model rung
 * (owner, 2026-11-08): a judge or Fable cannot fix fleet config, and pipeline 12 spent $1.39 learning that.
 */
export function isHarness(trigger: unknown): boolean {
  const t = trigger as { kind?: unknown; failure?: unknown } | null;
  return t !== null && typeof t === 'object' && t.kind === 'attempts' && t.failure === 'harness';
}

/**
 * Owner, 2026-11-10: what the fleet cannot fix comes to the user. Once a pipeline's node has escalated this many
 * times, its next escalation lands on the user (pipeline 45 looped through 128 judge accepts on a red pre-judge).
 */
export const MAX_ESCALATIONS_PER_NODE = 3;

/** The rung after the per-node cap: the user once `prior` escalations of the same pipeline node exist. */
export function cappedRung(rung: Rung, prior: number): Rung {
  return prior >= MAX_ESCALATIONS_PER_NODE ? 'user' : rung;
}

/** The rung an escalation entering at `entry` lands on (fleetd's rules applied). */
export function landingRung(trigger: unknown, entry: Rung = entryRung('escalation')): Rung {
  return entry === 'fleetd' ? fleetdRung(trigger) : entry;
}

// ---- rung nodes ----

export function isRungNode(t: Pick<TaskRow, 'node'>): boolean {
  return t.node === ESCALATION_NODE || t.node === QUESTION_NODE;
}

/** The record a rung node carries out, from its trigger link. */
export function recordOf(t: TaskRow): LadderRecord {
  const link = (t.trigger ?? {}) as { escalation?: number; question?: number };
  if (typeof link.escalation === 'number') return { kind: 'escalation', id: link.escalation };
  if (typeof link.question === 'number') return { kind: 'question', id: link.question };
  throw new Error(`task ${t.id} (${t.node}) carries no escalation or question record (the 4d ladder, G19)`);
}

/** End a rung node: its attempt ends as any worker's; a parked user rung is answered first. */
export function closeRung(t: TaskRow, reason: string): Op[] {
  switch (t.state) {
    case 'running': return [{ op: 'end-attempt', task: t.id, end: { state: 'done' } }, { op: 'state', task: t.id, to: 'done', reason }];
    case 'needs-approval': return [{ op: 'state', task: t.id, to: 'running', reason }, { op: 'state', task: t.id, to: 'done', reason }];
    case 'queued': case 'ready': case 'assigned': return [{ op: 'state', task: t.id, to: 'cancelled', reason }];
    default: return [];
  }
}

/** Cancel a superseded task (a rung node whose record closed, a spec node a delta replaces): a live worker is stopped. */
export function supersedeTask(t: TaskRow, reason: string): Op[] {
  if (TERMINAL.has(t.state)) return [];
  const live = isLiveWorker(t);
  return [
    ...(live ? [{ op: 'end-attempt', task: t.id, end: { state: 'cancelled', ended_by: 'superseded' } } as Op] : []),
    { op: 'state', task: t.id, to: 'cancelled', reason },
    ...(live ? [{ op: 'stop', task: t.id, why: 'superseded' } as Op] : []),
  ];
}

/** A user rung node newly ready: parked in needs-approval with an issue for the engineer account (§3, §9). */
export function planRungEntry(v: View, c: NodeCtx): Plan {
  const id = c.task.id;
  const kind = c.task.node === QUESTION_NODE ? 'question' : 'escalation';
  return [
    { op: 'state', task: id, to: 'assigned', reason: 'entered by fleetd' },
    { op: 'state', task: id, to: 'running', reason: 'entered by fleetd' },
    { op: 'state', task: id, to: 'needs-approval', reason: `the ${kind} reached the user` },
    { op: 'write-report', task: id },
    { op: 'raise-issue', issue: {
      account: userRungAccount(v.cfg, c.pipeline.account), root: c.pipeline.root, kind,
      title: `${kind === 'question' ? 'Question' : 'Escalation'}: ${c.def.name}`,
      text: `Pipeline ${c.pipeline.root} (${c.def.name}) needs your decision (task ${id}).`,
    } },
  ];
}

// ---- events on rung nodes ----

type RungEvent = Extract<EngineEvent, { kind: 'verdict' | 'escalate' | 'user-check' | 'handoff' | 'script' | 'external' }>;

/** A rung's answer to an escalation: accept retries, send-back supersedes, escalate climbs. */
export function planRungEvent(v: View, c: NodeCtx, ev: RungEvent): Plan {
  const rec = recordOf(c.task);
  const rung = rungOf(v, rec);
  switch (ev.kind) {
    case 'verdict': {
      requireState(c.task, 'running', 'verdict');
      if (rec.kind !== 'escalation') throw new Error(`verdict on question rung ${c.task.id}: a question is answered (fleet_answer) or escalated`);
      if (ev.decision === 'accept') return resolveAccept(v, c.task, rec, rung, ev.rollback_to, notesText(ev.notes));
      if (ev.decision === 'send-back') return resolveSendBack(v, c.task, rec, rung, ev.target, ev.rollback_to, notesText(ev.notes));
      if (ev.decision === 'escalate') return [...closeRung(c.task, 'escalated'), { op: 'climb', record: rec, to: nextRung(rung, { user_only: ev.user_only }) }];
      throw new Error(`verdict ${ev.decision} on rung ${c.task.id} is routed by delta.ts`);
    }
    case 'escalate': {  // fleet_escalate from a rung (Fable's, a judge's on a question)
      requireState(c.task, 'running', 'escalate');
      const to = ev.to ?? nextRung(rung);
      if (!isAbove(to, rung)) throw new Error(`escalate from the ${rung} rung to ${to}: a climb goes up the ladder`);
      return [...closeRung(c.task, `escalated: ${ev.reason}`), { op: 'climb', record: rec, to }];
    }
    case 'user-check': {
      requireState(c.task, 'needs-approval', 'user-check');
      if (rec.kind !== 'escalation') throw new Error(`user-check on question rung ${c.task.id}: the user answers it (fleet_answer)`);
      if (ev.decision !== 'accept') throw new Error(`a user send-back on rung ${c.task.id} is not routed in step 1`);
      return resolveAccept(v, c.task, rec, rung, undefined, ev.notes ?? '', ev.by);
    }
    default:
      throw new Error(`${ev.kind} for rung node ${c.task.id}: a rung ends with a verdict, an answer or an escalation`);
  }
}

/**
 * Accept: a retry of the escalated task (escalated → queued, its next claim n+1), after the
 * rollback when the verdict names one; for a failed effect (ruling 3) the effect is re-issued.
 */
function resolveAccept(v: View, node: TaskRow, rec: LadderRecord, rung: Rung, rollback: string | undefined, notes: string, by?: string): Plan {
  const head: Op[] = [...closeRung(node, `${rung} accepted`), { op: 'resolve', record: rec, resolution: { decision: 'accept', by: rung, notes } }];
  return [...head, ...retryEscalated(v, node, rec, rung, rollback, notes, by)];
}

/**
 * What a rung's accept does after the rung closes: a failed effect is re-issued, else the escalated task is retried
 * (with one more round when a round limit raised it). Also the tail of a partial dismissal (delta.ts planDismissDefects).
 */
/** `by`: the person's account at the user rung, so a grant names who granted it as /fleet retry's does; else the rung. */
export function retryEscalated(v: View, node: TaskRow, rec: LadderRecord, rung: Rung, rollback: string | undefined, notes: string, by: string = rung): Op[] {
  const esc = escalationRow(v, rec);
  const e = v.task(esc.task);
  const effect = (esc.trigger as { kind?: string; op?: Op } | null);
  if (effect?.kind === 'effect' && effect.op !== undefined) return [effect.op];
  if (e.state !== 'escalated') throw new Error(`accept on rung ${node.id}: task ${e.id} is ${e.state}, not escalated`);
  const retry: Op[] = [
    ...grantRound(v, e, effect, by, rec),
    // Always written, so an earlier accept's notes never reach a later attempt (first-turn.ts quotes them).
    { op: 'patch-notes', task: e.id, patch: { guidance: notes !== '' ? { by: rung, notes } : null } } as Op,
    ...requeue(e, `retry: ${rung} accepted`),
  ];
  return withRollback(v, e, rollback, retry);
}

/**
 * Why a rung's accept cannot be routed (retryEscalated throws), or null: a failed effect is re-issued; anything else
 * needs its task still escalated. The socket's accept checks it first (409, not a hidden 500).
 */
export function acceptRefusal(trigger: unknown, escalatedState: TaskRow['state'] | undefined, task: TaskId): string | null {
  const t = trigger as { kind?: string; op?: unknown } | null;
  if (t?.kind === 'effect' && t.op !== undefined) return null;
  return escalatedState === 'escalated' ? null : `task ${task} is ${escalatedState ?? 'gone'}, not escalated, so there is nothing to retry; cancel the pipeline or leave it`;
}

/**
 * Why a partial dismissal cannot be routed, or null. It retries the escalated task as accept does (acceptRefusal), but a
 * refused card delta's escalation retries by re-issuing the same delivery, which would be refused again: dismiss all there.
 */
export function partialDismissRefusal(trigger: unknown, escalatedState: TaskRow['state'] | undefined, task: TaskId): string | null {
  const t = trigger as { kind?: string; op?: { op?: unknown } } | null;
  if (t?.kind === 'effect' && t.op?.op === 'deliver-delta') return 'this escalation is a refused card delta: retrying it re-delivers the same delta, so only dismissing every kept defect, or accepting, is routable here';
  return acceptRefusal(trigger, escalatedState, task);
}

/**
 * Owner, 2026-11-15: a retry of a rounds-exhausted escalation grants exactly one more round of that kind to the escalated
 * task's pipeline, so the retried check or join proceeds as a normal round instead of hitting the same limit and climbing
 * the ladder again. Recorded on the pipeline root's notes (`round_grants`, for the merge report); D-P17's per-node
 * escalation cap (D-P17) sends a node's 4th and later escalations to the user rung, so past three only the person grants.
 * A person's `/fleet retry` of the escalated task grants one the same way, `by` their account (routing.ts planRetry).
 */
export function grantRound(v: View, e: TaskRow, trigger: { kind?: string; round?: unknown } | null, by: string, rec: LadderRecord): Op[] {
  if (trigger?.kind !== 'rounds' || !ROUNDS.includes(trigger.round as RoundName)) return [];
  const round = trigger.round as RoundName;
  const prior = (v.task(e.root).notes as { round_grants?: unknown } | null)?.round_grants;
  return [{ op: 'grant-round', root: e.root, round },
    { op: 'patch-notes', task: e.root, patch: { round_grants: [...(Array.isArray(prior) ? prior : []), { round, by, escalation: rec.id }] } }];
}

const ROUNDS: readonly RoundName[] = ['test', 'review', 'qa'];

/** Send-back from a rung: the target node (of the escalated task's template) supersedes the task. */
function resolveSendBack(v: View, node: TaskRow, rec: LadderRecord, rung: Rung, target: string | undefined, rollback: string | undefined,
  notes: string): Plan {
  const esc = escalationRow(v, rec);
  const e = v.task(esc.task);
  const trigger = esc.trigger as { kind?: string; op?: Op } | null;
  if (trigger?.kind === 'effect' && trigger.op?.op === 'deliver-delta') return deltaSendBack(v, node, rec, rung, e, trigger.op, target, notes);
  // Ruling (3d review): a failed effect's escalation, or one on a pipeline root, has no node to send back to.
  if (trigger?.kind === 'effect' || e.id === e.root) {
    throw new Error(`send-back from rung ${node.id}: escalation ${esc.id} is a failed effect on task ${e.id}; `
      + 'accept (re-issue the effect) or escalate instead');
  }
  const def = v.def(e.root);
  if (target === undefined || !def.nodes.some((n) => n.id === target)) {
    throw new Error(`send-back from rung ${node.id} to ${String(target)}: not a node of ${def.name}`);
  }
  const ops: Op[] = [...closeRung(node, `${rung} sent back to ${target}`),
    { op: 'resolve', record: rec, resolution: { decision: 'send-back', by: rung, target } }];
  if (!TERMINAL.has(e.state)) {
    ops.push({ op: 'state', task: e.id, to: 'cancelled', reason: `superseded by ${target} (§4 States)` });
  }
  return [...ops, ...withRollback(v, e, rollback, [{ op: 'append', after: node.id, node: target, fields: { notes: { send_back: notes, from: node.id } } }])];
}

/**
 * 3h (ruling): a refused delta sent back re-runs its decompose (the task holding it) in the same revision round, the
 * round back at phase 'cards' and the rung's notes on the new instance; the escalation is resolved.
 */
function deltaSendBack(v: View, node: TaskRow, rec: LadderRecord, rung: Rung, e: TaskRow, op: Extract<Op, { op: 'deliver-delta' }>,
  target: string | undefined, notes: string): Plan {
  if (target !== e.node) throw new Error(`send-back from rung ${node.id} to ${String(target)}: a refused delta goes back to ${e.node}`);
  const specNotes = v.task(op.spec).notes as { revision?: Record<string, unknown> } | null;
  return [...closeRung(node, `${rung} sent back to ${target}`),
    { op: 'resolve', record: rec, resolution: { decision: 'send-back', by: rung, target } },
    { op: 'patch-notes', task: op.spec, patch: { revision: { ...specNotes?.revision, phase: 'cards' } } },
    { op: 'append', after: node.id, node: target, fields: { notes: { send_back: notes, from: node.id } } }];
}

/**
 * A retry of a task (a rung's accept, a revision's retry, `/fleet retry`): back to queued, a new
 * start (steered). Ruled: a retry is a choice to spend one more attempt, so a task whose failed
 * attempts reached max_attempts gets max_attempts raised to one past them; failed_attempts is
 * never reset (it stays the attempts rows' count).
 */
export function requeue(t: TaskRow, reason: string): Op[] {
  return [
    ...(t.failed_attempts >= t.max_attempts ? [{ op: 'set', task: t.id, fields: { max_attempts: t.failed_attempts + 1 } } as Op] : []),
    { op: 'state', task: t.id, to: 'queued', reason },
    { op: 'steer', task: t.id },
  ];
}

/** §4 Commits: a rollback_to must belong to the pipeline; what waits on it follows the reset. */
export function withRollback(v: View, t: TaskRow, ref: string | undefined, then: Plan): Plan {
  if (ref === undefined) return then;
  if (!v.ownsRef(t.root, ref)) throw new Error(`rollback_to ${ref} does not belong to pipeline ${t.root}`);
  return [{ op: 'snapshot-reset', task: t.id, root: t.root, to: ref, then }];
}

// ---- questions (§4 Routing, §6 fleet_ask) ----

/** fleet_ask: the worker parks in needs-input (its attempt goes on) and the question starts at the judge, or at the
 *  node's `ask_rung` (D-P7: the spec writer's questions go to Fable). */
export function planQuestion(c: NodeCtx, ev: Extract<EngineEvent, { kind: 'question' }>): Plan {
  requireState(c.task, 'running', 'question');
  return [
    { op: 'state', task: c.task.id, to: 'needs-input', reason: 'asked a question' },
    { op: 'ask', task: c.task.id, question: ev.question, citations: ev.citations, rung: c.node?.ask_rung ?? entryRung('question') },
  ];
}

/** An answer: the question answered by that rung, its rung node ended, the asker running with it. */
export function planAnswer(v: View, ev: Extract<EngineEvent, { kind: 'answer' }>): Plan {
  const q = v.question(ev.question);
  if (!q) throw new Error(`answer: unknown question ${ev.question}`);
  if (q.state !== 'open') throw new Error(`answer: question ${q.id} is ${q.state}`);
  const asker = v.task(q.task);
  requireState(asker, 'needs-input', 'answer');
  const node = openRungNode(v, asker.root, QUESTION_NODE, { kind: 'question', id: q.id });
  return [
    { op: 'resolve', record: { kind: 'question', id: q.id }, resolution: ev.answer, by: ev.by },
    ...(node ? closeRung(node, `answered by ${ev.by}`) : []),
    { op: 'state', task: asker.id, to: 'running', reason: `answer from ${ev.by}` },
    { op: 'deliver-answer', task: asker.id, answer: ev.answer },
  ];
}

// ---- helpers ----

function rungOf(v: View, rec: LadderRecord): Rung {
  const row = rec.kind === 'escalation' ? v.escalation(rec.id) : v.question(rec.id);
  if (!row || row.state !== 'open') throw new Error(`${rec.kind} ${rec.id} is not open (the 4d ladder, G19)`);
  return row.rung;
}

function escalationRow(v: View, rec: LadderRecord) {
  const row = rec.kind === 'escalation' ? v.escalation(rec.id) : undefined;
  if (!row) throw new Error(`no escalation ${rec.id}`);
  return row;
}

/** The record's rung node that is not yet terminal. */
export function openRungNode(v: View, root: TaskId, node: string, rec: LadderRecord): TaskRow | undefined {
  const linked = (t: TaskRow): boolean => (t.trigger as Record<string, unknown> | null)?.[rec.kind] === rec.id;
  return v.nodes(root).find((t) => t.node === node && !TERMINAL.has(t.state) && linked(t));
}

function requireState(t: TaskRow, state: TaskRow['state'], what: string): void {
  if (t.state !== state) throw new Error(`${what} for task ${t.id} (${t.node}), which is ${t.state}, not ${state}`);
}

/** G21's notes are text or { kind, text }. */
export function notesText(notes: string | { text: string } | undefined): string {
  return typeof notes === 'string' ? notes : notes?.text ?? '';
}
