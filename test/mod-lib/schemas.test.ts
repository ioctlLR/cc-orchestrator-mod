// L1 schemas: the chat's fleet_* tool input schemas (STEP-4-PLAN §2.3 and L1; DESIGN §10).
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Seams, mod/hooks/lib/schemas.ts (pure: no `$`, no Node APIs, no imports outside mod/hooks/lib):
//   export const TOOL_NAMES: readonly string[]
//     DESIGN's names, registered as-is (G61): fleet_assign, fleet_status, fleet_result, fleet_answer,
//     fleet_cancel, fleet_retry, fleet_unseen, fleet_parcel_send, fleet_parcel_list,
//     fleet_parcel_read, fleet_parcel_import.
//   export const TOOL_SCHEMAS: Record<string, JsonSchemaObject>   // one per TOOL_NAMES entry
//   export type JsonSchemaObject = { type: 'object'; properties: Record<string, Record<string, unknown>>;
//                                    required?: string[]; additionalProperties: false }
//     Passed to $.tool.register as `inputSchema`. No top-level oneOf / anyOf / allOf: the Messages
//     API refuses those in a tool's input_schema, so cross-field rules live in validateToolInput.
//   export function validateToolInput(name: string, input: unknown): string | null
//     null when valid; otherwise a one-line message for the model that names the offending field.
//     Mirrors fleetd's schemas (fleetd/src/socket/handlers/{create-task,answer}.ts): strict
//     objects (an unknown key is refused), ids are positive integers, and fleet_assign needs
//     `input` plus exactly one of `template` and `task`. An unknown tool name is refused.
//   Property schemas the engine sees: every id (fleet_result.task, fleet_answer.question,
//   fleet_cancel.id, fleet_retry.id, fleet_parcel_read/import.parcel, fleet_assign.deps items) is
//   `{ type: 'integer', minimum: 1 }`; fleet_answer.text and fleet_parcel_send.note are
//   `{ type: 'string', minLength: 1 }` (fleetd's answer has text min(1); parcel_send's note is
//   required and non-empty). fleet_assign.input has NO `type` (`{}` or `{ description }` only):
//   fleetd's create_task takes `input: z.unknown()`, so a string, an object or an array is valid;
//   only a missing (undefined) input is refused.
//   fleet_status takes no argument: DESIGN §10 gives it none and fleetd's `status` is strict({}).
//   STEP-4-PLAN §2.3's `root?` is stale and is not built.
//   fleet_result.artifact (STEP-2-PLAN 8c; G57) is optional and mirrors fleetd's `result` schema
//   (fleetd/src/socket/handlers/result.ts: z.string().min(1).max(4096)): `{ type: 'string',
//   minLength: 1, maxLength: 4096 }`, a JS string length as zod counts it. Not ports/artifacts.ts's
//   ARTIFACT_NAME: a spill is indexed by its file's basename (`out-7.txt`), which that rule refuses.
// Not pinned here: descriptions (4c, 4g), the mapping onto fleetd calls (4c), parcel caps (fleetd).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TOOL_NAMES, TOOL_SCHEMAS, validateToolInput } from '../../mod/hooks/lib/schemas.ts';

// Property keys and required keys per tool (STEP-4-PLAN §2.3).
const SHAPE: Record<string, { props: string[]; required: string[] }> = {
  fleet_assign: {
    props: ['project', 'template', 'task', 'input', 'deps', 'priority', 'judge', 'max_attempts', 'rounds', 'active_ms'],
    required: ['input'],
  },
  fleet_status: { props: [], required: [] },
  fleet_result: { props: ['task', 'artifact'], required: ['task'] },
  fleet_answer: { props: ['question', 'text'], required: ['question', 'text'] },
  fleet_cancel: { props: ['id'], required: ['id'] },
  fleet_retry: { props: ['id'], required: ['id'] },
  fleet_unseen: { props: [], required: [] },
  fleet_mark_seen: { props: ['items'], required: ['items'] },
  fleet_parcel_send: { props: ['to', 'note', 'files', 'text', 'links', 'git'], required: ['note'] },
  fleet_parcel_list: { props: ['box'], required: [] },
  fleet_parcel_read: { props: ['parcel'], required: ['parcel'] },
  fleet_parcel_import: { props: ['parcel', 'project'], required: ['parcel'] },
};

const sorted = (xs: readonly string[]) => [...xs].sort();

test('the chat has exactly the twelve DESIGN §10 tools, and no approve, merge or token tool', () => {
  assert.deepEqual(sorted(TOOL_NAMES), sorted(Object.keys(SHAPE)));
  assert.deepEqual(sorted(Object.keys(TOOL_SCHEMAS)), sorted(Object.keys(SHAPE)));
  for (const n of TOOL_NAMES) assert.doesNotMatch(n, /approve|merge|token/);
});

test('each schema is a strict object with the planned properties and required keys', () => {
  for (const [name, want] of Object.entries(SHAPE)) {
    const s = TOOL_SCHEMAS[name];
    assert.ok(s, name);
    assert.equal(s.type, 'object', name);
    assert.equal(s.additionalProperties, false, name);
    assert.deepEqual(sorted(Object.keys(s.properties ?? {})), sorted(want.props), name);
    assert.deepEqual(sorted(s.required ?? []), sorted(want.required), name);
    for (const k of ['oneOf', 'anyOf', 'allOf']) assert.equal(k in s, false, `${name} has top-level ${k}`);
  }
});

test('fleet_assign: template and task are not schema-required; judge and box are enums', () => {
  const a = TOOL_SCHEMAS.fleet_assign!;
  assert.ok(!(a.required ?? []).includes('template'));
  assert.ok(!(a.required ?? []).includes('task'));
  assert.deepEqual(sorted(a.properties.judge!.enum as string[]), ['general', 'project']);
  assert.deepEqual(sorted(TOOL_SCHEMAS.fleet_parcel_list!.properties.box!.enum as string[]), ['in', 'out']);
  assert.equal('type' in a.properties.input!, false, 'input may be a string or an object: no type');
});

test('property types: ids are positive integers, answer text and parcel note non-empty strings', () => {
  const ids: [string, string][] = [
    ['fleet_result', 'task'], ['fleet_answer', 'question'], ['fleet_cancel', 'id'], ['fleet_retry', 'id'],
    ['fleet_parcel_read', 'parcel'], ['fleet_parcel_import', 'parcel'],
  ];
  for (const [tool, field] of ids) {
    const p = TOOL_SCHEMAS[tool]!.properties[field]!;
    assert.equal(p.type, 'integer', `${tool}.${field} type`);
    assert.equal(p.minimum, 1, `${tool}.${field} minimum`);
  }
  const deps = TOOL_SCHEMAS.fleet_assign!.properties.deps!;
  assert.equal(deps.type, 'array');
  const items = deps.items as Record<string, unknown>;
  assert.equal(items.type, 'integer', 'deps items type');
  assert.equal(items.minimum, 1, 'deps items minimum');
  for (const [tool, field] of [['fleet_answer', 'text'], ['fleet_parcel_send', 'note']] as const) {
    const p = TOOL_SCHEMAS[tool]!.properties[field]!;
    assert.equal(p.type, 'string', `${tool}.${field} type`);
    assert.equal(p.minLength, 1, `${tool}.${field} minLength`);
  }
});

test('fleet_assign needs input and exactly one of template and task', () => {
  assert.equal(validateToolInput('fleet_assign', { template: 'spec', input: 'add a login page' }), null);
  assert.equal(validateToolInput('fleet_assign', { task: 'researcher', input: { q: 'why' } }), null);
  assert.equal(validateToolInput('fleet_assign', { template: 'spec', input: ['a', 'b'] }), null);

  const noInput = validateToolInput('fleet_assign', { template: 'spec' });
  assert.match(noInput ?? '', /input/);

  const both = validateToolInput('fleet_assign', { template: 'spec', task: 'researcher', input: 'x' });
  assert.match(both ?? '', /template/);
  assert.match(both ?? '', /task/);

  const neither = validateToolInput('fleet_assign', { input: 'x' });
  assert.match(neither ?? '', /template/);
  assert.match(neither ?? '', /task/);
});

test('fleet_assign: the optional fields follow create_task', () => {
  const full = {
    project: 'cc-orchestrator-mod', template: 'software', input: { card: 1 }, deps: [4, 9], priority: -2,
    judge: 'general', max_attempts: 3, rounds: { test: 2, review: 0 }, active_ms: 600000,
  };
  assert.equal(validateToolInput('fleet_assign', full), null);
  const bad: Record<string, unknown>[] = [
    { deps: [0] }, { deps: [1.5] }, { deps: 4 }, { priority: 1.5 }, { judge: 'fable' }, { max_attempts: 0 },
    { rounds: { deploy: 1 } }, { rounds: { qa: -1 } }, { active_ms: 0 }, { project: '' }, { template: '' },
  ];
  for (const b of bad) {
    const input = { template: 'software', input: 'x', ...b };
    assert.notEqual(validateToolInput('fleet_assign', input), null, JSON.stringify(b));
  }
});

test('id fields are positive integers and required where the tool needs them', () => {
  const idTools: [string, string, Record<string, unknown>][] = [
    ['fleet_result', 'task', {}], ['fleet_answer', 'question', { text: 'yes' }],
    ['fleet_cancel', 'id', {}], ['fleet_retry', 'id', {}], ['fleet_parcel_read', 'parcel', {}],
    ['fleet_parcel_import', 'parcel', {}],
  ];
  for (const [tool, field, rest] of idTools) {
    assert.equal(validateToolInput(tool, { ...rest, [field]: 3 }), null, `${tool} ${field}=3`);
    for (const v of [0, -1, 1.5, '3']) {
      const msg = validateToolInput(tool, { ...rest, [field]: v });
      assert.match(msg ?? '', new RegExp(field), `${tool} ${field}=${JSON.stringify(v)}`);
    }
  }
  assert.equal(validateToolInput('fleet_status', {}), null);
  assert.match(validateToolInput('fleet_status', { root: 3 }) ?? '', /root/);
  assert.match(validateToolInput('fleet_cancel', {}) ?? '', /id/);
  assert.match(validateToolInput('fleet_answer', { question: 2 }) ?? '', /text/);
  assert.match(validateToolInput('fleet_answer', { question: 2, text: '' }) ?? '', /text/);
});

test('fleet_result.artifact: optional, a string of 1 to 4096 characters as fleetd\'s result takes it', () => {
  const p = TOOL_SCHEMAS.fleet_result!.properties.artifact;
  assert.ok(p, 'fleet_result has an artifact property');
  assert.deepEqual([p.type, p.minLength, p.maxLength], ['string', 1, 4096]);
  assert.equal(validateToolInput('fleet_result', { task: 3 }), null);
  for (const name of ['x', 'fact-sheet', 'items[]', 'out-7.txt', 'x'.repeat(4096)]) {
    assert.equal(validateToolInput('fleet_result', { task: 3, artifact: name }), null, name.slice(0, 20));
  }
  for (const bad of ['', 3, null, ['fact-sheet'], { name: 'x' }, 'x'.repeat(4097)]) {
    assert.match(validateToolInput('fleet_result', { task: 3, artifact: bad }) ?? '', /artifact/, JSON.stringify(bad).slice(0, 20));
  }
  assert.match(validateToolInput('fleet_result', { task: 0, artifact: 'x' }) ?? '', /task/);
});

test('unknown keys, non-objects and unknown tools are refused', () => {
  assert.equal(validateToolInput('fleet_unseen', {}), null);
  assert.match(validateToolInput('fleet_unseen', { since: 1 }) ?? '', /since/);
  assert.match(validateToolInput('fleet_status', { verbose: true }) ?? '', /verbose/);
  for (const v of [null, [], 'x', 3]) assert.notEqual(validateToolInput('fleet_status', v), null, JSON.stringify(v));
  assert.notEqual(validateToolInput('fleet_approve', {}), null);
});

test('parcel tools: box is in|out, send needs a note, git needs repo and ref', () => {
  assert.equal(validateToolInput('fleet_parcel_list', {}), null);
  assert.equal(validateToolInput('fleet_parcel_list', { box: 'in' }), null);
  assert.equal(validateToolInput('fleet_parcel_list', { box: 'out' }), null);
  assert.match(validateToolInput('fleet_parcel_list', { box: 'all' }) ?? '', /box/);

  assert.equal(validateToolInput('fleet_parcel_send', { note: 'have a look' }), null);
  assert.equal(validateToolInput('fleet_parcel_send', {
    to: 'second', note: 'n', files: ['a.pdf'], text: 't', links: ['https://example.com'], git: { repo: '.', ref: 'main' },
  }), null);
  assert.match(validateToolInput('fleet_parcel_send', { text: 't' }) ?? '', /note/);
  assert.match(validateToolInput('fleet_parcel_send', { note: '' }) ?? '', /note/);
  assert.match(validateToolInput('fleet_parcel_send', { note: 'n', files: 'a.pdf' }) ?? '', /files/);
  assert.match(validateToolInput('fleet_parcel_send', { note: 'n', git: { repo: '.' } }) ?? '', /ref/);

  assert.equal(validateToolInput('fleet_parcel_import', { parcel: 2, project: 'p' }), null);
});

test('fleet_assign schema: project, template, task are non-empty; rounds has only test, review, qa (non-negative integers)', () => {
  const p = TOOL_SCHEMAS.fleet_assign!.properties;
  for (const k of ['project', 'template', 'task']) assert.deepEqual(p[k], { type: 'string', minLength: 1 }, k);
  assert.deepEqual(p.rounds, {
    type: 'object',
    properties: {
      test: { type: 'integer', minimum: 0 },
      review: { type: 'integer', minimum: 0 },
      qa: { type: 'integer', minimum: 0 },
    },
    additionalProperties: false,
  });
});

test('integers must be safe integers (zod 4 .int() refuses 2**53 and 1e300)', () => {
  for (const v of [2 ** 53, 1e300, -(2 ** 53)]) {
    assert.match(validateToolInput('fleet_cancel', { id: v }) ?? '', /id/, `id ${v}`);
    assert.match(validateToolInput('fleet_assign', { task: 't', input: 'x', priority: v }) ?? '', /priority/, `priority ${v}`);
    assert.match(validateToolInput('fleet_assign', { task: 't', input: 'x', rounds: { qa: v } }) ?? '', /qa/, `rounds.qa ${v}`);
    assert.match(validateToolInput('fleet_assign', { task: 't', input: 'x', active_ms: v }) ?? '', /active_ms/, `active_ms ${v}`);
  }
  assert.equal(validateToolInput('fleet_cancel', { id: 2 ** 53 - 1 }), null);
  assert.equal(validateToolInput('fleet_assign', { task: 't', input: 'x', priority: -(2 ** 53 - 1) }), null);
});

test('fleet_parcel_send: an unknown key in git is refused, naming it', () => {
  assert.match(
    validateToolInput('fleet_parcel_send', { note: 'n', git: { repo: '.', ref: 'main', sha: 'abc' } }) ?? '',
    /sha/,
  );
});

test('inherited Object members are unknown tools, not a TypeError', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.match(validateToolInput(name, {}) ?? '', /unknown tool/, name);
  }
});

test('fleet_mark_seen takes 1 to 500 { kind, id } items of the unseen kinds', () => {
  assert.equal(validateToolInput('fleet_mark_seen', { items: [{ kind: 'completion', id: 3 }, { kind: 'parcel', id: 1 }] }), null);
  assert.match(validateToolInput('fleet_mark_seen', { items: [] })!, /1 to 500/);
  assert.match(validateToolInput('fleet_mark_seen', { items: [{ kind: 'ask', id: 3 }] })!, /kind/);
  assert.match(validateToolInput('fleet_mark_seen', { items: [{ kind: 'wait', id: 0 }] })!, /positive integer/);
  assert.match(validateToolInput('fleet_mark_seen', { items: [{ kind: 'wait', id: 1, x: 1 }] })!, /unknown key/);
});
