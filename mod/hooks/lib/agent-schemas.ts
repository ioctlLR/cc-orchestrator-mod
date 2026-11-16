// The agent role's tool schemas and the git tools' argument rules (STEP-2-PLAN §3 4j; DESIGN §6
// Read-only types, §10; G451, G462, G463). Pure: no `$`, no Node APIs, no imports outside mod/hooks/lib.
// The rules are pinned in test/mod-lib/agent-schemas.test.ts's header.
import type { JsonSchemaObject } from './schemas.ts'

export const AGENT_STUBS = ['fleet_handoff', 'fleet_ask', 'fleet_escalate', 'fleet_verdict', 'fleet_answer'] as const
export type AgentStub = (typeof AGENT_STUBS)[number]

export const AGENT_GIT_TOOLS = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'] as const
export type AgentGitTool = (typeof AGENT_GIT_TOOLS)[number]

export type AgentTool = AgentStub | AgentGitTool

// ---- schemas ----
// CITATION, GROUP, the handoff and the escalate schema are copies of fleetd's
// fleetd/src/esa/result-tools.ts (this file may import nothing outside mod/hooks/lib); the repo-root
// test deep-equals them, so a change there fails here until it is copied.

/** A fleetd citation (DESIGN §4a). */
const citation = (): Record<string, unknown> => ({
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    lines: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
    seconds: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
    region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
    note: { type: 'string' },
  },
  required: ['path'],
  additionalProperties: false,
})

/** A list of citation groups (DESIGN §4a, domain.ts CitationGroup). */
const groups = (): Record<string, unknown> => ({
  type: 'array',
  items: {
    type: 'object',
    properties: { header: { type: 'string', minLength: 1 }, citations: { type: 'array', items: citation() } },
    required: ['header', 'citations'],
    additionalProperties: false,
  },
})

const revSchema = (what: string): Record<string, unknown> => ({ type: 'string', description: what })
const pathsSchema = (): Record<string, unknown> => ({
  type: 'array', items: { type: 'string' }, maxItems: 64,
  description: 'Worktree-relative paths to limit the output to (at most 64).',
})

/** One input schema per agent tool, passed to $.tool.register as `inputSchema`. */
export const AGENT_SCHEMAS: Record<AgentTool, JsonSchemaObject> = {
  fleet_handoff: {
    type: 'object',
    properties: {
      outcome: { type: 'string', enum: ['done', 'blocked', 'gave-up', 'returned'] },
      summary: { type: 'string', minLength: 1 },
      next_steps: { type: 'string' },
      review: { type: 'string', enum: ['accept', 'changes'] },
      citations: groups(),
    },
    required: ['outcome', 'summary', 'citations'],
    additionalProperties: false,
  },
  fleet_escalate: {
    type: 'object',
    properties: {
      reason: { type: 'string', minLength: 1 },
      to: { type: 'string', enum: ['fable', 'user'] },
      citations: groups(),
    },
    required: ['reason', 'citations'],
    additionalProperties: false,
  },
  fleet_ask: {
    type: 'object',
    properties: { question: { type: 'string', minLength: 1 }, citations: groups() },
    required: ['question', 'citations'],
    additionalProperties: false,
  },
  fleet_verdict: {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: ['accept', 'send-back', 'spec-revision', 'escalate', 'dismiss-defects'] },
      target: { type: 'string', minLength: 1 },
      // VerdictNotes (fleetd templates/engine.ts): a string, or a reviser's { kind, text }
      notes: {
        anyOf: [
          { type: 'string', minLength: 1 },
          {
            type: 'object',
            properties: { kind: { type: 'string', enum: ['clarification', 'spec-change', 'reqs-change'] }, text: { type: 'string', minLength: 1 } },
            required: ['kind', 'text'],
            additionalProperties: false,
          },
        ],
      },
      revised: groups(),
      carry_snapshot: { type: 'boolean' },
      rollback_to: { type: 'string', minLength: 1 },
      user_only: { type: 'boolean' },
      // dismiss-defects: the kept defects' labels (D1..Dn); fleetd's gate checks them
      defects: { type: 'array', items: { type: 'string' } },
      citations: groups(),
    },
    required: ['decision', 'notes', 'citations'],
    additionalProperties: false,
  },
  fleet_answer: {
    type: 'object',
    properties: { answer: { type: 'string', minLength: 1 }, citations: groups() },
    required: ['answer', 'citations'],
    additionalProperties: false,
  },
  fleet_git_log: {
    type: 'object',
    properties: {
      rev: revSchema('The revision to start from (default HEAD), such as HEAD~3, a branch or a commit id; no ranges.'),
      paths: pathsSchema(),
      max_count: { type: 'integer', minimum: 1, maximum: 200, description: 'At most this many commits (default 200).' },
    },
    additionalProperties: false,
  },
  fleet_git_diff: {
    type: 'object',
    properties: {
      from: revSchema('The revision to diff from. With neither from nor to, the work tree against the index.'),
      to: revSchema('The revision to diff to. With from alone or to alone, that revision against the work tree.'),
      paths: pathsSchema(),
      stat: { type: 'boolean', description: 'A diffstat instead of the patch.' },
    },
    additionalProperties: false,
  },
  fleet_git_show: {
    type: 'object',
    properties: {
      rev: revSchema('The commit (or tree, or tag) to show.'),
      path: { type: 'string', description: 'A worktree-relative path: shows that file (or directory) as it is at rev.' },
    },
    required: ['rev'],
    additionalProperties: false,
  },
  fleet_git_status: { type: 'object', properties: {}, additionalProperties: false },
}

/** One description per agent tool. */
export const AGENT_DESCRIPTIONS: Record<AgentTool, string> = {
  fleet_handoff:
    'Ends your work with its outcome: done, blocked, gave-up, or returned (only where you work from a person\'s requirements: they go back to the person with your questions, in the summary); a summary; optional next steps; `review` (accept or changes) when this is a review task; and the citations for it, in groups under a header. Stop after calling it.',
  fleet_ask:
    'Asks a question about the work, with the citations it rests on. The question goes up the fleet\'s ladder and its answer arrives as your next message: stop after calling it.',
  fleet_escalate:
    'Escalates: a flaw in the spec or card, or a call too large to make here, with the reason and its citations. `to` (fable or user) names the rung when you are answering a question. Stop after calling it.',
  fleet_verdict:
    'Records your verdict at a gate or a revision: accept, send-back (with `target`, the node it goes back to), spec-revision (notes `{ kind, text }`: kind clarification when the spec stands, spec-change when the spec changes but the person\'s requirements and done criteria do not, reqs-change when those change and the person re-approves; `revised` citing the revised file and `carry_snapshot`), escalate, or dismiss-defects (the Fable rung only, in a QA defect round: `notes` the reason; `defects` the labels of the kept defects that need no card, e.g. ["D2"]; with every kept defect dismissed, or `defects` left out, the spec goes to merge approval, otherwise the escalated task is retried with those marked dismissed); `notes` for the reasons; `rollback_to` a snapshot ref or `gate`; `user_only` true with escalate (judge rung only) sends it straight to the user, skipping Fable; and the citations. Stop after calling it.',
  fleet_answer:
    'Answers the question you were launched for, with the citations the answer rests on. Stop after calling it.',
  fleet_git_log:
    'Shows the commit log (git log) from a revision, optionally limited to paths and a count.',
  fleet_git_diff:
    'Shows a diff (git diff): between two revisions, a revision and the work tree, or the work tree and the index; optionally limited to paths, or as a diffstat.',
  fleet_git_show:
    'Shows a commit (git show), or one file as it is at a revision.',
  fleet_git_status:
    'Shows the work tree\'s status (git status).',
}

/** The fixed text each stub answers on fleetd's allow. */
export const STUB_ANSWERS: Record<AgentStub, string> = {
  fleet_handoff: 'Handoff recorded. Stop now.',
  fleet_ask: 'Question sent; stop now.',
  fleet_escalate: 'Recorded. Stop now.',
  fleet_verdict: 'Recorded. Stop now.',
  fleet_answer: 'Recorded. Stop now.',
}

// ---- git ----

/** The environment every git tool's `$.process.run` sets over the host's (G451, G463). */
export const GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
})

/** The git tools' output cap in bytes (G451: 64 KiB). */
export const GIT_OUTPUT_CAP = 65536

export type ObjectFormat = 'sha1' | 'sha256'

/** The empty tree's id per object format (G463; fleetd's runners/run.ts has the same two). */
export const EMPTY_TREE: Readonly<Record<ObjectFormat, string>> = Object.freeze({
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
})

/**
 * What a session learns once about its repository before the first git op (G463): the object
 * format (it picks the `--attr-source` empty tree) and the filter drivers its config names (each
 * neutralized with `-c filter.<d>.clean= -c filter.<d>.smudge= -c filter.<d>.process=
 * -c filter.<d>.required=false`, since `$GIT_DIR/info/attributes` can name one).
 *
 * The rest the fixed prefix neutralizes by itself: fsmonitor, hooks, diff.external,
 * log.showSignature, format.pretty (`-c format.pretty=medium`, since a `%G?` there runs gpg.program
 * whatever log.showSignature says), the attributes file, and submodules (`-c diff.submodule=short`,
 * `--ignore-submodules=dirty` after the op), so a nested repository's drivers never run.
 */
export type GitFacts = { format: ObjectFormat; drivers: readonly string[] }

/** `git --no-pager` and the fixed `-c` flags every git run carries, in order (G451, G463). */
const C_FLAGS: readonly string[] = [
  'git', '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
  '-c', 'log.showSignature=false',
  '-c', 'format.pretty=medium',
  '-c', 'diff.submodule=short',
  '-c', 'core.attributesFile=/dev/null',
]

/** The flags log, diff and show carry after the op (G451; status refuses them, G462). */
const SAFE_FLAGS: readonly string[] = ['--no-ext-diff', '--no-textconv', '--no-color']

const OPS: ReadonlyMap<string, { op: string; keys: ReadonlySet<string> }> = new Map([
  ['fleet_git_log', { op: 'log', keys: new Set(['rev', 'paths', 'max_count']) }],
  ['fleet_git_diff', { op: 'diff', keys: new Set(['from', 'to', 'paths', 'stat']) }],
  ['fleet_git_show', { op: 'show', keys: new Set(['rev', 'path']) }],
  ['fleet_git_status', { op: 'status', keys: new Set<string>() }],
])

/** log's default count when the model names none (G451's cap). */
const DEFAULT_LOG_COUNT = 200

const REV = /^[A-Za-z0-9][A-Za-z0-9._/@^~{}-]{0,199}$/
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Why a revision is refused, or null when it is good (G451). */
function revProblem(field: string, v: unknown): string | null {
  if (typeof v !== 'string') return `${field} must be a string`
  if (!REV.test(v) || v.includes('..')) return `${field} ${JSON.stringify(v.slice(0, 64))} is not a revision this tool takes (a name or id such as HEAD~2, no range, no leading - or .)`
  return null
}

/** Why a path is refused, or null when it is good (G451). */
function pathProblem(field: string, v: unknown): string | null {
  if (typeof v !== 'string') return `${field} must hold strings`
  const shown = JSON.stringify(v.slice(0, 64))
  if (v === '') return `${field} holds an empty path`
  if (v.includes('\0')) return `${field} ${shown} holds a NUL`
  if (v.startsWith('/')) return `${field} ${shown} is absolute; give a worktree-relative path`
  if (v.startsWith('-') || v.startsWith(':')) return `${field} ${shown} starts with - or :`
  if (v.split('/').includes('..')) return `${field} ${shown} has a .. segment`
  return null
}

/**
 * The argv for one git tool's call, or why its arguments are refused (a one-line message naming
 * the offending field). `args` is the tool's input less the call's envelope.
 */
export function gitArgv(name: string, args: unknown, facts: GitFacts): { argv: string[] } | { error: string } {
  const spec = typeof name === 'string' ? OPS.get(name) : undefined
  if (spec === undefined) return { error: `${String(name).slice(0, 64)} is not a fleet git tool` }
  if (!isRecord(args)) return { error: `${name}: the arguments must be an object` }
  for (const k of Object.keys(args)) {
    if (!spec.keys.has(k)) return { error: `${name}: unknown argument ${JSON.stringify(k.slice(0, 64))}` }
  }
  const tree = isRecord(facts) && Object.hasOwn(EMPTY_TREE, facts.format) ? EMPTY_TREE[facts.format] : undefined
  if (tree === undefined) return { error: `${name}: the repository's object format is unknown` }
  const drivers = Array.isArray(facts.drivers) ? facts.drivers : null
  if (drivers === null || drivers.some(d => typeof d !== 'string' || d === '' || d.includes('=') || d.includes('\0'))) {
    return { error: `${name}: the repository's filter drivers are unusable` }
  }

  const rest: string[] = []
  let paths: string[] = []
  const takePaths = (field: string, v: unknown): string | null => {
    if (!Array.isArray(v)) return `${field} must be an array of paths`
    if (v.length > 64) return `${field} holds ${v.length} paths; at most 64`
    for (const p of v) {
      const bad = pathProblem(field, p)
      if (bad !== null) return bad
    }
    paths = [...v] as string[]
    return null
  }

  switch (spec.op) {
    case 'log': {
      let count = DEFAULT_LOG_COUNT
      if (args.max_count !== undefined) {
        const n = args.max_count
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 200) return { error: `${name}: max_count must be an integer from 1 to 200` }
        count = n
      }
      rest.push(`--max-count=${count}`)
      if (args.rev !== undefined) {
        const bad = revProblem('rev', args.rev)
        if (bad !== null) return { error: `${name}: ${bad}` }
        rest.push(args.rev as string)
      }
      if (args.paths !== undefined) {
        const bad = takePaths('paths', args.paths)
        if (bad !== null) return { error: `${name}: ${bad}` }
      }
      break
    }
    case 'diff': {
      if (args.stat !== undefined) {
        if (typeof args.stat !== 'boolean') return { error: `${name}: stat must be a boolean` }
        if (args.stat) rest.push('--stat')
      }
      for (const field of ['from', 'to'] as const) {
        if (args[field] === undefined) continue
        const bad = revProblem(field, args[field])
        if (bad !== null) return { error: `${name}: ${bad}` }
        rest.push(args[field] as string)
      }
      if (args.paths !== undefined) {
        const bad = takePaths('paths', args.paths)
        if (bad !== null) return { error: `${name}: ${bad}` }
      }
      break
    }
    case 'show': {
      if (args.rev === undefined) return { error: `${name}: rev is required` }
      const bad = revProblem('rev', args.rev)
      if (bad !== null) return { error: `${name}: ${bad}` }
      if (args.path !== undefined) {
        const badPath = pathProblem('path', args.path)
        if (badPath !== null) return { error: `${name}: ${badPath}` }
        rest.push(`${args.rev as string}:${args.path as string}`)
      } else {
        rest.push(args.rev as string)
      }
      break
    }
    case 'status':
      break
  }

  const argv = [...C_FLAGS]
  for (const d of drivers) argv.push('-c', `filter.${d}.clean=`, '-c', `filter.${d}.smudge=`, '-c', `filter.${d}.process=`, '-c', `filter.${d}.required=false`)
  argv.push(`--attr-source=${tree}`, spec.op, '--ignore-submodules=dirty')
  if (spec.op !== 'status') argv.push(...SAFE_FLAGS, ...rest, '--', ...paths)
  return { argv }
}

/** The argv that reads the repository's object format (`rev-parse --show-object-format`), run once per session. */
export function objectFormatArgv(): string[] {
  return [...C_FLAGS, 'rev-parse', '--show-object-format']
}

/** The argv that lists the configured filter drivers (`config --name-only --get-regexp '^filter\\.'`), run once per session. */
export function filterDriversArgv(): string[] {
  return [...C_FLAGS, 'config', '--name-only', '--get-regexp', '^filter\\.']
}

/**
 * The driver names in that read's stdout, each once, in first-seen order ('' gives []). Per
 * non-empty line, three ways: an exact two-level line `^filter\.[^.]+$` is skipped; a line
 * `filter.<d>.<key>` with a non-empty <d> (dots allowed) gives <d>, unless <d> holds `=` (a `-c`
 * cannot neutralize it), which makes the answer null; any other line makes it null. The caller
 * treats null as a failed read.
 */
export function parseFilterDrivers(stdout: string): string[] | null {
  if (typeof stdout !== 'string') return null
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of stdout.split('\n')) {
    if (line === '') continue
    if (/^filter\.[^.]+$/.test(line)) continue
    const m = /^filter\.(.+)\.([^.]+)$/.exec(line)
    if (m === null) return null
    const d = m[1]!
    if (d === '' || d.includes('=') || d.includes('\0') || d.includes('\r')) return null
    if (!seen.has(d)) {
      seen.add(d)
      out.push(d)
    }
  }
  return out
}

/** UTF-8 byte length of one code point. */
const utf8Len = (cp: number): number => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4)

/** The longest prefix of `s` whose UTF-8 encoding fits in `cap` bytes, never splitting a character. */
export function cutUtf8(s: string, cap: number): { text: string; cut: boolean } {
  let bytes = 0
  let i = 0
  for (const ch of s) {
    const n = utf8Len(ch.codePointAt(0)!)
    if (bytes + n > cap) return { text: s.slice(0, i), cut: true }
    bytes += n
    i += ch.length
  }
  return { text: s, cut: false }
}
