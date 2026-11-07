// result-tools: fleetd's two result tools for local workers (STEP-2-PLAN §2.2, §3 1b;
// DESIGN §2a X6, §4a, §10).
//
// fleet_handoff and fleet_escalate replace ESA's report_result. The schemas are plain JSON
// Schema (no if/then, oneOf, anyOf: zod's fromJSONSchema throws on if/then and mishandles
// oneOf beside type: 'object'), so pi can check the worker's arguments before the call
// reaches fleetd's gate. The outcome set is fleetd's (done, blocked, gave-up), never ESA's.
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
    outcome: { type: 'string', enum: ['done', 'blocked', 'gave-up'] },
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
 * The job's two result tools, fleet_handoff then fleet_escalate. With review: true (the task's
 * node is a `check`, i.e. a review task), fleet_handoff REQUIRES `review`; otherwise `review`
 * is optional (DESIGN §10: "required from a review task and ignored elsewhere").
 */
export function resultTools(o: { review: boolean }): ResultTool[] {
  const handoff = { ...HANDOFF, required: o.review ? [...HANDOFF.required, 'review'] : [...HANDOFF.required] };
  return [
    {
      name: 'fleet_handoff',
      schema: handoff,
      description: `End the job with its outcome: done, blocked or gave-up; a summary (at most ${CAPS.summary} characters); the citations for it (each note at most ${CAPS.note}). A call over a cap is refused: call again with shorter text.`,
    },
    {
      name: 'fleet_escalate',
      schema: ESCALATE,
      description: `End the job by escalating it, with the reason (at most ${CAPS.reason} characters) and the citations for it. A call over a cap is refused: call again with shorter text.`,
    },
  ];
}

/** resultTools({ review: false }), for callers with no task at hand. */
export const RESULT_TOOLS: ResultTool[] = resultTools({ review: false });
