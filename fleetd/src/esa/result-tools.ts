// result-tools: fleetd's result tools for local workers (STEP-2-PLAN §2.2, §3 1b;
// DESIGN §2a X6, §4a, §10).
//
// fleet_handoff and fleet_escalate replace ESA's report_result. The schemas are plain JSON
// Schema (no if/then, oneOf, anyOf: zod's fromJSONSchema throws on if/then and mishandles
// oneOf beside type: 'object'), so pi can check the worker's arguments before the call
// reaches fleetd's gate. The outcome set is fleetd's (done, blocked, gave-up, returned), never ESA's.
// fleetd's citations are groups with a header (DESIGN §4a, §10; ESA's flat form is refused here);
// every object refuses unknown keys (a typo such as `next_step` must not silently drop a field); bounds,
// header word caps and file existence are the gate's citation validator's job, not the schema's.
// Prose fields carry a maxLength (CAPS): local models ignore word limits in a prompt (model role bench,
// 2026-11-06), and pi refuses an over-long call back to the worker, which rewrites it shorter in its own turn.

/** Character caps on local workers' prose (about 6 characters a word); the prompts state the word counts. */
export const CAPS = { summary: 1000, next_steps: 600, reason: 1000, note: 300 } as const;

import type { ResultTool } from 'external-subagents/core';

/** A fleetd citation (DESIGN §4a): a file, optionally a line range, audio seconds, an image region, a note. */
const CITATION = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    lines: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
    seconds: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
    region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
    note: { type: 'string', maxLength: CAPS.note },
  },
  required: ['path'],
  additionalProperties: false,
} as const;

/** A group of citations under a header (DESIGN §4a, domain.ts CitationGroup). */
const GROUP = {
  type: 'object',
  properties: { header: { type: 'string', minLength: 1 }, citations: { type: 'array', items: CITATION } },
  required: ['header', 'citations'],
  additionalProperties: false,
} as const;

const HANDOFF = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['done', 'blocked', 'gave-up', 'returned'] },
    summary: { type: 'string', minLength: 1, maxLength: CAPS.summary },
    next_steps: { type: 'string', maxLength: CAPS.next_steps },
    review: { type: 'string', enum: ['accept', 'changes'] },
    citations: { type: 'array', items: GROUP },
  },
  required: ['outcome', 'summary', 'citations'],
  additionalProperties: false,
} as const;

const ESCALATE = {
  type: 'object',
  properties: {
    reason: { type: 'string', minLength: 1, maxLength: CAPS.reason },
    to: { type: 'string', enum: ['fable', 'user'] },
    citations: { type: 'array', items: GROUP },
  },
  required: ['reason', 'citations'],
  additionalProperties: false,
} as const;

/**
 * D-P19(2): fleet_verdict as plain JSON Schema. `notes` is a string (VerdictNotes' other form needs anyOf); a
 * spec-revision names its kind in `notes_kind`, and verdictInput maps the pair to { kind, text } before the gate.
 */
const VERDICT = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: ['accept', 'send-back', 'spec-revision', 'escalate', 'dismiss-defects'] },
    target: { type: 'string', minLength: 1 },
    notes: { type: 'string', minLength: 1, maxLength: CAPS.reason },
    notes_kind: { type: 'string', enum: ['clarification', 'spec-change', 'reqs-change'] },
    revised: { type: 'array', items: GROUP },
    carry_snapshot: { type: 'boolean' },
    rollback_to: { type: 'string', minLength: 1 },
    user_only: { type: 'boolean' },
    defects: { type: 'array', items: { type: 'string' } },
    citations: { type: 'array', items: GROUP },
  },
  required: ['decision', 'notes', 'citations'],
  additionalProperties: false,
} as const;

const ANSWER = {
  type: 'object',
  properties: { answer: { type: 'string', minLength: 1, maxLength: CAPS.reason }, citations: { type: 'array', items: GROUP } },
  required: ['answer', 'citations'],
  additionalProperties: false,
} as const;

/** A local fleet_verdict's arguments as the gate and the engine read them: `notes_kind` folded into `notes`. */
export function verdictInput(x: Record<string, unknown>): Record<string, unknown> {
  const { notes_kind: kind, ...rest } = x;
  return kind === 'clarification' || kind === 'spec-change' || kind === 'reqs-change' ? { ...rest, notes: { kind, text: x.notes } } : rest;
}

/**
 * The job's result tools, in this order, those of `tools` (default fleet_handoff and fleet_escalate; D-P19(2): the
 * type's offered fleet tools): fleet_handoff, fleet_escalate, fleet_verdict, fleet_answer. With review: true (the
 * task's node is a `check`, i.e. a review task), fleet_handoff REQUIRES `review`; otherwise `review` is optional
 * (DESIGN §10: "required from a review task and ignored elsewhere").
 */
export function resultTools(o: { review: boolean; tools?: readonly string[] }): ResultTool[] {
  const handoff = { ...HANDOFF, required: o.review ? [...HANDOFF.required, 'review'] : [...HANDOFF.required] };
  const all: ResultTool[] = [
    {
      name: 'fleet_handoff',
      schema: handoff,
      description: `End the job with its outcome: done, blocked, gave-up, or returned (only where you work from a person's requirements: they go back to the person with your questions, in the summary); a summary (at most ${CAPS.summary} characters); the citations for it (each note at most ${CAPS.note}). A call over a cap is refused: call again with shorter text.`,
    },
    {
      name: 'fleet_escalate',
      schema: ESCALATE,
      description: `End the job by escalating it, with the reason (at most ${CAPS.reason} characters) and the citations for it. A call over a cap is refused: call again with shorter text.`,
    },
    {
      name: 'fleet_verdict',
      schema: VERDICT,
      description: `End the job with your verdict at a gate or a revision: accept, send-back (with \`target\`, the node it goes back to), spec-revision (with \`notes_kind\`: clarification when the spec stands, spec-change when the spec changes but the person's requirements and done criteria do not, reqs-change when those change and the person re-approves; \`revised\` citing the revised file and \`carry_snapshot\`), escalate, or dismiss-defects (Fable's rung only, in a QA defect round: \`notes\` the reason; \`defects\` the labels of the kept defects that need no card, e.g. ["D2"]; with every kept defect dismissed, or \`defects\` left out, the spec goes to merge approval, otherwise the escalated task is retried with those marked dismissed); \`notes\` (at most ${CAPS.reason} characters) for the reasons; \`rollback_to\` a snapshot ref or \`gate\`; \`user_only\` true with escalate (judge rung only) skips Fable; and the citations.`,
    },
    {
      name: 'fleet_answer',
      schema: ANSWER,
      description: `End the job by answering the question you were launched for (at most ${CAPS.reason} characters), with the citations the answer rests on.`,
    },
  ];
  const want = o.tools ?? ['fleet_handoff', 'fleet_escalate'];
  return all.filter((t) => want.includes(t.name));
}

/** resultTools({ review: false }), for callers with no task at hand. */
export const RESULT_TOOLS: ResultTool[] = resultTools({ review: false });
