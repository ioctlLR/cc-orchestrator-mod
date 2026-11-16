// drain(h, script, opts): drives a TemplateEngine to quiescence the way step 2's scheduler and
// runners will (STEP-1-PLAN.md §2.4 last paragraph): promote, claim every ready task, report it
// started, and answer it from a per-node script; also answers parked `user` checks and waiting
// `external` checks when the script has an answer for them. Deterministic: one task per pass,
// always the first of tasks.ready() (priority DESC, created_at ASC, id ASC; under a FakeClock
// that is id order), then the parked/waiting ones by id.
//
// One pass:
//   1. engine.promote().
//   2. The first ready task (that `only` accepts): engine.claim(id), then
//      handle({ kind: 'started', task, attempt }), then its answer's event (none for `hold`).
//   3. Else the first task, by id, in `needs-approval` performed by `user`, or `running`
//      performed by `external:<n>`, that `only` accepts and that has a scripted answer left:
//      its answer's event (`user` / `external` answers only; no claim, no started).
//   4. Else stop: return the steps taken.
//
// Script lookup: `script['<template>/<node>']` first, then `script['<node>']`; each answer is
// used once, in order. When a ready task's list is exhausted (or absent): with
// `opts.defaults` the default answer below; without it drain throws, naming the node, so an
// unexpected visit fails loudly. Parked user checks and waiting external checks are never
// answered by default: without a scripted answer they stay put and drain stops on them.
//
// Default answers (opts.defaults), by function and performer:
//   check by judge            → verdict accept
//   check by an agent type    → handoff done, review accept
//   check or act by script    → script ok
//   anything else (produce, revise, act by an agent, a judge rung)
//                             → handoff done (a judge-performed non-check: verdict accept)
//
// Artifacts: before sending a handoff or script event, drain stores (FakePorts.setArtifact) a
// value for every name in the task's out_artifacts: the answer's `artifacts[name]` when given,
// else a default: `defects[]` [] (none kept, G81); any other list name (ending in `[]`) `[{ input: '<node>#<task id>' }]` (one
// SpawnItem), otherwise the string '<node>#<task id>'.
//
// Missing event fields are filled: summary '', notes '', citations [], and a user-check's
// `by` is the pipeline's account.

import type { AccountName, CitationGroup, Decision, Outcome, TaskId } from '../../src/domain.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { EngineEvent, TemplateEngine } from '../../src/templates/engine.ts';
import type { FakePorts } from './fake-ports.ts';

export type Answer =
  | { outcome: Outcome; review?: 'accept' | 'changes'; summary?: string; citations?: CitationGroup[];
      artifacts?: Record<string, unknown> }                                             // handoff
  | { decision: Decision; target?: string; notes?: string; revised?: CitationGroup[]; carry_snapshot?: boolean;
      rollback_to?: string; user_only?: boolean; citations?: CitationGroup[] }          // verdict
  | { ok: boolean; report?: string; conflict?: { groups: CitationGroup[] }; reland?: boolean; artifacts?: Record<string, unknown> } // script
  | { user: 'accept' | 'send-back'; notes?: string; by?: AccountName }                  // user-check
  | { external: 'success' | 'failure' }                                                 // external
  | { hold: true }                                         // claim and start, then leave it running
  | { event: (t: TaskRow) => EngineEvent };                // anything else (4d)

export type Script = Record<string, Answer[]>;

export interface DrainOptions {
  /** Answer a ready task whose script is exhausted with the default answer instead of throwing. */
  defaults?: boolean;
  /** Only touch tasks this accepts; the rest are left as they are. */
  only?: (t: TaskRow) => boolean;
  /** Passes before drain gives up and throws (a loop guard). Default 500. */
  maxSteps?: number;
}

export interface DrainStep { task: TaskId; root: TaskId; template: string; node: string; answer: string }

export interface Harness { engine: TemplateEngine; store: Store; ports: FakePorts }

const answerKind = (a: Answer): string =>
  'outcome' in a ? 'handoff' : 'decision' in a ? 'verdict' : 'ok' in a ? 'script'
    : 'user' in a ? 'user-check' : 'external' in a ? 'external' : 'hold' in a ? 'hold' : 'event';

function defaultAnswer(t: TaskRow): Answer {
  const p = t.performer;
  if (p?.kind === 'script') return { ok: true };
  if (p?.kind === 'judge') return { decision: 'accept' };
  if (t.fn === 'check') return { outcome: 'done', review: 'accept' };
  return { outcome: 'done' };
}

function fillArtifacts(h: Harness, t: TaskRow, given: Record<string, unknown> | undefined): void {
  for (const name of t.out_artifacts) {
    // A defects list (G81) defaults to none kept, so a default QA run releases plainly.
    const value = given && Object.hasOwn(given, name) ? given[name] : name === 'defects[]' ? []
      : name.endsWith('[]') ? [{ input: `${t.node}#${t.id}` }] : `${t.node}#${t.id}`;
    h.ports.setArtifact(t.id, name, value);
  }
}

/** The event an answer sends for task t (undefined for `hold`). Stores the declared artifacts first. */
export function toEvent(h: Harness, t: TaskRow, a: Answer): EngineEvent | undefined {
  if ('hold' in a) return undefined;
  if ('event' in a) return a.event(t);
  if ('outcome' in a) {
    fillArtifacts(h, t, a.artifacts);
    return { kind: 'handoff', task: t.id, outcome: a.outcome, review: a.review, summary: a.summary ?? '',
      citations: a.citations ?? [] };
  }
  if ('decision' in a) {
    return { kind: 'verdict', task: t.id, decision: a.decision, target: a.target, notes: a.notes ?? '',
      revised: a.revised, carry_snapshot: a.carry_snapshot, rollback_to: a.rollback_to, user_only: a.user_only,
      citations: a.citations ?? [] };
  }
  if ('ok' in a) {
    fillArtifacts(h, t, a.artifacts);
    return { kind: 'script', task: t.id, ok: a.ok, report: a.report, conflict: a.conflict, ...(a.reland !== undefined ? { reland: a.reland } : {}) };
  }
  if ('user' in a) {
    const account = h.store.pipelines.get(t.root)?.account;
    if (account === undefined && a.by === undefined) throw new Error(`drain: task ${t.id} has no pipeline`);
    return { kind: 'user-check', task: t.id, decision: a.user, notes: a.notes, by: a.by ?? (account as AccountName) };
  }
  return { kind: 'external', task: t.id, status: a.external };
}

/**
 * Promote, then claim one ready task, report it started and answer it. The task must be ready
 * after the promote (throws otherwise). For a parked user check or a waiting external check use
 * answer() instead.
 */
export async function step(h: Harness, task: TaskId, a: Answer): Promise<void> {
  h.engine.promote();
  const t = h.store.tasks.get(task);
  if (!t) throw new Error(`step: unknown task ${task}`);
  if (t.state !== 'ready') throw new Error(`step: task ${task} (${t.node}) is ${t.state}, not ready`);
  const { attempt } = h.engine.claim(task);
  await h.engine.handle({ kind: 'started', task, attempt });
  const ev = toEvent(h, h.store.tasks.get(task) as TaskRow, a);
  if (ev) await h.engine.handle(ev);
}

/** Send an answer's event for a task without claiming it (user checks, external checks). */
export async function answer(h: Harness, task: TaskId, a: Answer): Promise<void> {
  const t = h.store.tasks.get(task);
  if (!t) throw new Error(`answer: unknown task ${task}`);
  const ev = toEvent(h, t, a);
  if (ev) await h.engine.handle(ev);
}

function take(script: Script, t: TaskRow): Answer | undefined {
  for (const k of [`${t.template}/${t.node}`, t.node]) {
    const list = script[k];
    if (list && list.length > 0) return list.shift();
  }
  return undefined;
}

function hasScripted(script: Script, t: TaskRow): boolean {
  return [`${t.template}/${t.node}`, t.node].some((k) => (script[k]?.length ?? 0) > 0);
}

/** Drive the engine until nothing it can answer is left (see the header). Mutates `script`. */
export async function drain(h: Harness, script: Script = {}, opts: DrainOptions = {}): Promise<DrainStep[]> {
  const only = opts.only ?? (() => true);
  const max = opts.maxSteps ?? 500;
  const steps: DrainStep[] = [];
  for (let pass = 0; ; pass++) {
    if (pass >= max) throw new Error(`drain: still busy after ${max} passes (a loop?)`);
    h.engine.promote();

    const ready = h.store.tasks.ready().find(only);
    if (ready) {
      let a = take(script, ready);
      if (a === undefined) {
        if (!opts.defaults) {
          throw new Error(`drain: no answer scripted for ${ready.template}/${ready.node} (task ${ready.id})`);
        }
        a = defaultAnswer(ready);
      }
      if ('user' in a || 'external' in a) {
        throw new Error(`drain: ${answerKind(a)} answer for ready task ${ready.template}/${ready.node} (${ready.id})`);
      }
      const { attempt } = h.engine.claim(ready.id);
      await h.engine.handle({ kind: 'started', task: ready.id, attempt });
      const ev = toEvent(h, h.store.tasks.get(ready.id) as TaskRow, a);
      if (ev) await h.engine.handle(ev);
      steps.push({ task: ready.id, root: ready.root, template: ready.template, node: ready.node, answer: answerKind(a) });
      continue;
    }

    const waiting = waitingTasks(h.store).find((t) => only(t) && hasScripted(script, t));
    if (waiting) {
      const a = take(script, waiting) as Answer;
      const wantUser = waiting.performer?.kind === 'user';
      if (wantUser ? !('user' in a) : !('external' in a)) {
        throw new Error(`drain: ${answerKind(a)} answer for ${waiting.performer?.kind} check ${waiting.template}/${waiting.node} (${waiting.id})`);
      }
      const ev = toEvent(h, waiting, a);
      if (ev) await h.engine.handle(ev);
      steps.push({ task: waiting.id, root: waiting.root, template: waiting.template, node: waiting.node, answer: answerKind(a) });
      continue;
    }

    return steps;
  }
}

/** Parked user checks and waiting external checks, by id. */
function waitingTasks(store: Store): TaskRow[] {
  const ids = store.db.prepare("SELECT id FROM tasks WHERE state IN ('needs-approval', 'running') ORDER BY id")
    .all() as { id: number }[];
  const out: TaskRow[] = [];
  for (const { id } of ids) {
    const t = store.tasks.get(Number(id));
    if (!t) continue;
    if (t.state === 'needs-approval' && t.performer?.kind === 'user') out.push(t);
    else if (t.state === 'running' && t.performer?.kind === 'external') out.push(t);
  }
  return out;
}
