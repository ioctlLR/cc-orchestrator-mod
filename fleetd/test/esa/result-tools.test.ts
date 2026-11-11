// Sub-item 1b, part 1: fleetd's result tools for local workers (STEP-2-PLAN §2.2, §3 1b; DESIGN §2a X6, §4a, §10).
//
// Seam the implementer provides, in src/esa/result-tools.ts (no other imports needed than these types):
//
//   import type { ResultTool } from 'external-subagents/core';
//   /** The job's two result tools, fleet_handoff then fleet_escalate. With review: true (the task's node is a
//    *  `check`, i.e. a review task), fleet_handoff REQUIRES `review`; otherwise `review` is optional (§10:
//    *  "required from a review task and ignored elsewhere"). */
//   export function resultTools(o: { review: boolean }): ResultTool[];
//   /** resultTools({ review: false }), for callers with no task at hand. */
//   export const RESULT_TOOLS: ResultTool[];
//
// Each ResultTool is { name, schema, description }: `schema` a plain JSON object schema ({ type: 'object', ... },
// ESA's own check), JSON-serialisable (ESA writes it to a file the pi extension reads back), `description` non-empty.
// Plain JSON Schema keywords only: no if/then, oneOf or anyOf (zod's fromJSONSchema throws on if/then and
// mishandles oneOf beside type: 'object'). With review: true, 'review' is in fleet_handoff's `required`
// unconditionally, whatever the outcome (G91, accepted: result tools per task; routing.ts:75 stays a backstop).
//
// Argument shapes the schemas must accept and refuse (pi checks the arguments against the schema before the call
// reaches fleetd's gate, so a malformed result is corrected in the worker's own turn rather than ending the job):
//   fleet_handoff  { outcome: 'done'|'blocked'|'gave-up', summary: string, next_steps?: string,
//                    review?: 'accept'|'changes', citations: Group[] }          (§10; outcome set X6, never ESA's)
//   fleet_escalate { reason: string, citations: Group[] }                       (§10, local workers: no `to`)
//   Group          { header: string, citations: Citation[] }                    (§4a; domain.ts CitationGroup)
//   Citation       { path: string, lines?: [int,int][], seconds?: [number,number][],
//                    region?: [n,n,n,n], note?: string }                         (§4a; `rev` is fleetd's to pin)
// ESA's flat ask_parent form ({ path, lines: "12-40" } with no group; DESIGN §4a, §10) is refused here: fleetd's own tools
// carry groups. Bounds, header word caps and file existence are the gate's citation validator's job, not the
// schema's, so nothing below pins them. pi coerces strings to numbers before validating, so the refusal of
// lines [['1', '2']] below holds at the schema level only, not in a live job.
//
// The tests check behaviour by validating sample arguments against the JSON-round-tripped schema with zod's
// z.fromJSONSchema (zod is a fleetd dependency), not the schema's spelling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import type { ResultTool } from 'external-subagents/core';
import { CAPS, RESULT_TOOLS, resultTools, verdictInput } from '../../src/esa/result-tools.ts';

function tool(tools: ResultTool[], name: string): ResultTool {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `result tool ${name} missing`);
  return t;
}

/** Whether `args` passes the tool's schema as ESA hands it to pi (through JSON). */
function accepts(t: ResultTool, args: unknown): boolean {
  const schema = JSON.parse(JSON.stringify(t.schema)) as Parameters<typeof z.fromJSONSchema>[0];
  return z.fromJSONSchema(schema).safeParse(args).success;
}

const GROUP = { header: 'The change and its test', citations: [{ path: 'src/a.ts', lines: [[3, 9]] }] };
const HANDOFF = { outcome: 'done', summary: 'Added the parser.', citations: [GROUP] };
const withCitation = (c: unknown) => ({ ...HANDOFF, citations: [{ header: 'h', citations: [c] }] });

test('RESULT_TOOLS is fleet_handoff then fleet_escalate, each an ESA-acceptable object schema with a description', () => {
  assert.deepEqual(RESULT_TOOLS.map((t) => t.name), ['fleet_handoff', 'fleet_escalate']);
  for (const t of RESULT_TOOLS) {
    assert.equal(t.schema.type, 'object', `${t.name}: ESA refuses a schema that is not { type: "object" }`);
    assert.deepEqual(JSON.parse(JSON.stringify(t.schema)), t.schema, `${t.name}: schema must survive JSON`);
    assert.ok(typeof t.description === 'string' && t.description.trim().length > 0, `${t.name}: description`);
  }
  assert.deepEqual(resultTools({ review: true }).map((t) => t.name), ['fleet_handoff', 'fleet_escalate']);
  assert.deepEqual(RESULT_TOOLS, resultTools({ review: false }));
});

test('fleet_handoff takes fleetd\'s outcome set, never ESA\'s success/blocker', () => {
  const h = tool(RESULT_TOOLS, 'fleet_handoff');
  for (const outcome of ['done', 'blocked', 'gave-up']) assert.ok(accepts(h, { ...HANDOFF, outcome }), outcome);
  for (const outcome of ['success', 'blocker', 'failed', '']) assert.ok(!accepts(h, { ...HANDOFF, outcome }), outcome);
  assert.ok(!accepts(h, { summary: 'x', citations: [GROUP] }), 'outcome is required');
});

test('fleet_handoff requires summary and citations; next_steps and review are optional outside a review task', () => {
  const h = tool(RESULT_TOOLS, 'fleet_handoff');
  assert.ok(accepts(h, HANDOFF));
  assert.ok(!accepts(h, { outcome: 'done', citations: [GROUP] }), 'summary is required');
  assert.ok(!accepts(h, { outcome: 'done', summary: 'x' }), 'citations are required');
  assert.ok(accepts(h, { ...HANDOFF, next_steps: 'Wire it into main.' }));
  assert.ok(accepts(h, { ...HANDOFF, review: 'accept' }));
  assert.ok(accepts(h, { ...HANDOFF, review: 'changes' }));
  assert.ok(!accepts(h, { ...HANDOFF, review: 'maybe' }), 'review is accept|changes');
});

test('resultTools({ review: true }): fleet_handoff requires review; fleet_escalate is unchanged', () => {
  const tools = resultTools({ review: true });
  const h = tool(tools, 'fleet_handoff');
  assert.ok(!accepts(h, HANDOFF), 'a review task must say accept or changes (§10)');
  assert.ok(!accepts(h, { ...HANDOFF, outcome: 'blocked' }), 'review is required whatever the outcome');
  assert.ok(accepts(h, { ...HANDOFF, review: 'accept' }));
  assert.ok(accepts(h, { ...HANDOFF, review: 'changes' }));
  assert.ok(!accepts(h, { ...HANDOFF, review: 'maybe' }));
  assert.deepEqual(tool(tools, 'fleet_escalate').schema, tool(RESULT_TOOLS, 'fleet_escalate').schema);
  assert.ok(accepts(tool(resultTools({ review: false }), 'fleet_handoff'), HANDOFF));
});

test('fleet_escalate takes { reason, citations }', () => {
  const e = tool(RESULT_TOOLS, 'fleet_escalate');
  assert.ok(accepts(e, { reason: 'The card contradicts the fact sheet.', citations: [GROUP] }));
  assert.ok(!accepts(e, { citations: [GROUP] }), 'reason is required');
  assert.ok(!accepts(e, { reason: 'x' }), 'citations are required');
});

test('citations are groups of fleetd citations, in every form §4a names', () => {
  const h = tool(RESULT_TOOLS, 'fleet_handoff');
  assert.ok(accepts(h, withCitation({ path: 'src/a.ts' })), 'a whole file');
  assert.ok(accepts(h, withCitation({ path: 'src/a.ts', lines: [[1, 2], [7, 30]], note: 'the two call sites' })));
  assert.ok(accepts(h, withCitation({ path: 'take.wav', seconds: [[0, 1.5]] })), 'audio');
  assert.ok(accepts(h, withCitation({ path: 'shot.png', region: [0, 0.25, 0.5, 1] })), 'image region');
  assert.ok(accepts(h, { ...HANDOFF, citations: [GROUP, { header: 'Second', citations: [{ path: 'b.md' }] }] }));
});

test('ESA\'s flat citation form and header-less groups are refused (DESIGN §4a, §10: fleetd\'s tools carry groups)', () => {
  const h = tool(RESULT_TOOLS, 'fleet_handoff');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ path: 'src/a.ts', lines: '12-40' }] }), 'flat list, no group');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ header: 'h', citations: [{ path: 'src/a.ts', lines: '12-40' }] }] }),
    'lines as a "12-40" string');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ citations: [{ path: 'src/a.ts' }] }] }), 'header is required');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ header: 'h', citations: [{ lines: [[1, 2]] }] }] }), 'path required');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ header: 'h', citations: [{ path: 'a', lines: [['1', '2']] }] }] }),
    'line numbers are numbers');
  const e = tool(RESULT_TOOLS, 'fleet_escalate');
  assert.ok(!accepts(e, { reason: 'x', citations: [{ path: 'src/a.ts', lines: '1-2' }] }));
});

test('every object refuses unknown keys and empty text (a typo must not drop a field silently)', () => {
  const h = tool(RESULT_TOOLS, 'fleet_handoff');
  const e = tool(RESULT_TOOLS, 'fleet_escalate');
  assert.ok(!accepts(h, { ...HANDOFF, next_step: 'typo' }), 'handoff key');
  assert.ok(!accepts(h, withCitation({ path: 'src/a.ts', line: 12 })), 'citation key (would widen to a whole file)');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ ...GROUP, title: 'x' }] }), 'group key');
  assert.ok(!accepts(e, { reason: 'r', citations: [GROUP], extra: 1 }), 'escalate key');
  assert.ok(!accepts(h, { ...HANDOFF, summary: '' }), 'empty summary');
  assert.ok(!accepts(e, { reason: '', citations: [GROUP] }), 'empty reason');
  assert.ok(!accepts(h, { ...HANDOFF, citations: [{ header: '', citations: [] }] }), 'empty header');
  assert.ok(!accepts(h, withCitation({ path: '' })), 'empty path');
});

test('prose fields are capped, so pi refuses an over-long call back to the worker (model role bench: word limits ignored)', () => {
  const h = tool(RESULT_TOOLS, 'fleet_handoff');
  const e = tool(RESULT_TOOLS, 'fleet_escalate');
  const x = (n: number) => 'x'.repeat(n);
  assert.ok(accepts(h, { ...HANDOFF, summary: x(CAPS.summary) }), 'summary at the cap');
  assert.ok(!accepts(h, { ...HANDOFF, summary: x(CAPS.summary + 1) }), 'summary over the cap');
  assert.ok(accepts(h, { ...HANDOFF, next_steps: x(CAPS.next_steps) }));
  assert.ok(!accepts(h, { ...HANDOFF, next_steps: x(CAPS.next_steps + 1) }));
  assert.ok(accepts(h, withCitation({ path: 'a', note: x(CAPS.note) })));
  assert.ok(!accepts(h, withCitation({ path: 'a', note: x(CAPS.note + 1) })));
  assert.ok(accepts(e, { reason: x(CAPS.reason), citations: [GROUP] }));
  assert.ok(!accepts(e, { reason: x(CAPS.reason + 1), citations: [GROUP] }));
  assert.ok(!accepts(tool(resultTools({ review: true }), 'fleet_handoff'), { ...HANDOFF, review: 'accept', summary: x(CAPS.summary + 1) }));
  for (const t of RESULT_TOOLS) assert.match(t.description!, /refused/, `${t.name} tells the worker a long call is refused`);
});

test('D-P19(2): fleet_verdict and fleet_answer, offered when listed, plain object schemas (no anyOf/oneOf/if)', () => {
  const all = resultTools({ review: false, tools: ['fleet_answer', 'fleet_verdict', 'fleet_escalate', 'fleet_handoff'] });
  assert.deepEqual(all.map((t) => t.name), ['fleet_handoff', 'fleet_escalate', 'fleet_verdict', 'fleet_answer'], 'a fixed order, whatever the list\'s');
  assert.deepEqual(resultTools({ review: false, tools: ['fleet_verdict'] }).map((t) => t.name), ['fleet_verdict']);
  for (const t of all) {
    const text = JSON.stringify(t.schema);
    for (const k of ['anyOf', 'oneOf', '"if"', 'allOf']) assert.ok(!text.includes(k), `${t.name}: ${k}`);
    assert.ok((t.description ?? '').trim().length > 0, `${t.name}: description`);
  }
  const v = tool(all, 'fleet_verdict');
  assert.ok(accepts(v, { decision: 'accept', notes: 'Good.', citations: [GROUP] }));
  assert.ok(accepts(v, { decision: 'spec-revision', notes: 'Clarify.', notes_kind: 'clarification', revised: [GROUP], carry_snapshot: true, citations: [] }));
  assert.ok(!accepts(v, { decision: 'approve', notes: 'x', citations: [] }), 'decision is the set');
  assert.ok(!accepts(v, { decision: 'accept', notes: { kind: 'clarification', text: 'x' }, citations: [] }), 'notes is a string here');
  assert.ok(!accepts(v, { decision: 'accept', notes: 'x', citations: [], note: 'typo' }), 'unknown keys refused');
  const a = tool(all, 'fleet_answer');
  assert.ok(accepts(a, { answer: 'Yes.', citations: [GROUP] }));
  assert.ok(!accepts(a, { answer: '', citations: [] }));
});

test('D-P19(2): verdictInput folds notes_kind into { kind, text } and leaves a plain verdict alone', () => {
  assert.deepEqual(verdictInput({ decision: 'spec-revision', notes: 'Scope.', notes_kind: 'scope-change', citations: [] }),
    { decision: 'spec-revision', notes: { kind: 'scope-change', text: 'Scope.' }, citations: [] });
  assert.deepEqual(verdictInput({ decision: 'accept', notes: 'Good.', citations: [] }), { decision: 'accept', notes: 'Good.', citations: [] });
});
