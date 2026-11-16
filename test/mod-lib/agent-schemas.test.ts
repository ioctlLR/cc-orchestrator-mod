// 4j: the agent role's tool schemas and the git tools' argv (STEP-2-PLAN §3 4j; DESIGN §6 Read-only
// types, §10; G434, G451, G462, G463). Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Seams, mod/hooks/lib/agent-schemas.ts (pure: no `$`, no Node APIs, no imports outside mod/hooks/lib):
//   export const AGENT_STUBS = ['fleet_handoff', 'fleet_ask', 'fleet_escalate', 'fleet_verdict', 'fleet_answer']
//   export const AGENT_GIT_TOOLS = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status']
//   export const AGENT_SCHEMAS: Record<AgentTool, JsonSchemaObject>    // schemas.ts's JsonSchemaObject
//   export const AGENT_DESCRIPTIONS: Record<AgentTool, string>
//   export const STUB_ANSWERS: Record<AgentStub, string>
//   export const GIT_ENV: Record<string, string>
//   export const GIT_OUTPUT_CAP: number
//   export type ObjectFormat = 'sha1' | 'sha256'
//   export const EMPTY_TREE: Record<ObjectFormat, string>
//   export type GitFacts = { format: ObjectFormat; drivers: readonly string[] }
//   export function gitArgv(name: string, args: unknown, facts: GitFacts): { argv: string[] } | { error: string }
//   export function objectFormatArgv(): string[]   // `git <the safe -c flags> rev-parse --show-object-format`
//   export function filterDriversArgv(): string[]  // `git <the safe -c flags> config --name-only --get-regexp ^filter\.`
//   export function parseFilterDrivers(stdout: string): string[] | null
//
// Pins:
//  S1 the names: the five stubs and the four git tools, registered as-is (G61); the git set equals
//     fleetd's classify.ts GIT_TOOLS, so the gate and the mod name the same four.
//  S2 every schema is `type: 'object'`, `additionalProperties: false`, required ⊆ properties, and has
//     no top-level oneOf / anyOf / allOf (the Messages API refuses them in a tool's input_schema).
//  S3 the shared two (STEP-2-PLAN 4j: "match fleetd's RESULT_TOOLS for the shared two"):
//     fleet_handoff and fleet_escalate deep-equal fleetd/src/esa/result-tools.ts RESULT_TOOLS'
//     schemas (resultTools({ review: false }): `review` optional, since one registration serves every
//     type and fleetd's gate holds a review task to it). G462: fleet_escalate has an optional
//     `to: enum fable|user` (DESIGN §10, EngineEvent escalate), added to RESULT_TOOLS with 4j.
//  S4 the rest, from DESIGN §10 and fleetd's EngineEvent (templates/engine.ts):
//     fleet_verdict { decision: enum accept|send-back|spec-revision|escalate|dismiss-defects, target?: string,
//       notes, revised?: groups, carry_snapshot?: boolean, rollback_to?: string, user_only?: boolean,
//       citations: groups }, required [decision, notes, citations]; `notes`' type is not pinned
//       (VerdictNotes is a string or a reviser's { kind, text }).
//     3e (STEP-3-PLAN §3 3e; DESIGN §4 Escalation "the judge ... marks it user-only and skips
//       Fable"): `user_only` is an optional boolean, the same name fleetd's EngineEvent verdict
//       (templates/engine.ts), ClaudeBackend and ladder.ts nextRung read; without it the schema's
//       `additionalProperties: false` refuses the judge's mark. Its description names `user_only`
//       (the one place the model learns of it) and, in the same sentence, that it skips Fable;
//       wording otherwise not pinned.
//     fleet_ask { question: string minLength 1, citations: groups }, both required (EngineEvent
//       `question`; DESIGN §10's local fleet_ask { question, citations }).
//     fleet_answer { answer: string minLength 1, citations: groups }, both required, no question id
//       (G462: the judge or Fable is launched for the question's rung).
//     A citation-group property (`citations`, `revised`) deep-equals RESULT_TOOLS fleet_handoff's
//       `citations`, so fleetd's citation validator reads one shape everywhere.
//  S5 the git tools (G451): fleet_git_log { rev?, paths?, max_count? integer 1..200 },
//     fleet_git_diff { from?, to?, paths?, stat?: boolean }, fleet_git_show { rev (required), path? },
//     fleet_git_status {}; `paths` an array of strings with maxItems 64.
//  S6 STUB_ANSWERS: fleet_handoff "Handoff recorded. Stop now."; fleet_ask "Question sent; stop now."
//     (DESIGN §6 Questions); fleet_verdict, fleet_answer, fleet_escalate "Recorded. Stop now.".
//     Every description is a non-empty string.
//  G1 gitArgv's argv: `git --no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null
//     -c diff.external= -c log.showSignature=false -c format.pretty=medium -c diff.submodule=short
//     -c core.attributesFile=/dev/null
//     <per driver d in facts.drivers, in order: -c filter.<d>.clean= -c filter.<d>.smudge=
//     -c filter.<d>.process= -c filter.<d>.required=false>
//     --attr-source=<EMPTY_TREE[format]> <op> --ignore-submodules=dirty` (G451, G463 as amended
//     09:21 and 09:38). `-c format.pretty=medium` comes immediately after `-c log.showSignature=false`:
//     a `%G?` in a repo's format.pretty verifies through gpg.program whatever log.showSignature
//     says, and a repo's `pretty.medium` alias cannot override the builtin medium.
//     `-c diff.submodule=short` and `--ignore-submodules=dirty` (immediately after the op, on all
//     four) keep a nested repository's own drivers from running. Then for log, diff and show
//     `--no-ext-diff --no-textconv --no-color` (G462: status takes none of the three, git refuses
//     them), and any paths last, after a `--`. No element is `-C` or starts with `--git-dir`,
//     `--work-tree` or `--exec-path`. EMPTY_TREE holds the two ids fleetd's runners/run.ts uses.
//     objectFormatArgv() is the same -c prefix (no drivers, no --attr-source: those are what the
//     reads find) then `rev-parse --show-object-format`; filterDriversArgv() the same prefix then
//     `config --name-only --get-regexp ^filter\.`. parseFilterDrivers takes that stdout to each <d>
//     once in first-seen order ('' gives []), by a three-way rule per non-empty line: an exact
//     two-level line `^filter\.[^.]+$` (a key with no driver) is skipped; a line of the form
//     `filter.<d>.<key>` with a non-empty <d> (which may hold dots) gives <d>, but a <d> holding
//     `=` (which a `-c` cannot neutralize) makes the whole answer null; any other line is null.
//  G2 revisions (rev, from, to): `^[A-Za-z0-9][A-Za-z0-9._/@^~{}-]{0,199}$` and no `..`; anything
//     else refused naming the field. Paths (paths[], path): relative, no `..` segment, no leading `-`
//     or `:`, not empty, no NUL; at most 64. max_count an integer 1..200. An unknown key, a
//     non-object input, an unknown tool name and fleet_git_show without `rev` are refused.
//  G3 GIT_ENV is exactly { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
//     GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' } (G463): no GIT_DIR or GIT_WORK_TREE (those
//     are fleetd's, from the launch environment). GIT_OUTPUT_CAP is 65536.
//  G4 against a real repository (GIT_DIR / GIT_WORK_TREE as fleetd sets them, GIT_ENV over a bare
//     environment): every argv gitArgv builds runs and exits 0 with the expected output, and none
//     runs the repository's own configured programs: diff.external, a textconv driver, an external
//     diff driver, core.fsmonitor, a hook, gpg.program on a signed commit (log, show) by two routes:
//     log.showSignature, and a `%G?` in format.pretty (and in a pretty.medium alias), and a clean and a process filter named from .gitattributes and from
//     $GIT_DIR/info/attributes (which --attr-source does not cover) on stat-dirty files (diff,
//     status) (G463 as amended): the marker each would write stays absent, while plain git runs
//     each. The facts come from the two reads, run for real: sha1 and the four drivers here; sha256
//     and no drivers (the read exits 1) in a sha256 repository, where that argv runs too.
// Not pinned: descriptions' wording; the order of flags after the op beyond G1; how max_count,
// stat, from/to and show's path are spelled in argv (G4 checks git reads them); the messages' wording
// beyond naming the field.

import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AGENT_DESCRIPTIONS, AGENT_GIT_TOOLS, AGENT_SCHEMAS, AGENT_STUBS, EMPTY_TREE, GIT_ENV, GIT_OUTPUT_CAP, STUB_ANSWERS,
  filterDriversArgv, gitArgv, objectFormatArgv, parseFilterDrivers, type ObjectFormat,
} from '../../mod/hooks/lib/agent-schemas.ts'
import { RESULT_TOOLS } from '../../fleetd/src/esa/result-tools.ts'
import { GIT_TOOLS } from '../../fleetd/src/policy/classify.ts'

const STUBS = ['fleet_handoff', 'fleet_ask', 'fleet_escalate', 'fleet_verdict', 'fleet_answer'] as const
const GITS = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'] as const
const ALL = [...STUBS, ...GITS] as const

type Schema = { type?: unknown; properties: Record<string, Record<string, unknown>>; required?: string[]; additionalProperties?: unknown; [k: string]: unknown }
const schema = (name: string): Schema => {
  const s = (AGENT_SCHEMAS as Record<string, Schema | undefined>)[name]
  assert.ok(s, `AGENT_SCHEMAS has no ${name}`)
  return s
}
// fleetd's prose caps (CAPS, 88ac57d) are for local models only: on Claude an over-long call would be the
// engine's refusal before the hook, which fleetd's guard does not take as a known refusal. Compare without them.
const uncapped = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(uncapped)
    : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'maxLength').map(([k, x]) => [k, uncapped(x)]))
    : v
const resultSchema = (name: string): Schema => {
  const t = RESULT_TOOLS.find(r => r.name === name)
  assert.ok(t, `RESULT_TOOLS has no ${name}`)
  return uncapped(t.schema) as Schema
}
const GROUPS = () => resultSchema('fleet_handoff').properties.citations
const sorted = (xs: readonly string[] | undefined) => [...(xs ?? [])].sort()

describe('S1 names', () => {
  test('the five stubs and the four git tools', () => {
    assert.deepEqual([...AGENT_STUBS], [...STUBS])
    assert.deepEqual([...AGENT_GIT_TOOLS], [...GITS])
  })
  test("the git tools are fleetd's GIT_TOOLS", () => {
    assert.deepEqual(sorted([...AGENT_GIT_TOOLS]), sorted([...GIT_TOOLS]))
  })
})

describe('S2 every schema is a strict object the Messages API takes', () => {
  for (const name of ALL) test(name, () => {
    const s = schema(name)
    assert.equal(s.type, 'object')
    assert.equal(s.additionalProperties, false)
    assert.equal(typeof s.properties, 'object')
    for (const k of ['oneOf', 'anyOf', 'allOf']) assert.equal(s[k], undefined, `${name} has a top-level ${k}`)
    for (const r of s.required ?? []) assert.ok(Object.hasOwn(s.properties, r), `${name} requires ${r}, which it does not declare`)
  })
})

describe("S3 the shared two match fleetd's RESULT_TOOLS", () => {
  for (const name of ['fleet_handoff', 'fleet_escalate']) test(name, () => {
    assert.deepEqual(schema(name), resultSchema(name))
  })
  test('fleet_escalate has an optional `to`: fable or user (G462)', () => {
    const s = schema('fleet_escalate')
    assert.ok(Object.hasOwn(s.properties, 'to'), 'fleet_escalate has no `to`')
    assert.equal(s.properties.to!.type, 'string')
    assert.deepEqual(sorted(s.properties.to!.enum as string[]), ['fable', 'user'])
    assert.ok(!(s.required ?? []).includes('to'))
  })
  test('fleet_handoff leaves `review` optional (one registration for every type)', () => {
    assert.ok(Object.hasOwn(schema('fleet_handoff').properties, 'review'))
    assert.ok(!(schema('fleet_handoff').required ?? []).includes('review'))
  })
})

describe('S4 fleet_verdict, fleet_ask, fleet_answer', () => {
  test('fleet_verdict (DESIGN §10; EngineEvent verdict)', () => {
    const s = schema('fleet_verdict')
    assert.deepEqual(sorted(Object.keys(s.properties)), sorted(['decision', 'target', 'notes', 'revised', 'carry_snapshot', 'rollback_to', 'user_only', 'defects', 'citations']))
    assert.deepEqual(sorted(s.required), sorted(['decision', 'notes', 'citations']))
    assert.equal(s.properties.decision!.type, 'string')
    assert.deepEqual(sorted(s.properties.decision!.enum as string[]), sorted(['accept', 'send-back', 'spec-revision', 'escalate', 'dismiss-defects']))
    assert.equal(s.properties.target!.type, 'string')
    assert.equal(s.properties.rollback_to!.type, 'string')
    assert.equal(s.properties.carry_snapshot!.type, 'boolean')
    // dismiss-defects' labels: loose here, checked by fleetd's gate (policy/gate.ts)
    assert.deepEqual(s.properties.defects, { type: 'array', items: { type: 'string' } })
    assert.deepEqual(s.properties.citations, GROUPS())
    assert.deepEqual(s.properties.revised, GROUPS())
  })
  test('fleet_verdict carries an optional boolean user_only (3e; DESIGN §4 Escalation)', () => {
    const s = schema('fleet_verdict')
    assert.ok(Object.hasOwn(s.properties, 'user_only'), 'fleet_verdict has no user_only: additionalProperties false refuses the judge\'s mark')
    assert.equal(s.properties.user_only!.type, 'boolean')
    assert.ok(!(s.required ?? []).includes('user_only'))
    const d = AGENT_DESCRIPTIONS.fleet_verdict
    assert.match(d, /user_only/)
    // What it does, not its wording: the sentence naming user_only says it skips Fable (review [should]).
    const sentence = d.split(/(?<=[.;])\s+/).find((x) => x.includes('user_only')) ?? ''
    assert.match(sentence, /fable/i, 'the description must say user_only skips Fable')
  })
  test('fleet_ask { question, citations }', () => {
    const s = schema('fleet_ask')
    assert.deepEqual(sorted(Object.keys(s.properties)), ['citations', 'question'])
    assert.deepEqual(sorted(s.required), ['citations', 'question'])
    assert.equal(s.properties.question!.type, 'string')
    assert.equal(s.properties.question!.minLength, 1)
    assert.deepEqual(s.properties.citations, GROUPS())
  })
  test('fleet_answer { answer, citations }', () => {
    const s = schema('fleet_answer')
    assert.deepEqual(sorted(Object.keys(s.properties)), ['answer', 'citations'])
    assert.deepEqual(sorted(s.required), ['answer', 'citations'])
    assert.equal(s.properties.answer!.type, 'string')
    assert.equal(s.properties.answer!.minLength, 1)
    assert.deepEqual(s.properties.citations, GROUPS())
  })
})

describe('S5 the git tools (G451)', () => {
  const paths = (p: Record<string, unknown> | undefined) => {
    assert.ok(p)
    assert.equal(p.type, 'array')
    assert.equal((p.items as { type?: unknown }).type, 'string')
    assert.equal(p.maxItems, 64)
  }
  test('fleet_git_log { rev?, paths?, max_count? ≤ 200 }', () => {
    const s = schema('fleet_git_log')
    assert.deepEqual(sorted(Object.keys(s.properties)), ['max_count', 'paths', 'rev'])
    assert.deepEqual(s.required ?? [], [])
    assert.equal(s.properties.rev!.type, 'string')
    paths(s.properties.paths)
    assert.equal(s.properties.max_count!.type, 'integer')
    assert.equal(s.properties.max_count!.minimum, 1)
    assert.equal(s.properties.max_count!.maximum, 200)
  })
  test('fleet_git_diff { from?, to?, paths?, stat? }', () => {
    const s = schema('fleet_git_diff')
    assert.deepEqual(sorted(Object.keys(s.properties)), ['from', 'paths', 'stat', 'to'])
    assert.deepEqual(s.required ?? [], [])
    assert.equal(s.properties.from!.type, 'string')
    assert.equal(s.properties.to!.type, 'string')
    assert.equal(s.properties.stat!.type, 'boolean')
    paths(s.properties.paths)
  })
  test('fleet_git_show { rev, path? }', () => {
    const s = schema('fleet_git_show')
    assert.deepEqual(sorted(Object.keys(s.properties)), ['path', 'rev'])
    assert.deepEqual(s.required, ['rev'])
    assert.equal(s.properties.rev!.type, 'string')
    assert.equal(s.properties.path!.type, 'string')
  })
  test('fleet_git_status {}', () => {
    const s = schema('fleet_git_status')
    assert.deepEqual(Object.keys(s.properties), [])
    assert.deepEqual(s.required ?? [], [])
  })
})

describe('S6 stub answers and descriptions', () => {
  test('the fixed texts (STEP-2-PLAN 4j; DESIGN §6 Questions)', () => {
    assert.deepEqual({ ...STUB_ANSWERS }, {
      fleet_handoff: 'Handoff recorded. Stop now.',
      fleet_ask: 'Question sent; stop now.',
      fleet_verdict: 'Recorded. Stop now.',
      fleet_answer: 'Recorded. Stop now.',
      fleet_escalate: 'Recorded. Stop now.',
    })
  })
  for (const name of ALL) test(`${name} has a description`, () => {
    const d = (AGENT_DESCRIPTIONS as Record<string, unknown>)[name]
    assert.equal(typeof d, 'string')
    assert.notEqual((d as string).trim(), '')
  })
})

// ---- gitArgv ----

const SHA1_EMPTY = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const SHA256_EMPTY = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
const C_FLAGS = ['git', '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.external=',
  '-c', 'log.showSignature=false', '-c', 'format.pretty=medium', '-c', 'diff.submodule=short', '-c', 'core.attributesFile=/dev/null']
const IGNORE_SUBMODULES = '--ignore-submodules=dirty'
const PREFIX = [...C_FLAGS, `--attr-source=${SHA1_EMPTY}`]
const SAFE_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']
const OP: Record<(typeof GITS)[number], string> = { fleet_git_log: 'log', fleet_git_diff: 'diff', fleet_git_show: 'show', fleet_git_status: 'status' }

function argvOf(name: string, args: unknown, format: ObjectFormat = 'sha1', drivers: readonly string[] = []): string[] {
  const r = gitArgv(name, args, { format, drivers })
  assert.ok('argv' in r, `gitArgv(${name}, ${JSON.stringify(args)}) refused: ${'error' in r ? r.error : ''}`)
  return r.argv
}
function refusal(name: string, args: unknown, field?: string): string {
  const r = gitArgv(name, args, { format: 'sha1', drivers: [] })
  assert.ok('error' in r, `gitArgv(${name}, ${JSON.stringify(args)}) was accepted: ${JSON.stringify('argv' in r ? r.argv : '')}`)
  assert.equal(typeof r.error, 'string')
  assert.ok(!r.error.includes('\n'), 'the message is one line')
  if (field !== undefined) assert.ok(r.error.includes(field), `the message names ${field}: ${r.error}`)
  return r.error
}

const MINIMAL: Record<(typeof GITS)[number], Record<string, unknown>> = {
  fleet_git_log: {}, fleet_git_diff: {}, fleet_git_show: { rev: 'HEAD' }, fleet_git_status: {},
}

describe('G1 the argv shape', () => {
  test('EMPTY_TREE: the two ids fleetd uses', () => {
    assert.deepEqual({ ...EMPTY_TREE }, { sha1: SHA1_EMPTY, sha256: SHA256_EMPTY })
  })
  test('the format picks the --attr-source tree', () => {
    for (const name of GITS) {
      const argv = argvOf(name, MINIMAL[name], 'sha256')
      assert.deepEqual(argv.slice(0, PREFIX.length), [...C_FLAGS, `--attr-source=${SHA256_EMPTY}`])
      assert.equal(argv[PREFIX.length], OP[name])
      assert.equal(argv[PREFIX.length + 1], IGNORE_SUBMODULES)
    }
  })
  test('objectFormatArgv: the -c flags, then rev-parse --show-object-format', () => {
    assert.deepEqual(objectFormatArgv(), [...C_FLAGS, 'rev-parse', '--show-object-format'])
  })
  test('filterDriversArgv: the -c flags, then config --name-only --get-regexp ^filter\\.', () => {
    assert.deepEqual(filterDriversArgv(), [...C_FLAGS, 'config', '--name-only', '--get-regexp', '^filter\\.'])
  })
  test('each driver is neutralized, in order, before --attr-source', () => {
    const neutral = (d: string) => ['-c', `filter.${d}.clean=`, '-c', `filter.${d}.smudge=`, '-c', `filter.${d}.process=`, '-c', `filter.${d}.required=false`]
    for (const name of GITS) {
      const argv = argvOf(name, MINIMAL[name], 'sha1', ['evil', 'lfs.v2'])
      const head = [...C_FLAGS, ...neutral('evil'), ...neutral('lfs.v2'), `--attr-source=${SHA1_EMPTY}`]
      assert.deepEqual(argv.slice(0, head.length), head)
      assert.equal(argv[head.length], OP[name])
      assert.equal(argv[head.length + 1], IGNORE_SUBMODULES)
    }
  })
  test('parseFilterDrivers', () => {
    assert.deepEqual(parseFilterDrivers(''), [])
    assert.deepEqual(parseFilterDrivers('filter.evil.clean\nfilter.evil.smudge\nfilter.lfs.process\nfilter.lfs.required\n'), ['evil', 'lfs'])
    assert.deepEqual(parseFilterDrivers('filter.a.b.clean\n'), ['a.b'])
    assert.deepEqual(parseFilterDrivers('filter.z.process\nfilter.y.clean'), ['z', 'y'])
    assert.equal(parseFilterDrivers('filter.a=b.clean\n'), null)
    // the three-way rule: a two-level line is skipped; anything not filter.<d>.<key> is null
    assert.deepEqual(parseFilterDrivers('filter.clean\nfilter.lfs.clean\n'), ['lfs'])
    assert.deepEqual(parseFilterDrivers('filter.clean\n'), [])
    assert.equal(parseFilterDrivers('garbage\n'), null)
    assert.equal(parseFilterDrivers('filter..clean\n'), null)
    assert.equal(parseFilterDrivers('filter.lfs.clean\ngarbage\n'), null)
  })
  test('no element moves git elsewhere (-C, --git-dir, --work-tree, --exec-path)', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['fleet_git_log', { rev: 'HEAD', paths: ['src/a.ts'], max_count: 3 }], ['fleet_git_diff', { from: 'HEAD~1', to: 'HEAD', stat: true, paths: ['a'] }],
      ['fleet_git_show', { rev: 'HEAD', path: 'a.txt' }], ['fleet_git_status', {}], ['fleet_git_diff', { to: 'HEAD' }],
    ]
    for (const [name, args] of cases) for (const a of argvOf(name, args)) {
      assert.notEqual(a, '-C', `${name}: ${a}`)
      for (const bad of ['--git-dir', '--work-tree', '--exec-path']) assert.ok(!a.startsWith(bad), `${name}: ${a}`)
    }
  })
  for (const name of GITS) test(`${name}: the fixed prefix, then the op`, () => {
    const argv = argvOf(name, MINIMAL[name])
    assert.deepEqual(argv.slice(0, PREFIX.length), PREFIX)
    assert.equal(argv[PREFIX.length], OP[name])
    assert.equal(argv[PREFIX.length + 1], IGNORE_SUBMODULES, `${name}: --ignore-submodules=dirty right after the op`)
  })
  for (const name of GITS) test(`${name}: -c format.pretty=medium immediately after -c log.showSignature=false`, () => {
    const argv = argvOf(name, MINIMAL[name])
    const i = argv.indexOf('log.showSignature=false')
    assert.ok(i > 0)
    assert.deepEqual(argv.slice(i - 1, i + 3), ['-c', 'log.showSignature=false', '-c', 'format.pretty=medium'])
    assert.ok(argv.indexOf('diff.submodule=short') < argv.indexOf(OP[name]), 'diff.submodule=short before the op')
    assert.equal(argv[argv.indexOf('diff.submodule=short') - 1], '-c')
  })
  for (const name of ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show'] as const) test(`${name} carries --no-ext-diff --no-textconv --no-color`, () => {
    const argv = argvOf(name, MINIMAL[name])
    for (const f of SAFE_FLAGS) assert.ok(argv.includes(f), `${name} lacks ${f}: ${JSON.stringify(argv)}`)
  })
  test('fleet_git_status carries none of them (git status refuses them)', () => {
    const argv = argvOf('fleet_git_status', {})
    for (const f of SAFE_FLAGS) assert.ok(!argv.includes(f), `status carries ${f}`)
  })
  test('paths come last, after a --', () => {
    for (const [name, args] of [
      ['fleet_git_log', { paths: ['src/a.ts', 'README.md'] }],
      ['fleet_git_diff', { from: 'HEAD~1', paths: ['src/a.ts', 'README.md'] }],
    ] as const) {
      const argv = argvOf(name, args)
      const dd = argv.indexOf('--')
      assert.ok(dd > PREFIX.length, `${name}: no -- in ${JSON.stringify(argv)}`)
      assert.deepEqual(argv.slice(dd + 1), ['src/a.ts', 'README.md'])
    }
  })
  test('a revision is never taken for an option: it does not start with -', () => {
    // the rule refuses it outright (G2); this guards the shape too
    refusal('fleet_git_log', { rev: '--output=/tmp/x' }, 'rev')
  })
})

describe('G2 revisions, paths and counts', () => {
  const GOOD_REVS = ['HEAD', 'HEAD~3', 'HEAD^', 'main', 'refs/heads/main', 'fleet/card-12', 'v1.2.0', 'abc1234', 'HEAD^{tree}', 'HEAD@{1}', 'a'.repeat(200)]
  const BAD_REVS = ['', '-p', '--output=/tmp/x', 'a..b', 'a...b', 'main..', '@{1}', '.hidden', 'a b', 'x;rm', 'HEAD:src/a.ts', 'a\nb', 'a'.repeat(201), 'a\0b']
  for (const rev of GOOD_REVS) test(`rev ${JSON.stringify(rev.slice(0, 24))} is taken`, () => {
    argvOf('fleet_git_log', { rev })
    argvOf('fleet_git_show', { rev })
  })
  for (const rev of BAD_REVS) test(`rev ${JSON.stringify(rev.slice(0, 24))} is refused`, () => {
    refusal('fleet_git_log', { rev }, 'rev')
    refusal('fleet_git_show', { rev }, 'rev')
    refusal('fleet_git_diff', { from: rev }, 'from')
    refusal('fleet_git_diff', { to: rev }, 'to')
  })
  test('a non-string revision is refused', () => {
    refusal('fleet_git_log', { rev: 3 }, 'rev')
    refusal('fleet_git_diff', { from: ['HEAD'] }, 'from')
  })

  const GOOD_PATHS = ['src/a.ts', 'README.md', '.github/workflows/ci.yml', 'a..b', 'dir/', 'a b.txt']
  const BAD_PATHS = ['', '/etc/passwd', '../x', 'a/../../b', 'a/..', '..', '-rf', '--output=x', ':(top)x', ':!x', 'a\0b']
  for (const p of GOOD_PATHS) test(`path ${JSON.stringify(p)} is taken`, () => {
    argvOf('fleet_git_log', { paths: [p] })
    argvOf('fleet_git_show', { rev: 'HEAD', path: p })
  })
  for (const p of BAD_PATHS) test(`path ${JSON.stringify(p)} is refused`, () => {
    refusal('fleet_git_log', { paths: [p] }, 'paths')
    refusal('fleet_git_diff', { paths: ['ok.txt', p] }, 'paths')
    refusal('fleet_git_show', { rev: 'HEAD', path: p }, 'path')
  })
  test('at most 64 paths', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.txt`)
    argvOf('fleet_git_log', { paths: many(64) })
    refusal('fleet_git_log', { paths: many(65) }, 'paths')
    refusal('fleet_git_diff', { paths: many(65) }, 'paths')
  })
  test('paths must be an array of strings', () => {
    refusal('fleet_git_log', { paths: 'src/a.ts' }, 'paths')
    refusal('fleet_git_log', { paths: [1] }, 'paths')
  })
  test('max_count is an integer 1..200', () => {
    argvOf('fleet_git_log', { max_count: 1 })
    argvOf('fleet_git_log', { max_count: 200 })
    for (const n of [0, -1, 201, 1.5, '5', 1e300]) refusal('fleet_git_log', { max_count: n }, 'max_count')
  })
  test('stat is a boolean', () => {
    argvOf('fleet_git_diff', { stat: true })
    refusal('fleet_git_diff', { stat: 'yes' }, 'stat')
  })
  test('an unknown key is refused, naming it', () => {
    refusal('fleet_git_log', { rev: 'HEAD', exec: 'x' }, 'exec')
    refusal('fleet_git_status', { paths: ['a'] }, 'paths')
    refusal('fleet_git_show', { rev: 'HEAD', paths: ['a'] }, 'paths')
  })
  test('fleet_git_show needs rev', () => {
    refusal('fleet_git_show', {}, 'rev')
  })
  test('a non-object input and an unknown tool are refused', () => {
    for (const bad of [null, [], 'HEAD', 3, undefined]) refusal('fleet_git_log', bad)
    refusal('fleet_git_push', {})
    refusal('fleet_handoff', {})
    refusal('constructor', {})
  })
})

describe('G3 the environment and the cap', () => {
  test('GIT_ENV', () => {
    assert.deepEqual({ ...GIT_ENV }, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' })
  })
  test('GIT_OUTPUT_CAP is 64 KiB', () => {
    assert.equal(GIT_OUTPUT_CAP, 65536)
  })
})

// ---- G4: a real repository, laid out as fleetd lays a pipeline's worktree (a separate git dir) ----

const gitEnv = (gitDir: string, work: string, home: string) =>
  ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_DIR: gitDir, GIT_WORK_TREE: work, ...GIT_ENV })

describe('G4 every argv runs against a real repository and runs none of its programs', () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-4j-git-'))
  const work = join(root, 'work')
  const gitDir = join(root, 'repo.git')
  const marker = join(root, 'ran')
  const evil = join(root, 'evil.sh')
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  }
  const setup = (...args: string[]) => execFileSync('git', [`--git-dir=${gitDir}`, `--work-tree=${work}`, ...args], { env: base, cwd: work, encoding: 'utf8' })

  // One setup for the describe. Two commits, the second signed (a gpgsig header, as the reviewer's
  // recipe: cat-file, insert the header, hash-object -t commit -w, update-ref); then the repository's
  // own config names a program for everything git could run, each writing the marker; a modified
  // file for diff and status, and two stat-dirty files (same content, a new mtime before every run)
  // whose attributes name a clean filter and a process filter, which a plain `git diff` or
  // `git status` runs to re-hash them (measured on git 2.53.0).
  execFileSync('mkdir', ['-p', join(work, 'src')])
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> ${marker}\nif [ -n "$1" ] && [ -f "$1" ]; then cat "$1"; else cat; fi\n`)
  chmodSync(evil, 0o755)
  execFileSync('git', ['init', '-q', '--bare', gitDir], { env: base })
  setup('config', 'core.bare', 'false')
  writeFileSync(join(work, 'a.txt'), 'first line\n')
  writeFileSync(join(work, 'src', 'b.ts'), 'export const b = 1\n')
  writeFileSync(join(work, 'c.txt'), 'same\n')
  writeFileSync(join(work, 'd.md'), 'same\n')
  writeFileSync(join(work, 'e.cfg'), 'same\n')
  writeFileSync(join(work, 'f.ini'), 'same\n')
  setup('add', '.')
  setup('commit', '-q', '-m', 'first commit')
  writeFileSync(join(work, 'a.txt'), 'first line\nsecond line\n')
  writeFileSync(join(work, '.gitattributes'), '*.txt diff=evil filter=evil\n*.md filter=evilp\n')
  setup('add', '.')
  setup('commit', '-q', '-m', 'second commit')
  const head = setup('cat-file', 'commit', 'HEAD')
  const signed = head.replace(/^(committer .*\n)/m, '$1gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n')
  assert.notEqual(signed, head)
  const signedId = execFileSync('git', [`--git-dir=${gitDir}`, 'hash-object', '-t', 'commit', '-w', '--stdin'], { env: base, input: signed, encoding: 'utf8' }).trim()
  setup('update-ref', 'HEAD', signedId)
  // $GIT_DIR/info/attributes names two more drivers: --attr-source does not cover this file
  execFileSync('mkdir', ['-p', join(gitDir, 'info')])
  writeFileSync(join(gitDir, 'info', 'attributes'), '*.cfg filter=infoc\n*.ini filter=infop\n')
  writeFileSync(join(work, 'src', 'b.ts'), 'export const b = 2\n')
  for (const [k, v] of [
    ['diff.external', evil], ['diff.evil.textconv', evil], ['diff.evil.command', evil], ['core.fsmonitor', evil],
    ['log.showSignature', 'true'], ['gpg.program', evil], ['gpg.openpgp.program', evil],
    ['format.pretty', '%h %G? %s'], ['pretty.medium', '%h %G? %s'],
    ['filter.evil.clean', `${evil} gattr-clean`], ['filter.evilp.process', `${evil} gattr-process`],
    ['filter.infoc.clean', `${evil} info-clean`], ['filter.infop.process', `${evil} info-process`],
    // the pager settings prove nothing here (execFileSync gives git no TTY, so no pager runs);
    // --no-pager is pinned by G1
    ['core.pager', evil], ['pager.log', evil],
    ['core.hooksPath', join(root, 'hooks')],
  ] as const) setup('config', k, v)
  execFileSync('mkdir', ['-p', join(root, 'hooks')])
  for (const h of ['post-checkout', 'post-index-change', 'reference-transaction']) {
    writeFileSync(join(root, 'hooks', h), `#!/bin/sh\necho hook ${h} >> ${marker}\n`)
    chmodSync(join(root, 'hooks', h), 0o755)
  }

  const DIRTY = ['c.txt', 'd.md', 'e.cfg', 'f.ini']
  const env = gitEnv(gitDir, work, root)
  // the session's facts, from the two reads run for real (a driver read's exit 1 is "none")
  const facts = (): { format: ObjectFormat; drivers: string[] } => {
    const f = objectFormatArgv()
    const format = execFileSync(f[0]!, f.slice(1), { cwd: work, encoding: 'utf8', env }).trim() as ObjectFormat
    const d = filterDriversArgv()
    const r = spawnSync(d[0]!, d.slice(1), { cwd: work, encoding: 'utf8', env })
    assert.ok(r.status === 0 || r.status === 1, `the driver read failed: ${r.stderr}`)
    const drivers = parseFilterDrivers(r.status === 1 ? '' : r.stdout)
    assert.ok(drivers !== null)
    return { format, drivers }
  }
  let tick = 1_000_000_000
  const run = (name: string, args: Record<string, unknown>): string => {
    const { format, drivers } = facts()
    const argv = argvOf(name, args, format, drivers)
    assert.equal(argv[0], 'git')
    rmSync(marker, { force: true })
    tick += 100
    for (const f of DIRTY) utimesSync(join(work, f), tick, tick)   // stat-dirty: git re-hashes them
    const out = execFileSync(argv[0]!, argv.slice(1), { cwd: work, encoding: 'utf8', env: gitEnv(gitDir, work, root) })
    assert.ok(!existsSync(marker), `${name} ${JSON.stringify(args)} ran a program the repository configured: ${existsSync(marker) ? execFileSync('cat', [marker], { encoding: 'utf8' }) : ''}`)
    return out
  }

  test('the fixture bites: plain git runs the programs (gpg on log and show, every filter on diff and status)', () => {
    const plainRun = (argv: string[]): string => {
      rmSync(marker, { force: true })
      tick += 100
      for (const f of DIRTY) utimesSync(join(work, f), tick, tick)
      spawnSync('git', ['--no-pager', ...argv], { cwd: work, env, stdio: 'ignore' })   // a refused filter may fail it
      return existsSync(marker) ? execFileSync('cat', [marker], { encoding: 'utf8' }) : ''
    }
    for (const plain of [['log', '-1'], ['show', 'HEAD']]) assert.match(plainRun(plain), /--verify|--status-fd|-bsau/, `plain git ${plain.join(' ')} ran no gpg`)
    // format.pretty's %G? runs gpg even with log.showSignature off
    assert.match(plainRun(['-c', 'log.showSignature=false', 'log', '-1']), /--verify|--status-fd/, 'format.pretty %G? ran no gpg: the fixture does not test it')
    // each driver alone (the other files' mtimes left alone would hide nothing: all four are dirty)
    for (const op of ['diff', 'status']) for (const tag of ['gattr-clean', 'gattr-process', 'info-clean', 'info-process']) {
      assert.ok(plainRun([op]).includes(tag), `plain git ${op} did not run ${tag}: the fixture does not test it`)
    }
    // and --attr-source alone (G463's first ruling) still runs the info/attributes drivers
    for (const op of ['diff', 'status']) {
      const out = plainRun(['-c', 'core.attributesFile=/dev/null', `--attr-source=${SHA1_EMPTY}`, op])
      assert.ok(out.includes('info-clean') || out.includes('info-process'), `--attr-source alone stopped the info/attributes drivers on ${op}`)
    }
  })
  test('the reads find sha1 and the four drivers', () => {
    const { format, drivers } = facts()
    assert.equal(format, 'sha1')
    assert.deepEqual([...drivers].sort(), ['evil', 'evilp', 'infoc', 'infop'])
  })
  test('objectFormatArgv prints sha1', () => {
    const argv = objectFormatArgv()
    const out = execFileSync(argv[0]!, argv.slice(1), { cwd: work, encoding: 'utf8', env: gitEnv(gitDir, work, root) })
    assert.equal(out.trim(), 'sha1')
  })
  test('fleet_git_log', () => {
    const out = run('fleet_git_log', {})
    assert.match(out, /second commit/)
    assert.match(out, /first commit/)
    assert.match(run('fleet_git_log', { max_count: 1 }), /second commit/)
    assert.doesNotMatch(run('fleet_git_log', { max_count: 1 }), /first commit/)
    assert.doesNotMatch(run('fleet_git_log', { rev: 'HEAD~1' }), /second commit/)
    assert.doesNotMatch(run('fleet_git_log', { paths: ['src/b.ts'] }), /second commit/)
  })
  test('fleet_git_diff', () => {
    const between = run('fleet_git_diff', { from: 'HEAD~1', to: 'HEAD' })
    assert.match(between, /\+second line/)
    const worktree = run('fleet_git_diff', {})   // the work tree against the index
    assert.match(worktree, /\+export const b = 2/)
    assert.doesNotMatch(worktree, /c\.txt|d\.md|e\.cfg|f\.ini/)
    assert.match(run('fleet_git_diff', { to: 'HEAD' }), /\+export const b = 2/)
    assert.match(run('fleet_git_diff', { from: 'HEAD~1', to: 'HEAD', stat: true }), /a\.txt\s*\|/)
    assert.doesNotMatch(run('fleet_git_diff', { from: 'HEAD~1', to: 'HEAD', paths: ['src/b.ts'] }), /second line/)
  })
  test('fleet_git_show', () => {
    assert.match(run('fleet_git_show', { rev: 'HEAD' }), /second (commit|line)/)
    assert.match(run('fleet_git_show', { rev: 'HEAD', path: 'a.txt' }), /second line/)
    assert.doesNotMatch(run('fleet_git_show', { rev: 'HEAD~1', path: 'a.txt' }), /second line/)
  })
  test('fleet_git_status', () => {
    const out = run('fleet_git_status', {})
    assert.match(out, /b\.ts/)
    assert.doesNotMatch(out, /c\.txt|d\.md|e\.cfg|f\.ini/)
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })
})

describe('G4 a sha256 repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-4j-git256-'))
  const work = join(root, 'work')
  const gitDir = join(root, 'repo.git')
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  }
  const setup = (...args: string[]) => execFileSync('git', [`--git-dir=${gitDir}`, `--work-tree=${work}`, ...args], { env: base, cwd: work })
  execFileSync('mkdir', ['-p', work])
  execFileSync('git', ['init', '-q', '--bare', '--object-format=sha256', gitDir], { env: base })
  setup('config', 'core.bare', 'false')
  writeFileSync(join(work, 'a.txt'), 'one\n')
  setup('add', '.')
  setup('commit', '-q', '-m', 'only commit')
  writeFileSync(join(work, 'a.txt'), 'two\n')
  const exec = (argv: string[]) => execFileSync(argv[0]!, argv.slice(1), { cwd: work, encoding: 'utf8', env: gitEnv(gitDir, work, root) })

  test('objectFormatArgv prints sha256, the driver read finds none (exit 1), and the sha256 argv runs', () => {
    assert.equal(exec(objectFormatArgv()).trim(), 'sha256')
    const d = filterDriversArgv()
    const r = spawnSync(d[0]!, d.slice(1), { cwd: work, encoding: 'utf8', env: gitEnv(gitDir, work, root) })
    assert.equal(r.status, 1)
    assert.deepEqual(parseFilterDrivers(r.stdout), [])
    assert.match(exec(argvOf('fleet_git_log', {}, 'sha256')), /only commit/)
    assert.match(exec(argvOf('fleet_git_diff', {}, 'sha256')), /\+two/)
    assert.match(exec(argvOf('fleet_git_status', {}, 'sha256')), /a\.txt/)
    assert.match(exec(argvOf('fleet_git_show', { rev: 'HEAD', path: 'a.txt' }, 'sha256')), /one/)
  })
  after(() => { rmSync(root, { recursive: true, force: true }) })
})
