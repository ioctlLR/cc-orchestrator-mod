// 4j (STEP-2-PLAN §3 4j; DESIGN §6 Anthropic agents, Questions, Read-only types, §10, §11a): the mod's
// agent role, driven through the plugin with the options DESIGN §11a's launch line passes
// (`role: agent, task, attempt, git`). The test's hooks stand for the engine and for fleetd's wire
// `PreToolUse` hook beneath the plugin.
//
// The measured pattern (SPIKE.md §14 items 5 and 6; G452): fleetd's wire hook fires only beneath a
// `tool.call` hook that awaits `next(e)`; a `tool.check` hook on the same tool then sees the verdict
// structured: `next(e)` resolves to `{ decision: 'allow', hook: 'PreToolUse' }` or `{ decision:
// 'deny', reason: 'PreToolUse:<tool> hook error: <fleetd's reason>', hook: 'PreToolUse' }`. On an
// allow the engine's own bottom then answers an error ("<plugin> registered the tool … but no
// tool.call hook answered this call"), since nothing beneath runs a mod tool.
//
// How this file stands for that (the kit's order, probed 2026-11-04 on 2.1.318): `$.tool.call` runs
// the plugin's `tool.call` hook; its `next(e)` raises the test's `classic.PreToolUse`, then (no deny
// there) the plugin's `tool.check`, whose `next(e)` reaches the test's `tool.check`, then the test's
// `tool.call` bottom. Two routes for fleetd's deny are both covered:
//   engine route: the test's `tool.check` answers the engine-shaped deny above (what 2.1.318 does);
//   kit route:    the test's `classic.PreToolUse` answers `{ deny }`, which in the kit ends the call
//                 before any `tool.check` fires (`next(e)` resolves to `{ isError, text: <reason> }`),
//                 so the plugin holds no record.
//
// Seams: mod/hooks/agent/index.ts `registerAgent(on, options)` (register.ts calls it beside
// registerClient, for role agent only) and `startAgent($, e, options)` (from register.ts's one
// session.start); mod/hooks/lib/agent-schemas.ts (test/mod-lib/agent-schemas.test.ts pins it).
//
// Pins:
//  R1 session.start registers, with `isDeferred: false`, AGENT_SCHEMAS[name] as `inputSchema` and a
//     non-empty description: fleet_handoff, fleet_ask, fleet_escalate, fleet_verdict, fleet_answer;
//     and with `git: true` (only then) fleet_git_log, fleet_git_diff, fleet_git_show, fleet_git_status.
//     Names as-is (G61): the model sees `mcp__fleet__<name>`.
//  R2 a registration refused (as `--tools` refuses an unnamed mod tool, or `--tools ""` all of them,
//     A-S5; G434) is caught: session.start resolves, the other registrations still happen, and a
//     `ui.log` line at `to: 'debug'` names each refused tool. Nothing is thrown or shown to a person
//     (no toast, no status, no log above debug for it).
//  R3 the stub's "not built yet" line is gone.
//  R4 hooks: role agent hooks only session.start, tool.check and tool.call; every tool.check and
//     tool.call hook has a matcher `{ tool: 'mcp__fleet__<one of the nine>' }` (no guard, no
//     unmatched hook), and each of the nine has both. Role client hooks no tool.check. Bash and an
//     MCP tool of another server reach the engine untouched.
//  P1 allow: the stub answers `{ result: STUB_ANSWERS[name] }` exactly (no deny, no isError), after
//     fleetd's verdict: the wire hook and the check come first. It calls nothing (no process, no
//     fetch, no file write): fleetd records the call from the wire hook, never from the mod.
//  P2 deny on the engine route: `{ deny }` holding fleetd's reason (the text after `hook error: `),
//     without the `PreToolUse:` prefix; no stub text; for a git tool no process runs.
//  P3 deny on the kit route (no record): `{ deny }` with "fleetd did not allow this call"; no stub
//     text, no process. The error text `next(e)` resolved to is not matched (G452).
//  P4 `next(e)` throwing (the engine beneath fails after an allow was recorded): `{ deny }` with
//     "fleetd did not allow this call"; for a git tool no process runs. Records are keyed by
//     `tool_use_id` and a throw drops the call's record: afterwards (denied on the kit route, so no
//     new check) neither a new id on the same tool nor a replay of the thrown id runs.
//  P5 an `ask` from the check is not an allow: `{ deny }`, no process.
//  P6 a recorded allow is consumed by its call: the same `tool_use_id` again, denied on the kit
//     route (so no new check), is denied and runs nothing.
//  P7 a `$.tool.check` query (no `tool_use_id`) records nothing: a later call denied on the kit
//     route is denied. A record is honoured only by a call of the tool it was recorded for: a
//     check of fleet_git_status under `tu-x` does not let a fleet_git_log call `tu-x` run. The
//     plugin's `tool.check` hook passes the verdict through unchanged (a deny keeps its reason, an
//     allow stays an allow).
//  G1 git tools, allowed: exactly one `$.process.run` of the op, argv = gitArgv(name, args, facts)
//     (the args less the call's envelope: tool, tool_use_id, agentId, requestMeta, consent),
//     init.env ⊇ GIT_ENV, no GIT_DIR / GIT_WORK_TREE set by the mod; run only after the check; the
//     answer is `{ result }` holding stdout. `facts` (G463 as amended) is the repository's object
//     format, read with objectFormatArgv(), and its filter drivers, read with filterDriversArgv()
//     and parsed by parseFilterDrivers (exit 1 is "no drivers"). Each read happens at most once per
//     session, before the first op: at session start, or lazily after the first call's check (not
//     pinned which). A sha256 answer gives sha256's argv. A read is good only when
//     isStdoutTruncated is false and its exit is 0 (the driver read: 0 or 1); the format must be
//     exactly `sha1` or `sha256`; anything else (or driver names parseFilterDrivers refuses) is a
//     `{ deny }` and no op runs. The argv's fixed prefix is the lib's (test/mod-lib/agent-schemas
//     .test.ts G1: format.pretty=medium, diff.submodule=short, --ignore-submodules=dirty among it).
//  G2 arguments gitArgv refuses: `{ deny }` with its message, and no op runs. They are refused
//     after `next(e)` (G463): fleetd's wire hook and the check see the attempt first, and a deny
//     from fleetd there wins (its reason, not gitArgv's).
//  G3 output: stdout over 64 KiB is cut to at most GIT_OUTPUT_CAP bytes of it plus a note saying it
//     was cut, never inside a multi-byte character; the engine's own truncation
//     (isStdoutTruncated) gets the note too.
//  G4 a non-zero exit is `{ deny }` holding git's stderr (G462), itself cut at the cap.
//  G5 no other process: every `$.process.run` argv starts with `git`; `$.process.spawn` never.
//     With `git: false` a fleet_git_* call (whose hook exists, R4) runs no process and is denied.
// Not pinned: descriptions' wording; the 10-minute drop of an unread record (G452: the kit cannot
// leave a check without its call, and no engine path raises one but a query, which P7 covers);
// how the output note is worded beyond /cut|truncat/i; where stderr sits in a successful answer.
import { test, expect, describe, mock } from 'claude-code/testing'
import type { EngineInterface, On, SessionStartInput } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { register } from '../register.ts'
import { registerAgent, startAgent } from './index.ts'
import {
  AGENT_SCHEMAS, GIT_ENV, GIT_OUTPUT_CAP, STUB_ANSWERS, filterDriversArgv, gitArgv, objectFormatArgv, type ObjectFormat,
} from '../lib/agent-schemas.ts'

// The seam, checked by `tsc -p mod`.
export const seam: {
  registerAgent: (on: On, options: FleetOptions) => void
  startAgent: ($: EngineInterface, e: SessionStartInput, options: FleetOptions) => Promise<void>
} = { registerAgent, startAgent }

const START = { cwd: '/work/checkout', surface: null, isInteractive: false } as const
const LAUNCH = { role: 'agent', task: '12', attempt: 3, git: false } as const
const LAUNCH_GIT = { role: 'agent', task: '12', attempt: 3, git: true } as const

const STUBS = ['fleet_handoff', 'fleet_ask', 'fleet_escalate', 'fleet_verdict', 'fleet_answer'] as const
const GITS = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'] as const
const ALL = [...STUBS, ...GITS] as const
type Stub = (typeof STUBS)[number]
type Git = (typeof GITS)[number]
const full = (name: string) => `mcp__fleet__${name}`

const FALLBACK = 'fleetd did not allow this call'
const FLEETD_REASON = 'fleetd: citation src/x.ts:9 is outside the worktree'

/** Valid arguments per tool, as the model would send them. */
const ARGS: Record<Stub | Git, Record<string, unknown>> = {
  fleet_handoff: { outcome: 'done', summary: 'wrote the export', citations: [] },
  fleet_ask: { question: 'Which bucket?', citations: [] },
  fleet_escalate: { reason: 'the spec contradicts itself', citations: [] },
  fleet_verdict: { decision: 'accept', notes: 'tests cover the card', citations: [] },
  fleet_answer: { answer: 'use staging', citations: [] },
  fleet_git_log: { rev: 'HEAD~2', paths: ['src/a.ts'], max_count: 5 },
  fleet_git_diff: { from: 'HEAD~1', to: 'HEAD', stat: true },
  fleet_git_show: { rev: 'HEAD', path: 'a.txt' },
  fleet_git_status: {},
}

/** How fleetd's wire hook (and the engine around it) answers the next call. */
type Wire = 'allow' | 'deny-engine' | 'deny-kit' | 'ask' | 'throw-beneath'

/** A read's raw answer, returned verbatim (stderr '', isStderrTruncated false). */
type ReadAnswer = { exitCode: number; stdout: string; isStdoutTruncated?: boolean }
const raw = (a: ReadAnswer) => ({ exitCode: a.exitCode, stdout: a.stdout, stderr: '', isStdoutTruncated: a.isStdoutTruncated ?? false, isStderrTruncated: false })

type Git_ = { exitCode?: number; stdout?: string; stderr?: string; isStdoutTruncated?: boolean }

type World = {
  wire: Wire
  git: Git_
  /** How the object-format read answers: a format, or a failure. */
  format: ObjectFormat | 'fail' | ReadAnswer
  /** Object-format reads, apart from `ran`. */
  probes: string[][]
  /** How the filter-driver read answers: its stdout, 'none' (exit 1: no drivers), or a failure. */
  drivers: string | 'none' | 'fail' | ReadAnswer
  /** Filter-driver reads, apart from `ran`. */
  driverReads: string[][]
  /** Names whose $.tool.register the engine refuses ('*' refuses all). */
  refuse: Set<string>
  registered: { name: string; description: unknown; inputSchema: unknown; isDeferred: unknown }[]
  logs: { text: string; to: unknown }[]
  shown: string[]
  ran: { argv: string[]; init: { env?: Record<string, string> } | undefined }[]
  order: string[]
  forbidden: string[]
  reachedEngine: string[]
  start: () => Promise<unknown>
  call: (name: string, args?: Record<string, unknown>, id?: string, envelope?: Record<string, unknown>) => Promise<unknown>
}

function world($: { session: { start: (s: typeof START) => Promise<unknown> }; tool: { call: (e: never) => Promise<unknown> } }, on: On): World {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, {})
  let n = 0
  const w: World = {
    wire: 'allow', git: {}, format: 'sha1', probes: [], drivers: 'filter.lfs.clean\nfilter.lfs.process\nfilter.lfs.required\n', driverReads: [], refuse: new Set(), registered: [], logs: [], shown: [], ran: [], order: [], forbidden: [], reachedEngine: [],
    start: async () => { const r = await $.session.start(START); w.order.push('started'); return r },
    call: (name, args = {}, id, envelope = {}) => $.tool.call({ tool: full(name), tool_use_id: id ?? `tu-${++n}`, ...envelope, ...args } as never),
  }
  on('session.id', () => ({ value: 'sess-agent-1' }) as never)
  on('session.cwd', () => ({ value: START.cwd }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }) as never)
  on('session.surfaces', () => ({ value: [] }) as never)
  on('ui.log', ($, e) => { w.logs.push({ text: e.text, to: (e as { to?: unknown }).to }); return { value: undefined } as never })
  on('ui.status', ($, e) => { w.shown.push(`status ${JSON.stringify(e)}`); return { value: undefined } as never })
  on('ui.toast', ($, e) => { w.shown.push(`toast ${JSON.stringify(e)}`); return { value: undefined } as never })
  on('tool.register', ($, e) => {
    const t = e as unknown as { name: string; description: unknown; inputSchema: unknown; isDeferred: unknown }
    if (w.refuse.has('*') || w.refuse.has(t.name)) {
      return { deny: `$.tool.register: "${t.name}" refused: this session has no built-in tools (--tools ""), so it takes none from plugins` } as never
    }
    w.registered.push({ name: t.name, description: t.description, inputSchema: t.inputSchema, isDeferred: t.isDeferred })
    return { value: { tool: full(t.name) } } as never
  })
  on('process.run', ($, e) => {
    const r = e as unknown as { argv: string[]; init?: { env?: Record<string, string> } }
    if (r.argv.at(-2) === 'rev-parse' && r.argv.at(-1) === '--show-object-format') {
      w.probes.push([...r.argv])
      w.order.push('probe')
      return { value: typeof w.format === 'object' ? raw(w.format) : w.format === 'fail'
        ? { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false }
        : { exitCode: 0, stdout: `${w.format}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
    }
    if (r.argv.at(-4) === 'config' && r.argv.at(-3) === '--name-only' && r.argv.at(-2) === '--get-regexp') {
      w.driverReads.push([...r.argv])
      w.order.push('drivers')
      const d = w.drivers
      return { value: typeof d === 'object' ? raw(d) : d === 'fail' ? { exitCode: 128, stdout: '', stderr: 'fatal: bad config', isStdoutTruncated: false, isStderrTruncated: false }
        : d === 'none' ? { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
        : { exitCode: 0, stdout: d, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
    }
    w.ran.push({ argv: [...r.argv], init: r.init })
    w.order.push('process.run')
    const g = w.git
    return { value: { exitCode: g.exitCode ?? 0, stdout: g.stdout ?? 'git says hello\n', stderr: g.stderr ?? '', isStdoutTruncated: g.isStdoutTruncated ?? false, isStderrTruncated: false } } as never
  })
  for (const ev of ['http.fetch', 'fs.write', 'session.send', 'agent.register', 'agent.spawn', 'command.register', 'prompt.submit', 'ui.open'] as const) {
    on(ev as 'session.send', ($, e) => {
      w.forbidden.push(`${ev} ${JSON.stringify(e).slice(0, 120)}`)
      throw new Error(`test: ${ev} is not expected from the agent role`)
    })
  }
  on('process.spawn', async function* ($: unknown, e: unknown) {
    w.forbidden.push(`process.spawn ${JSON.stringify(e).slice(0, 120)}`)
    throw new Error('test: process.spawn is not expected from the agent role')
  } as never)
  // fleetd's wire hook, as the kit raises it (the kit route's deny ends the call here).
  on('classic.PreToolUse', ($, e) => {
    w.order.push('wire')
    return (w.wire === 'deny-kit' ? { deny: FLEETD_REASON } : {}) as never
  })
  // The engine's permission step with the wire hook's verdict in it, as 2.1.318 reports it.
  on('tool.check', ($, e) => {
    w.order.push('check')
    const tool = String(e.tool)
    const v = w.wire === 'deny-engine'
      ? { decision: 'deny', reason: `PreToolUse:${tool} hook error: ${FLEETD_REASON}`, hook: 'PreToolUse' }
      : w.wire === 'ask' ? { decision: 'ask', reason: 'needs a person', hook: 'PreToolUse' }
      : { decision: 'allow', hook: 'PreToolUse' }
    return v as never
  })
  // The engine beneath every plugin: a mod tool nothing answered is an error; anything else "ran".
  on('tool.call', ($, e) => {
    const tool = String(e.tool)
    w.reachedEngine.push(tool)
    w.order.push('engine')
    if (w.wire === 'throw-beneath') throw new Error('test: the engine beneath failed')
    if (tool.startsWith('mcp__fleet__')) {
      const text = `fleet registered the tool ${tool.slice('mcp__fleet__'.length)} but no tool.call hook answered this call`
      return { isError: true, result: text, text } as never
    }
    return { result: 'ran by the engine' } as never
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  return w
}

const resultOf = (r: unknown): string => {
  const a = r as { result?: unknown; deny?: unknown; isError?: unknown }
  expect(a.deny, `answered { deny }: ${String(a.deny)}`).toBeUndefined()
  expect(a.isError, 'the engine’s error result leaked through').toBeUndefined()
  expect(typeof a.result, `result: ${JSON.stringify(a.result)}`).toBe('string')
  return a.result as string
}
const denyOf = (r: unknown): string => {
  const a = r as { result?: unknown; deny?: unknown }
  expect(a.result, `a refusal answered { result }: ${JSON.stringify(a.result)}`).toBeUndefined()
  expect(typeof a.deny, `deny: ${JSON.stringify(a.deny)}`).toBe('string')
  for (const t of Object.values(STUB_ANSWERS)) expect(a.deny).not.toContain(t)
  return a.deny as string
}
/** The world's default facts: sha1, and the one driver its default driver read names. */
const expectedArgv = (name: string, args: Record<string, unknown>, format: ObjectFormat = 'sha1', drivers: readonly string[] = ['lfs']): string[] => {
  const r = gitArgv(name, args, { format, drivers })
  if (!('argv' in r)) throw new Error(`test: gitArgv refused ${name} ${JSON.stringify(args)}: ${r.error}`)
  return r.argv
}

// ---- R: registration and hooks ----

describe('R1 registration at session.start', () => {
  for (const [label, options, names] of [
    ['git false: the five stubs only', LAUNCH, STUBS],
    ['git true: the five stubs and the four git tools', LAUNCH_GIT, ALL],
  ] as const) test(label, { options }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.registered.map(r => r.name).sort()).toEqual([...names].sort())
    for (const r of w.registered) {
      expect(r.isDeferred, r.name).toBe(false)
      expect(r.inputSchema, r.name).toEqual(AGENT_SCHEMAS[r.name as Stub | Git])
      expect(typeof r.description, r.name).toBe('string')
      expect((r.description as string).trim(), r.name).not.toBe('')
    }
    expect(w.forbidden).toEqual([])
  })
})

describe('R2 a refused registration is normal (G434)', () => {
  test('--tools "" refuses all nine: session.start resolves, each logged at debug', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    w.refuse.add('*')
    await expect(w.start()).resolves.toEqual({ cwd: START.cwd })
    for (const name of ALL) {
      expect(w.logs.some(l => l.to === 'debug' && l.text.includes(name)), `no debug line names ${name}: ${JSON.stringify(w.logs)}`).toBe(true)
    }
    expect(w.logs.filter(l => l.to !== 'debug')).toEqual([])
    expect(w.shown).toEqual([])
  })
  test("a producer's --tools refuses the check set: the rest still register", { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    w.refuse.add('fleet_verdict').add('fleet_answer')
    await w.start()
    expect(w.registered.map(r => r.name).sort())
      .toEqual(['fleet_ask', 'fleet_escalate', 'fleet_git_diff', 'fleet_git_log', 'fleet_git_show', 'fleet_git_status', 'fleet_handoff'])
    expect(w.logs.some(l => l.to === 'debug' && l.text.includes('fleet_verdict'))).toBe(true)
    expect(w.logs.some(l => l.to === 'debug' && l.text.includes('fleet_answer'))).toBe(true)
    expect(w.shown).toEqual([])
  })
  test('a judge refused the producer set and the first in the list: the rest still register', { options: LAUNCH }, async ($, on) => {
    const w = world($, on)
    w.refuse.add('fleet_handoff').add('fleet_ask')
    await w.start()
    expect(w.registered.map(r => r.name).sort()).toEqual(['fleet_answer', 'fleet_escalate', 'fleet_verdict'])
  })
})

describe('R3 the stub line is gone', () => {
  test('no "not built yet" log', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.logs.filter(l => /not built yet/i.test(l.text))).toEqual([])
  })
})

/** A recording `on` for calling register() directly: each event with its matcher. */
function recordingOn(): { on: On; hooks: { event: string; tool: unknown }[] } {
  const hooks: { event: string; tool: unknown }[] = []
  const registration = { catch: () => registration }
  const on = ((event: string, a: unknown, b?: unknown) => {
    const matcher = b === undefined ? undefined : a as { tool?: unknown }
    hooks.push({ event, tool: matcher?.tool })
    return registration
  }) as unknown as On
  return { on, hooks }
}

describe('R4 the hooks', () => {
  for (const git of [false, true]) test(`role agent (git ${git}) hooks only the nine tools, check and call each`, () => {
    const { on, hooks } = recordingOn()
    register(on, { role: 'agent', task: '12', attempt: 3, git, socket: '', account: '', issue: '' })
    const events = new Set(hooks.map(h => h.event))
    for (const ev of events) expect(['session.start', 'tool.check', 'tool.call']).toContain(ev)
    const tooled = hooks.filter(h => h.event === 'tool.check' || h.event === 'tool.call')
    for (const h of tooled) {
      expect(typeof h.tool, `an unmatched ${h.event} hook (a guard)`).toBe('string')
      expect(ALL.map(full)).toContain(h.tool)
    }
    for (const name of ALL) {
      expect(tooled.some(h => h.event === 'tool.check' && h.tool === full(name)), `no tool.check for ${name}`).toBe(true)
      expect(tooled.some(h => h.event === 'tool.call' && h.tool === full(name)), `no tool.call for ${name}`).toBe(true)
    }
  })
  test('role client hooks no tool.check', () => {
    const { on, hooks } = recordingOn()
    register(on, { role: 'client', socket: '', account: '', issue: '', task: '', attempt: 0, git: false })
    expect(hooks.filter(h => h.event === 'tool.check')).toEqual([])
  })
  test('Bash and another server’s tool reach the engine untouched', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const bash = await $.tool.call({ tool: 'Bash', command: 'make test', tool_use_id: 'tu-b' } as never)
    const other = await $.tool.call({ tool: 'mcp__external-subagents__delegate', task: 'x', tool_use_id: 'tu-o' } as never)
    expect(bash).toMatchObject({ result: 'ran by the engine' })
    expect(other).toMatchObject({ result: 'ran by the engine' })
    expect(w.reachedEngine).toEqual(['Bash', 'mcp__external-subagents__delegate'])
    expect(w.ran).toEqual([])
  })
})

// ---- P: the verdict pattern, for every tool ----

describe('P1 allow: the stub answers its fixed text, after the verdict, and calls nothing', () => {
  for (const name of STUBS) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.order.length = 0
    const probes = w.probes.length
    const driverReads = w.driverReads.length
    const r = await w.call(name, ARGS[name])
    expect(resultOf(r)).toBe(STUB_ANSWERS[name])
    expect(w.order.slice(0, 2)).toEqual(['wire', 'check'])
    expect(w.ran).toEqual([])
    expect(w.probes.length).toBe(probes)
    expect(w.driverReads.length).toBe(driverReads)
    expect(w.forbidden).toEqual([])
  })
})

describe('P2 deny, engine route: fleetd’s reason, without the engine’s prefix', () => {
  for (const name of ALL) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'deny-engine'
    const text = denyOf(await w.call(name, ARGS[name as Stub | Git]))
    expect(text).toContain(FLEETD_REASON)
    expect(text).not.toContain('PreToolUse:')
    expect(text).not.toContain('hook error')
    expect(w.ran).toEqual([])
  })
})

describe('P3 deny, kit route (no record): fails closed', () => {
  for (const name of ALL) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'deny-kit'
    const text = denyOf(await w.call(name, ARGS[name as Stub | Git]))
    expect(text).toContain(FALLBACK)
    expect(w.order).not.toContain('check')   // the kit's route indeed left no check
    expect(w.ran).toEqual([])
  })
})

describe('P4 next(e) throwing after an allow: fails closed', () => {
  for (const name of ['fleet_handoff', 'fleet_verdict', 'fleet_git_status', 'fleet_git_log'] as const) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'throw-beneath'
    const text = denyOf(await w.call(name, ARGS[name]))
    expect(text).toContain(FALLBACK)
    expect(w.order).toContain('check')   // the allow was recorded, then next threw
    expect(w.ran).toEqual([])
  })
  for (const name of ['fleet_handoff', 'fleet_git_log'] as const) test(`${name}: keyed by tool_use_id, and a throw drops the record`, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'throw-beneath'
    denyOf(await w.call(name, ARGS[name], 'tu-1'))
    w.wire = 'deny-kit'
    expect(denyOf(await w.call(name, ARGS[name], 'tu-2')), 'a new id on the same tool').toContain(FALLBACK)
    expect(denyOf(await w.call(name, ARGS[name], 'tu-1')), 'a replay of the thrown id').toContain(FALLBACK)
    expect(w.ran).toEqual([])
  })
})

describe('P5 an ask is not an allow', () => {
  for (const name of ['fleet_ask', 'fleet_git_diff'] as const) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'ask'
    denyOf(await w.call(name, ARGS[name]))
    expect(w.ran).toEqual([])
  })
})

describe('P6 a recorded allow is consumed by its call', () => {
  for (const name of ['fleet_handoff', 'fleet_git_status'] as const) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    resultOf(await w.call(name, ARGS[name], 'tu-same'))
    const ranAfterFirst = w.ran.length
    w.wire = 'deny-kit'
    expect(denyOf(await w.call(name, ARGS[name], 'tu-same'))).toContain(FALLBACK)
    expect(w.ran.length).toBe(ranAfterFirst)
  })
})

describe('P7 a query records nothing and its verdict passes through', () => {
  test('a query’s allow does not authorize a later call', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const v = await $.tool.check({ tool: full('fleet_git_log'), input: ARGS.fleet_git_log })
    expect(v).toMatchObject({ decision: 'allow' })
    w.wire = 'deny-kit'
    expect(denyOf(await w.call('fleet_git_log', ARGS.fleet_git_log))).toContain(FALLBACK)
    expect(w.ran).toEqual([])
  })
  test('a record is honoured only by a call of the tool it was recorded for', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const v = await $.tool.check({ tool: full('fleet_git_status'), tool_use_id: 'tu-x', input: {} } as never)
    expect(v).toMatchObject({ decision: 'allow' })
    w.wire = 'deny-kit'
    expect(denyOf(await w.call('fleet_git_log', ARGS.fleet_git_log, 'tu-x'))).toContain(FALLBACK)
    expect(w.ran).toEqual([])
  })
  test('a deny keeps its reason through the plugin’s check', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'deny-engine'
    const v = await $.tool.check({ tool: full('fleet_handoff'), input: ARGS.fleet_handoff })
    expect(v).toMatchObject({ decision: 'deny', reason: `PreToolUse:${full('fleet_handoff')} hook error: ${FLEETD_REASON}` })
  })
})

// ---- G: the git tools ----

describe('G1 an allowed git call runs git once, as gitArgv builds it', () => {
  for (const name of GITS) test(name, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.order.length = 0
    w.git = { stdout: `output of ${name}\n` }
    // an envelope the engine may add (a subagent's agentId, consent) is not an argument; requestMeta is
    // not given: the kit refuses any shape but `anthropic/sources`, and the mod's own args drop it too
    const r = await w.call(name, ARGS[name], undefined, { agentId: 'a-1', consent: 'granted' })
    expect(resultOf(r)).toContain(`output of ${name}`)
    expect(w.ran).toHaveLength(1)
    expect(w.ran[0]!.argv).toEqual(expectedArgv(name, ARGS[name]))
    const env = w.ran[0]!.init?.env ?? {}
    for (const [k, v] of Object.entries(GIT_ENV)) expect(env[k], k).toBe(v)
    expect(env.GIT_DIR).toBeUndefined()
    expect(env.GIT_WORK_TREE).toBeUndefined()
    expect(w.order.indexOf('check')).toBeGreaterThanOrEqual(0)
    expect(w.order.indexOf('process.run')).toBeGreaterThan(w.order.indexOf('check'))
    expect(w.probes.length).toBeLessThanOrEqual(1)
    for (const p of w.probes) expect(p).toEqual(objectFormatArgv())
    expect(w.driverReads.length).toBeLessThanOrEqual(1)
    for (const p of w.driverReads) expect(p).toEqual(filterDriversArgv())
    expect(w.forbidden).toEqual([])
  })
  test('the format and the drivers are read once per session, before the first op; lazily only after its check', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    for (const name of GITS) resultOf(await w.call(name, ARGS[name]))
    expect(w.probes).toEqual([objectFormatArgv()])
    expect(w.driverReads).toEqual([filterDriversArgv()])
    const firstOp = w.order.indexOf('process.run')
    const started = w.order.indexOf('started')
    const firstCheck = w.order.indexOf('check')
    for (const read of ['probe', 'drivers']) {
      const at = w.order.indexOf(read)
      expect(at, `${read} after the first op`).toBeLessThan(firstOp)
      expect(at < started || at > firstCheck, `${read} lazily, but before the first call's check: ${JSON.stringify(w.order)}`).toBe(true)
    }
  })
  const BAD_READS: [string, Partial<Pick<World, 'format' | 'drivers'>>][] = [
    ['a driver read cut short', { drivers: { exitCode: 0, stdout: 'filter.lfs.clean\n', isStdoutTruncated: true } }],
    ['a driver read exiting 3', { drivers: { exitCode: 3, stdout: '' } }],
    ['a driver read exiting 6', { drivers: { exitCode: 6, stdout: '' } }],
    ['a format read cut short', { format: { exitCode: 0, stdout: 'sha1\n', isStdoutTruncated: true } }],
    ['a format of sha3', { format: { exitCode: 0, stdout: 'sha3\n' } }],
    ['an empty format', { format: { exitCode: 0, stdout: '' } }],
    ['a format read exiting 1', { format: { exitCode: 1, stdout: '' } }],
  ]
  for (const [label, bad] of BAD_READS) test(`${label} is a deny, and no op runs`, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    Object.assign(w, bad)
    await w.start()
    denyOf(await w.call('fleet_git_status', {}))
    expect(w.ran).toEqual([])
  })
  test('the drivers read reaches every op’s argv; none (exit 1) gives none', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    w.drivers = 'filter.evil.clean\nfilter.a.b.process\n'
    await w.start()
    resultOf(await w.call('fleet_git_diff', {}))
    expect(w.ran[0]!.argv).toEqual(expectedArgv('fleet_git_diff', {}, 'sha1', ['evil', 'a.b']))
    expect(w.ran[0]!.argv).toContain('filter.evil.clean=')
    expect(w.ran[0]!.argv).toContain('filter.a.b.process=')
  })
  test('no drivers: the driver read’s exit 1 is not a failure', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    w.drivers = 'none'
    await w.start()
    resultOf(await w.call('fleet_git_status', {}))
    expect(w.ran.map(r => r.argv)).toEqual([expectedArgv('fleet_git_status', {}, 'sha1', [])])
  })
  for (const [label, drivers] of [['a failed driver read', 'fail'], ['a driver name a -c cannot neutralize', 'filter.a=b.clean\n']] as const) {
    test(`${label} is a deny, and no op runs`, { options: LAUNCH_GIT }, async ($, on) => {
      const w = world($, on)
      w.drivers = drivers
      await w.start()
      denyOf(await w.call('fleet_git_status', {}))
      expect(w.ran).toEqual([])
    })
  }
  test('a sha256 repository gets the sha256 argv', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    w.format = 'sha256'
    await w.start()
    resultOf(await w.call('fleet_git_status', {}))
    expect(w.ran.map(r => r.argv)).toEqual([expectedArgv('fleet_git_status', {}, 'sha256')])
  })
  test('a failed format read is a deny, and no op runs', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    w.format = 'fail'
    await w.start()
    denyOf(await w.call('fleet_git_log', {}))
    expect(w.ran).toEqual([])
  })
})

describe('G2 arguments gitArgv refuses: a deny, and no process', () => {
  const BAD: [Git, Record<string, unknown>][] = [
    ['fleet_git_log', { rev: '--output=/tmp/pwn' }],
    ['fleet_git_log', { paths: ['../../etc/passwd'] }],
    ['fleet_git_log', { max_count: 201 }],
    ['fleet_git_diff', { from: 'a..b' }],
    ['fleet_git_diff', { paths: Array.from({ length: 65 }, (_, i) => `f${i}`) }],
    ['fleet_git_show', { rev: 'HEAD', path: '/etc/passwd' }],
    ['fleet_git_show', {}],
    ['fleet_git_status', { exec: 'sh' }],
  ]
  for (const [name, args] of BAD) test(`${name} ${JSON.stringify(args).slice(0, 50)}`, { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const r = gitArgv(name, args, { format: 'sha1', drivers: ['lfs'] })
    w.order.length = 0
    const text = denyOf(await w.call(name, args))
    if ('error' in r) expect(text).toContain(r.error)
    else throw new Error(`test: gitArgv took ${JSON.stringify(args)}`)
    expect(w.ran).toEqual([])
    // refused after next(e) (G463): fleetd's wire hook and the check saw the attempt
    expect(w.order.slice(0, 2)).toEqual(['wire', 'check'])
  })
  test('fleetd’s deny of bad arguments wins: its reason, not the mod’s', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.wire = 'deny-engine'
    expect(denyOf(await w.call('fleet_git_log', { rev: '--output=/tmp/pwn' }))).toContain(FLEETD_REASON)
    expect(w.ran).toEqual([])
  })
})

describe('G3 output is cut at 64 KiB with a note', () => {
  test('stdout over the cap', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.git = { stdout: 'a'.repeat(70 * 1024) }
    const text = resultOf(await w.call('fleet_git_log', {}))
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(GIT_OUTPUT_CAP + 400)
    expect(text).toContain('a'.repeat(1024))
    expect(text).toMatch(/cut|truncat/i)
  })
  test('stdout at the cap is whole, with no note', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.git = { stdout: 'b'.repeat(1000) }
    const text = resultOf(await w.call('fleet_git_diff', {}))
    expect(text).toContain('b'.repeat(1000))
    expect(text).not.toMatch(/cut|truncat/i)
  })
  test('the cut never splits a multi-byte character', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.git = { stdout: 'x' + 'é'.repeat(40_000) }   // 80,001 bytes; the 64 KiB boundary falls inside an é
    const text = resultOf(await w.call('fleet_git_log', {}))
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(GIT_OUTPUT_CAP + 400)
    expect(text).toContain('é'.repeat(1000))
    expect(text).not.toContain('\uFFFD')
    expect(text).toMatch(/cut|truncat/i)
  })
  test('the engine’s own truncation gets the note too', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.git = { stdout: 'c'.repeat(100), isStdoutTruncated: true }
    expect(resultOf(await w.call('fleet_git_show', { rev: 'HEAD' }))).toMatch(/cut|truncat/i)
  })
})

describe('G4 a failed git is an error with its stderr', () => {
  test('exit 128', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.git = { exitCode: 128, stdout: '', stderr: "fatal: bad revision 'nope'" }
    expect(denyOf(await w.call('fleet_git_show', { rev: 'nope' }))).toContain("fatal: bad revision 'nope'")
  })
  test('a long stderr is cut at the cap', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.git = { exitCode: 1, stdout: '', stderr: 'e'.repeat(200 * 1024) }
    const text = denyOf(await w.call('fleet_git_log', {}))
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(GIT_OUTPUT_CAP + 400)
    expect(text).toContain('e'.repeat(1000))
  })
})

describe('G5 no other process', () => {
  test('every run is git; nothing spawns', { options: LAUNCH_GIT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    for (const name of ALL) await w.call(name, ARGS[name])
    expect(w.ran.length).toBe(GITS.length)
    for (const r of [...w.ran.map(x => x.argv), ...w.probes, ...w.driverReads]) expect(r[0]).toBe('git')
    expect(w.forbidden).toEqual([])
  })
  test('git false: a fleet_git_* call runs no process and is denied', { options: LAUNCH }, async ($, on) => {
    const w = world($, on)
    await w.start()
    for (const name of GITS) denyOf(await w.call(name, ARGS[name]))
    expect(w.ran).toEqual([])
    expect(w.probes).toEqual([])
    expect(w.driverReads).toEqual([])
  })
})
