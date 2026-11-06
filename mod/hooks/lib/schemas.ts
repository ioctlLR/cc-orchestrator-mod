// L1 schemas: the chat's fleet_* tool input schemas and their validator (STEP-4-PLAN §2.3 and L1;
// DESIGN §10). Pure: no `$`, no imports. Rules (test/mod-lib/schemas.test.ts):
//  1. TOOL_NAMES: exactly the twelve DESIGN §10 names (fleet_mark_seen since 2026-11-06), registered as-is (G61): fleet_assign,
//     fleet_status, fleet_result, fleet_answer, fleet_cancel, fleet_retry, fleet_unseen,
//     fleet_parcel_send, fleet_parcel_list, fleet_parcel_read, fleet_parcel_import. No approve,
//     merge or token tool.
//  2. TOOL_SCHEMAS: one JsonSchemaObject per name, `additionalProperties: false`, and no top-level
//     oneOf/anyOf/allOf (the Messages API refuses them; cross-field rules live in validateToolInput).
//     Properties and required keys:
//       fleet_assign   project, template, task, input, deps, priority, judge, max_attempts, rounds,
//                      active_ms; required [input] (template/task NOT schema-required)
//       fleet_status   none            fleet_unseen   none          (no `root`: STEP-4-PLAN's is stale)
//       fleet_mark_seen   items: [{ kind: completion|wait|parcel, id }], 1 to 500; required [items]
//       fleet_result   task, artifact (task required)   fleet_answer   question, text (both required)
//       fleet_cancel   id              fleet_retry    id
//       fleet_parcel_send   to, note, files, text, links, git; required [note]
//       fleet_parcel_list   box (enum in|out)
//       fleet_parcel_read   parcel      fleet_parcel_import   parcel (required), project
//  3. Every id (fleet_result.task, fleet_answer.question, fleet_cancel.id, fleet_retry.id,
//     fleet_parcel_read/import.parcel, fleet_assign.deps items) is { type: 'integer', minimum: 1 }.
//     fleet_answer.text and fleet_parcel_send.note are { type: 'string', minLength: 1 }.
//     fleet_result.artifact is { type: 'string', minLength: 1, maxLength: 4096 }, fleetd's `result`
//     schema (a spill's basename such as `out-7.txt` included, so not ports/artifacts.ts's name rule).
//     fleet_assign.judge is an enum ['project', 'general']. fleet_assign.input has NO `type`
//     (a string, an object or an array is valid; fleetd's create_task takes z.unknown()).
//  4. validateToolInput(name, input): null when valid, else a one-line message that names the
//     offending field. An unknown tool name is refused; a non-object input (null, array, string,
//     number) is refused; an unknown key is refused naming that key.
//  5. It mirrors fleetd (fleetd/src/socket/handlers/{create-task,answer}.ts): ids are positive
//     integers (0, -1, 1.5 and '3' refused); fleet_assign: project/template/task non-empty strings,
//     input present (not undefined), exactly one of template and task (the message names both),
//     deps an array of ids, priority an integer (negative allowed), judge project|general,
//     max_attempts and active_ms positive integers (all integers are safe integers, as zod 4's
//     .int() refuses 2**53 and 1e300), rounds an object whose keys are only test,
//     review, qa with non-negative integer values.
//  6. Parcels: box in|out; send needs a non-empty note; files and links arrays of strings; text a
//     string; to a string; git an object { repo: string, ref: string }, both required, no other key.
//  7. Unknown tool names are own keys of TOOL_SCHEMAS only (Object.hasOwn): 'constructor' is unknown.

export type JsonSchemaObject = {
  type: 'object'
  properties: Record<string, Record<string, unknown>>
  required?: string[]
  additionalProperties: false
}

export const TOOL_NAMES: readonly string[] = [
  'fleet_assign',
  'fleet_status',
  'fleet_result',
  'fleet_answer',
  'fleet_cancel',
  'fleet_retry',
  'fleet_unseen',
  'fleet_mark_seen',
  'fleet_parcel_send',
  'fleet_parcel_list',
  'fleet_parcel_read',
  'fleet_parcel_import',
]

const idSchema: Record<string, unknown> = { type: 'integer', minimum: 1 }
const nonEmptyString: Record<string, unknown> = { type: 'string', minLength: 1 }
const nonNegInt: Record<string, unknown> = { type: 'integer', minimum: 0 }
/** fleet_result.artifact's longest name, as fleetd's `result` takes it (z.string().min(1).max(4096)). */
const ARTIFACT_MAX = 4096
/** fleet_mark_seen: fleetd's mark_seen takes 1 to 500 items of these kinds. */
const MARK_SEEN_MAX = 500
const SEEN_KINDS = ['completion', 'wait', 'parcel'] as const

export const TOOL_SCHEMAS: Record<string, JsonSchemaObject> = {
  fleet_assign: {
    type: 'object',
    properties: {
      project: nonEmptyString,
      template: nonEmptyString,
      task: nonEmptyString,
      input: {},
      deps: { type: 'array', items: { type: 'integer', minimum: 1 } },
      priority: { type: 'integer' },
      judge: { type: 'string', enum: ['project', 'general'] },
      max_attempts: { type: 'integer', minimum: 1 },
      rounds: {
        type: 'object',
        properties: { test: nonNegInt, review: nonNegInt, qa: nonNegInt },
        additionalProperties: false,
      },
      active_ms: { type: 'integer', minimum: 1 },
    },
    required: ['input'],
    additionalProperties: false,
  },
  fleet_status: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
  fleet_result: {
    type: 'object',
    properties: {
      task: idSchema,
      artifact: { type: 'string', minLength: 1, maxLength: ARTIFACT_MAX },
    },
    required: ['task'],
    additionalProperties: false,
  },
  fleet_answer: {
    type: 'object',
    properties: {
      question: idSchema,
      text: nonEmptyString,
    },
    required: ['question', 'text'],
    additionalProperties: false,
  },
  fleet_cancel: {
    type: 'object',
    properties: {
      id: idSchema,
    },
    required: ['id'],
    additionalProperties: false,
  },
  fleet_retry: {
    type: 'object',
    properties: {
      id: idSchema,
    },
    required: ['id'],
    additionalProperties: false,
  },
  fleet_unseen: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
  // fleetd's mark_seen (DESIGN §10; on the socket since 2026-11-06): the kinds and ids fleet_unseen listed.
  fleet_mark_seen: {
    type: 'object',
    properties: {
      items: {
        type: 'array', minItems: 1, maxItems: MARK_SEEN_MAX,
        items: {
          type: 'object',
          properties: { kind: { type: 'string', enum: [...SEEN_KINDS] }, id: idSchema },
          required: ['kind', 'id'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
  fleet_parcel_send: {
    type: 'object',
    properties: {
      to: { type: 'string' },
      note: nonEmptyString,
      files: { type: 'array', items: { type: 'string' } },
      text: { type: 'string' },
      links: { type: 'array', items: { type: 'string' } },
      git: { type: 'object', properties: { repo: { type: 'string' }, ref: { type: 'string' } }, required: ['repo', 'ref'], additionalProperties: false },
    },
    required: ['note'],
    additionalProperties: false,
  },
  fleet_parcel_list: {
    type: 'object',
    properties: {
      box: { type: 'string', enum: ['in', 'out'] },
    },
    required: [],
    additionalProperties: false,
  },
  fleet_parcel_read: {
    type: 'object',
    properties: {
      parcel: idSchema,
    },
    required: ['parcel'],
    additionalProperties: false,
  },
  fleet_parcel_import: {
    type: 'object',
    properties: {
      parcel: idSchema,
      project: { type: 'string' },
    },
    required: ['parcel'],
    additionalProperties: false,
  },
}

// --- validateToolInput ---

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isPositiveInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function isNonNegInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v)
}

function isNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v.length > 0
}

function isStringArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

export function validateToolInput(name: string, input: unknown): string | null {
  // Unknown tool
  // Own keys only: 'constructor', 'toString', '__proto__' are unknown tools, not inherited members.
  const schema = Object.hasOwn(TOOL_SCHEMAS, name) ? TOOL_SCHEMAS[name] : undefined
  if (!schema) {
    return `unknown tool: ${name}`
  }

  // Non-object input
  if (!isPlainObject(input)) {
    return `input must be an object`
  }

  // Unknown keys
  const allowed = new Set(Object.keys(schema.properties))
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      return `unknown key: ${key}`
    }
  }

  // Required keys
  for (const req of schema.required ?? []) {
    if (input[req] === undefined) {
      return `missing required field: ${req}`
    }
  }

  // Per-tool cross-field validation
  switch (name) {
    case 'fleet_assign':
      return validateAssign(input)
    case 'fleet_parcel_send':
      return validateParcelSend(input)
    case 'fleet_parcel_list':
      return validateParcelList(input)
    case 'fleet_answer':
      return validateAnswer(input)
    case 'fleet_mark_seen':
      return validateMarkSeen(input)
    default:
      return validateIdField(name, input)
  }
}

function validateMarkSeen(input: Record<string, unknown>): string | null {
  const items = input.items
  if (!Array.isArray(items) || items.length < 1 || items.length > MARK_SEEN_MAX) return `items must be an array of 1 to ${MARK_SEEN_MAX} items`
  for (const it of items) {
    if (!isPlainObject(it)) return 'each item must be an object { kind, id }'
    for (const k of Object.keys(it)) if (k !== 'kind' && k !== 'id') return `unknown key in an item: ${k}`
    if (!(SEEN_KINDS as readonly unknown[]).includes(it.kind)) return 'item.kind must be completion, wait or parcel'
    if (!isPositiveInt(it.id)) return 'item.id must be a positive integer'
  }
  return null
}

function validateIdField(name: string, input: Record<string, unknown>): string | null {
  const idFields: Record<string, string> = {
    fleet_result: 'task',
    fleet_cancel: 'id',
    fleet_retry: 'id',
    fleet_parcel_read: 'parcel',
    fleet_parcel_import: 'parcel',
  }
  const field = idFields[name]
  if (!field) return null
  const v = input[field]
  if (!isPositiveInt(v)) {
    return `${field} must be a positive integer`
  }
  // fleet_result.artifact is an optional string of 1 to ARTIFACT_MAX characters (JS length, as zod counts)
  if (name === 'fleet_result' && input.artifact !== undefined
    && (typeof input.artifact !== 'string' || input.artifact.length < 1 || input.artifact.length > ARTIFACT_MAX)) {
    return `artifact must be a string of 1 to ${ARTIFACT_MAX} characters`
  }
  // fleet_parcel_import.project is optional string
  if (name === 'fleet_parcel_import' && input.project !== undefined && typeof input.project !== 'string') {
    return 'project must be a string'
  }
  return null
}

function validateAssign(input: Record<string, unknown>): string | null {
  // input must be present (not undefined)
  if (input.input === undefined) {
    return 'input is required'
  }

  // Exactly one of template and task
  const hasTemplate = input.template !== undefined
  const hasTask = input.task !== undefined
  if (hasTemplate && hasTask) {
    return 'exactly one of template and task is required, not both'
  }
  if (!hasTemplate && !hasTask) {
    return 'exactly one of template and task is required'
  }

  // project: non-empty string if present
  if (input.project !== undefined && !isNonEmptyString(input.project)) {
    return 'project must be a non-empty string'
  }

  // template: non-empty string if present
  if (input.template !== undefined && !isNonEmptyString(input.template)) {
    return 'template must be a non-empty string'
  }

  // task: non-empty string if present
  if (input.task !== undefined && !isNonEmptyString(input.task)) {
    return 'task must be a non-empty string'
  }

  // deps: array of positive integers
  if (input.deps !== undefined) {
    if (!Array.isArray(input.deps)) {
      return 'deps must be an array'
    }
    for (const d of input.deps) {
      if (!isPositiveInt(d)) {
        return 'deps must be an array of positive integers'
      }
    }
  }

  // priority: integer (negative allowed)
  if (input.priority !== undefined && !isInt(input.priority)) {
    return 'priority must be an integer'
  }

  // judge: 'project' | 'general'
  if (input.judge !== undefined && input.judge !== 'project' && input.judge !== 'general') {
    return 'judge must be "project" or "general"'
  }

  // max_attempts: positive integer
  if (input.max_attempts !== undefined && !isPositiveInt(input.max_attempts)) {
    return 'max_attempts must be a positive integer'
  }

  // active_ms: positive integer
  if (input.active_ms !== undefined && !isPositiveInt(input.active_ms)) {
    return 'active_ms must be a positive integer'
  }

  // rounds: object with keys only test, review, qa; non-negative integer values
  if (input.rounds !== undefined) {
    if (!isPlainObject(input.rounds)) {
      return 'rounds must be an object'
    }
    const allowedRoundKeys = new Set(['test', 'review', 'qa'])
    for (const [k, v] of Object.entries(input.rounds)) {
      if (!allowedRoundKeys.has(k)) {
        return `rounds key "${k}" is not allowed (only test, review, qa)`
      }
      if (!isNonNegInt(v)) {
        return `rounds.${k} must be a non-negative integer`
      }
    }
  }

  return null
}

function validateParcelSend(input: Record<string, unknown>): string | null {
  // note: non-empty string (required)
  if (!isNonEmptyString(input.note)) {
    return 'note must be a non-empty string'
  }

  // to: string if present
  if (input.to !== undefined && typeof input.to !== 'string') {
    return 'to must be a string'
  }

  // files: array of strings if present
  if (input.files !== undefined && !isStringArray(input.files)) {
    return 'files must be an array of strings'
  }

  // text: string if present
  if (input.text !== undefined && typeof input.text !== 'string') {
    return 'text must be a string'
  }

  // links: array of strings if present
  if (input.links !== undefined && !isStringArray(input.links)) {
    return 'links must be an array of strings'
  }

  // git: object { repo: string, ref: string }, both required
  if (input.git !== undefined) {
    if (!isPlainObject(input.git)) {
      return 'git must be an object'
    }
    for (const k of Object.keys(input.git)) {
      if (k !== 'repo' && k !== 'ref') return `unknown key: git.${k}`
    }
    if (typeof input.git.repo !== 'string') {
      return 'git.repo must be a string'
    }
    if (typeof input.git.ref !== 'string') {
      return 'git.ref must be a string'
    }
  }

  return null
}

function validateParcelList(input: Record<string, unknown>): string | null {
  if (input.box !== undefined && input.box !== 'in' && input.box !== 'out') {
    return 'box must be "in" or "out"'
  }
  return null
}

function validateAnswer(input: Record<string, unknown>): string | null {
  // question: positive integer
  if (!isPositiveInt(input.question)) {
    return 'question must be a positive integer'
  }
  // text: non-empty string
  if (!isNonEmptyString(input.text)) {
    return 'text must be a non-empty string'
  }
  return null
}
