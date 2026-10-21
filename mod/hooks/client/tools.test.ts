// 4c (STEP-4-PLAN §3 4c, §2.3): the chat's fleet tools, driven through the plugin: session.start
// registers them, the model's call is a `tool.call` the plugin answers, and each answer comes from
// one fleetd call made with ./socket.ts's call(). fleetd is the fake in ./fixtures/fake-fleetd.ts;
// the answers it is given here match fleetd's handlers (fleetd/src/socket/handlers/{create-task,
// status,cancel,retry,answer}.ts; `result` is in LATER_CALLS, 501, until STEP-2-PLAN 8c).
//
// DESIGN §10 (the chat's tools; fleet_assign's fields, its project default and the root id it
// returns; "There is no approve, merge or token tool"); §11 channel 1 (the calls); STEP-4-PLAN §0
// (`$.tool.register` lists `mcp__fleet__<name>`, served by a `tool.call` hook on that name,
// registered in session.start), §3 4b (unreachable / unconfigured answers) and 4c; G61 (DESIGN's
// names registered as-is); G64/G71 (no socket: the tools say how to set it); L1's schemas
// (mod/hooks/lib/schemas.ts: TOOL_SCHEMAS, validateToolInput; fleet_status takes no `root`, so
// STEP-4-PLAN §2.3's is stale); BUILD-STATUS: "4c registers its tools before the attach" (4b
// review), "4c maps fleet_cancel/fleet_retry {id} onto fleetd's {task}"; the orchestrator's seam 2
// (mod-seams.md, as amended: fleet_assign first answers the unconfigured / unreachable messages as
// every tool does, with no push; only with a live attachment does it await 4f's pushBeforeAssign
// before create_task, and pushBeforeAssign with a null attachment or no project runs nothing and
// answers ok; these tests use an attachment with no project; 4f's tests pin the push).
//
// Seam (mod/hooks/client/tools.ts; the orchestrator wires it into client/index.ts):
//   export function registerTools(on: On, options: FleetOptions): void
//     called from registerClient: one `on('tool.call', { tool: 'mcp__fleet__fleet_<name> }, …)`
//     per tool below, whatever options.socket is (an unconfigured chat still has its tools).
//   export async function startTools($: EngineInterface, options: FleetOptions): Promise<void>
//     called from startClient BEFORE startAttachment: `$.tool.register({ name, description,
//     inputSchema: TOOL_SCHEMAS[name], isDeferred: false })` for each of the six; never throws.
//   Each hook takes the tool's arguments from `e` less the envelope (tool, tool_use_id, agentId,
//   requestMeta, consent), checks them with validateToolInput, then makes one call():
//     fleet_assign {…}           → unconfigured / unreachable answered first (no push); with a live
//                                  attachment, await pushBeforeAssign($, options) (ok: false → its
//                                  message, nothing sent), then create_task {…} verbatim
//     fleet_status {}            → status {}
//     fleet_result { task }      → result { task }
//     fleet_answer { question, text } → answer { question, text }
//     fleet_cancel { id }        → cancel { task: id }
//     fleet_retry  { id }        → retry  { task: id }
//   and answers `{ result: <one string> }`, never `{ deny }` (G106, flagged for the owner): a
//   the trade-off is that `{ deny }` reaches the model as an error result (claude-code index.d.ts,
//   tool.call) while `{ result }` is a normal result whose text says what failed; this file pins
//   `{ result }`. G106's clause for failures: no HTTP status and no number appear in a failure
//   answer except those in the message call() returns (fleetd's own, or call()'s own message).
//
// Pins:
//  T1  session.start registers fleet_assign, fleet_status, fleet_result, fleet_answer,
//      fleet_cancel and fleet_retry, each with isDeferred false, L1's inputSchema and a non-empty
//      description; every name this plugin registers is one of L1's TOOL_NAMES (4g adds the rest).
//  T2  they are registered before the first attach is sent, also when fleetd is down at start, in
//      an issue chat, and with no socket set; a second session.start (a reload) registers them again.
//  T3  the plugin answers its own tools (nothing reaches the engine beneath) and leaves every other
//      tool alone (a Bash call reaches the engine untouched).
//  T4  the body sent is the tool's arguments exactly, plus the attachment: no envelope key
//      (fleetd's schemas are strict: a stray key is a 400, and L1 refuses unknown keys) (G108): a
//      call carrying agentId (a subagent's), consent and requestMeta is answered, not refused, and
//      sends the same body as one without them; fleet_cancel / fleet_retry send
//      `task`, not `id`; fleet_status sends nothing but the attachment.
//  T5  fleet_assign → create_task, and the answer names the root id fleetd returned. With no
//      `project` in the input the mod adds none (fleetd's create_task defaults it from the
//      attachment; a null there would be a 400) (G109).
//  T6  fleet_result: fleetd's 501 reads "available once fleetd's step 2 lands"; an answered
//      result's content reaches the model.
//  T7  every refusal fleetd answers reaches the model verbatim, as the tool's result (G106).
//  T8  no task id is invented on failure (a clause of G106): a failed fleet_assign's answer carries
//      no HTTP status and no number but those in the message call() returns (the model would read any
//      number there as the root id). The
//      control: a success answered 42 just before, which a cached reply would repeat.
//  T9  fleetd unreachable: the answer says `fleetd is not reachable at <socket>`; no socket set:
//      the answer is call()'s message naming the `socket` setting, and nothing is fetched.
//  T10 invalid arguments: L1's message (naming the field) is the answer, and nothing is sent.
//  T11 no approve, merge or token tool: no registered name, and no call any tool makes, is one of
//      fleetd's acting calls (approve, deny, grants, revoke, token) or a merge.
//  T12 a 410 on a tool's call re-attaches once and the answer is the retry's (call()'s K6, seen
//      through a tool).
//  T13 with an attachment that has no project, fleet_assign runs no host command (seam 2).
//
// Not pinned: descriptions' wording (4d rewrites them in orchestrator mode); the success texts of
// fleet_answer / fleet_cancel / fleet_retry beyond being a string; how fleet_status lays out its
// counts (G107: only that running, queued and asks_pending appear); fleet_unseen and the parcel
// tools (4g); the push itself (4f).
import { test, expect, describe, mock, type Engine } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { TOOL_NAMES, TOOL_SCHEMAS } from '../lib/schemas.ts'
import { UNCONFIGURED_MESSAGE } from './socket.ts'
import { registerTools, startTools } from './tools.ts'
import { fakeFleetd, recordState, ok, err, reattach, type FakeFleetd, type StateLog, type ErrCode } from './fixtures/fake-fleetd.ts'

// The seam, checked by `tsc -p mod`.
export const seam: {
  registerTools: (on: On, options: FleetOptions) => void
  startTools: ($: EngineInterface, options: FleetOptions) => Promise<void>
} = { registerTools, startTools }

const SOCK = '/home/fleet/.cache/fleet/fleetd.sock'
const CWD = '/home/owner/src/proj'
const START = { cwd: CWD, surface: 'terminal', isInteractive: true } as const
const CHAT = { role: 'client', socket: SOCK } as const
const ISSUE_CHAT = { role: 'client', socket: SOCK, issue: '7' } as const
const UNCONFIGURED = { role: 'client', socket: '' } as const

const MINE = ['fleet_assign', 'fleet_status', 'fleet_result', 'fleet_answer', 'fleet_cancel', 'fleet_retry'] as const
type Mine = (typeof MINE)[number]
const full = (name: string) => `mcp__fleet__${name}`

/** fleetd's acting calls (protocol.ts ACTING_CALLS) and the merge: a person's, never a tool's (§10). */
const PERSONS_CALLS = ['approve', 'deny', 'grants', 'revoke', 'token', 'merge'] as const
const PERSONS_WORDS = /approve|merge|token|deny|grant|revoke/i

const STEP_2_501 = "available once fleetd's step 2 lands"

type Registered = { name: string; description: unknown; inputSchema: unknown; isDeferred: unknown; attachesBefore: number }

type World = {
  fleetd: FakeFleetd
  state: StateLog
  registered: Registered[]
  /** Tool calls that reached the engine beneath the plugin. */
  reachedEngine: string[]
  /** Host commands the plugin ran ($.process.run argv). */
  ran: unknown[]
  start: () => Promise<unknown>
  /** One model tool call: a dispatch of its own (the $.state moment committed first). */
  tool: (name: string, args?: Record<string, unknown>, envelope?: Record<string, unknown>) => Promise<unknown>
}

function world($: Engine, on: On): World {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, {})
  const state = recordState(on)
  const registered: Registered[] = []
  const reachedEngine: string[] = []
  const ran: unknown[] = []
  on('session.id', () => ({ value: 'sess-1' }) as never)
  on('session.cwd', () => ({ value: CWD }) as never)
  on('session.model', () => ({ value: 'test-model' }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('command.register', ($, e) => ({ value: { command: String((e as { name?: unknown }).name) } }) as never)
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }) as never)
  on('tool.register', ($, e) => {
    const t = e as unknown as { name: string; description: unknown; inputSchema: unknown; isDeferred: unknown }
    registered.push({ name: t.name, description: t.description, inputSchema: t.inputSchema, isDeferred: t.isDeferred, attachesBefore: fleetd.of('attach').length })
    return { value: { tool: full(t.name) } } as never
  })
  on('process.run', ($, e) => {
    // 4d's startMode probes the git root at every session start (mode.test.ts K1): answered "not a
    // repo" and recorded nowhere, so T13 counts only the tools' own commands.
    const argv = (e as { argv: string[] }).argv
    if (argv[0] === 'git' && argv.at(-2) === 'rev-parse' && argv.at(-1) === '--show-toplevel'
      && (argv.length === 3 || (argv.length === 5 && argv[1] === '-C')))
      return { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false } } as never
    ran.push(e)
    return { value: { exitCode: 1, stdout: '', stderr: 'test: no host command expected', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  // The engine beneath the plugin: any tool call that gets here was not answered by the plugin.
  on('tool.call', ($, e) => {
    reachedEngine.push(String(e.tool))
    return { result: 'ran by the engine' } as never
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  const fleetd: FakeFleetd = fakeFleetd(on)
  let n = 0
  return {
    fleetd, state, registered, reachedEngine, ran,
    start: () => { state.commit(); return $.session.start(START) },
    tool: (name, args = {}, envelope = {}) => {
      state.commit()
      return $.tool.call({ tool: full(name), tool_use_id: `tu-${++n}`, ...envelope, ...args } as never)
    },
  }
}

/** The plugin's answer as the model reads it: a `{ result }` holding one string (G106). */
function answerText(r: unknown): string {
  const a = r as { result?: unknown; deny?: unknown }
  expect(a.deny, `the tool answered { deny }: ${String(a.deny)}`).toBeUndefined()
  expect(typeof a.result, `the tool's result: ${JSON.stringify(a.result)}`).toBe('string')
  return a.result as string
}

const bodyOf = (w: World, call: string) => w.fleetd.of(call).map(r => r.body)

/** Valid arguments for each of 4c's tools. */
const VALID: Record<Mine, Record<string, unknown>> = {
  fleet_assign: { template: 'spec', input: 'requirements: a CSV export' },
  fleet_status: {},
  fleet_result: { task: 9 },
  fleet_answer: { question: 5, text: 'use the staging bucket' },
  fleet_cancel: { id: 12 },
  fleet_retry: { id: 13 },
}
/** The fleetd call each tool makes. */
const CALL: Record<Mine, string> = {
  fleet_assign: 'create_task', fleet_status: 'status', fleet_result: 'result',
  fleet_answer: 'answer', fleet_cancel: 'cancel', fleet_retry: 'retry',
}

describe('registration (T1, T2)', () => {
  test('session.start registers the six tools: isDeferred false, L1’s schema, a description', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    for (const name of MINE) {
      const regs = w.registered.filter(r => r.name === name)
      expect(regs, `${name} registered once`).toHaveLength(1)
      const r = regs[0]!
      expect(r.isDeferred).toBe(false)
      expect(r.inputSchema).toEqual(TOOL_SCHEMAS[name])
      expect(typeof r.description).toBe('string')
      expect((r.description as string).trim().length).toBeGreaterThan(0)
    }
    for (const r of w.registered) expect(TOOL_NAMES).toContain(r.name)
  })

  test('they are registered before the first attach is sent', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.fleetd.of('attach')).toHaveLength(1)      // the attach did go out, after them
    for (const name of MINE) expect(w.registered.find(r => r.name === name)?.attachesBefore).toBe(0)
  })

  test('fleetd down at start: session.start resolves and the tools are registered all the same', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.setDown(true)
    await expect(w.start()).resolves.toEqual({ cwd: CWD })
    for (const name of MINE) expect(w.registered.find(r => r.name === name)?.attachesBefore).toBe(0)
  })

  test('an issue chat registers them too (DESIGN §10: terminal and issue chats)', { options: ISSUE_CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.registered.map(r => r.name)).toEqual(expect.arrayContaining([...MINE]))
    expect(w.fleetd.of('attach')[0]?.body).toMatchObject({ kind: 'issue:7' })
  })

  test('no socket set: the tools are still registered', { options: UNCONFIGURED }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.registered.map(r => r.name)).toEqual(expect.arrayContaining([...MINE]))
  })

  test('a second session.start (a hot reload) registers them again', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    await w.start()
    for (const name of MINE) expect(w.registered.filter(r => r.name === name)).toHaveLength(2)
  })
})

describe('the plugin answers its own tools and no other (T3)', () => {
  test('each fleet tool is answered by the plugin; nothing reaches the engine beneath', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 42 }))
    w.fleetd.answer('result', ok({ task: 9, summary: 'done' }))
    await w.start()
    for (const name of MINE) answerText(await w.tool(name, VALID[name]))
    expect(w.reachedEngine).toEqual([])
  })

  test('a Bash call reaches the engine untouched, and sends nothing to fleetd', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const n = w.fleetd.requests.length
    const r = await $.tool.call({ tool: 'Bash', command: 'make test', tool_use_id: 'tu-bash' } as never)
    expect(r).toMatchObject({ result: 'ran by the engine' })
    expect(w.reachedEngine).toEqual(['Bash'])
    expect(w.fleetd.requests.slice(n).filter(q => q.call !== 'poll_wakes')).toEqual([])
  })
})

describe('what each tool sends (T4)', () => {
  test('fleet_status → status with nothing but the attachment', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    await w.tool('fleet_status')
    expect(bodyOf(w, 'status')).toEqual([{ attachment: 'att-1' }])
  })

  test('fleet_answer → answer { question, text }', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    answerText(await w.tool('fleet_answer', { question: 5, text: 'use the staging bucket' }))
    expect(bodyOf(w, 'answer')).toEqual([{ question: 5, text: 'use the staging bucket', attachment: 'att-1' }])
  })

  test('fleet_cancel { id } → cancel { task } (fleetd’s schema takes task; an `id` key is a 400)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    answerText(await w.tool('fleet_cancel', { id: 12 }))
    expect(bodyOf(w, 'cancel')).toEqual([{ task: 12, attachment: 'att-1' }])
  })

  test('fleet_retry { id } → retry { task }', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    answerText(await w.tool('fleet_retry', { id: 13 }))
    expect(bodyOf(w, 'retry')).toEqual([{ task: 13, attachment: 'att-1' }])
  })

  test('fleet_result { task } → result { task }', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    await w.tool('fleet_result', { task: 9 })
    expect(bodyOf(w, 'result')).toEqual([{ task: 9, attachment: 'att-1' }])
  })

  // The engine hands the hook these beside the arguments (types: AgentLoop, ToolCallReserved,
  // ToolRequestMeta); the test kit delivers each to the hook, checked 2026-10-20.
  const ENVELOPE = { agentId: 'sub-1', consent: 'The user pressed "1: Yes" on the plan', requestMeta: { 'anthropic/sources': '[]' } }
  const SENT: Record<Mine, Record<string, unknown>> = {
    fleet_assign: { template: 'spec', input: 'requirements: a CSV export' },
    fleet_status: {},
    fleet_result: { task: 9 },
    fleet_answer: { question: 5, text: 'use the staging bucket' },
    fleet_cancel: { task: 12 },
    fleet_retry: { task: 13 },
  }
  for (const name of MINE) {
    test(`${name} with agentId, consent and requestMeta on the call: answered, the same exact body (G108)`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      w.fleetd.answer('create_task', ok({ root: 42 }))
      w.fleetd.answer('result', ok({ task: 9, summary: 'MARKER-csv-export-merged' }))
      await w.start()
      const text = answerText(await w.tool(name, VALID[name], ENVELOPE))
      expect(bodyOf(w, CALL[name])).toEqual([{ ...SENT[name], attachment: 'att-1' }])
      expect(text).not.toMatch(/unknown key|agentId|consent|requestMeta/)
      if (name === 'fleet_assign') expect(text).toMatch(/\b42\b/)
      if (name === 'fleet_result') expect(text).toContain('MARKER-csv-export-merged')
      expect(w.reachedEngine).toEqual([])
    })
  }

  test('one call per tool call, to the fleetd call named in the seam', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start()
    for (const name of MINE) {
      const n = w.fleetd.requests.length
      await w.tool(name, VALID[name])
      expect(w.fleetd.requests.slice(n).map(q => q.call).filter(c => c !== 'poll_wakes'), name).toEqual([CALL[name]])
    }
  })
})

describe('fleet_assign → create_task (T5, T13)', () => {
  test('every field is sent verbatim, and the answer names the root id', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start()
    const args = {
      project: 'shop', template: 'software', input: { card: 'export CSV', files: ['src/export.ts'] }, deps: [3, 4],
      priority: -1, judge: 'general', max_attempts: 2, rounds: { test: 1, qa: 0 }, active_ms: 600_000,
    }
    const text = answerText(await w.tool('fleet_assign', args))
    expect(bodyOf(w, 'create_task')).toEqual([{ ...args, attachment: 'att-1' }])
    expect(text).toMatch(/\b42\b/)
  })

  test('a task (agent type) instead of a template; input may be a plain string', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 7 }))
    await w.start()
    const text = answerText(await w.tool('fleet_assign', { task: 'researcher', input: 'compare the two CSV libraries' }))
    expect(bodyOf(w, 'create_task')).toEqual([{ task: 'researcher', input: 'compare the two CSV libraries', attachment: 'att-1' }])
    expect(text).toMatch(/\b7\b/)
  })

  test('no project in the input: none is added (fleetd defaults it from the attachment; null would be a 400)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start()
    await w.tool('fleet_assign', { template: 'spec', input: 'requirements' })
    const body = bodyOf(w, 'create_task')[0]
    expect(body).toBeDefined()
    expect(Object.keys(body!)).not.toContain('project')
  })

  test('an attachment with no project: fleet_assign runs no host command, and sends create_task once', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start()
    expect(w.state.last('attachment')).toMatchObject({ project: null })
    answerText(await w.tool('fleet_assign', { template: 'spec', input: 'requirements', project: 'shop' }))
    expect(w.ran).toEqual([])
    expect(w.fleetd.of('create_task')).toHaveLength(1)
  })
})

describe('fleet_status (G107)', () => {
  test('the answer carries running, queued and asks pending from fleetd’s status', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('status', ok({
      account: 'owner', dev: false,
      counts: { queued: 7, ready: 0, assigned: 0, running: 13, done: 0, failed: 0, 'dep-failed': 0, 'needs-input': 0, 'needs-approval': 0, escalated: 0, cancelled: 0 },
      running: 13, queued: 7, asks_pending: 4, endpoint: { state: 'up' },
    }))
    await w.start()
    const text = answerText(await w.tool('fleet_status'))
    expect(text).toMatch(/\b13\b/)
    expect(text).toMatch(/\b7\b/)
    expect(text).toMatch(/\b4\b/)
  })
})

describe('fleet_result (T6)', () => {
  test('fleetd’s 501 (result is built in step 2) reads "available once fleetd’s step 2 lands"', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const text = answerText(await w.tool('fleet_result', { task: 9 }))
    expect(w.fleetd.of('result')).toHaveLength(1)        // the fake's LATER_CALLS answer: 501
    expect(text).toContain(STEP_2_501)
  })

  test('an answered result reaches the model', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('result', ok({ task: 9, summary: 'MARKER-csv-export-merged' }))
    await w.start()
    const text = answerText(await w.tool('fleet_result', { task: 9 }))
    expect(text).toContain('MARKER-csv-export-merged')
    expect(text).not.toContain(STEP_2_501)
  })
})

describe('fleetd’s refusals pass through (T7)', () => {
  // The messages fleetd's handlers throw (handlers/common.ts notFound/forbidden/conflict/badRequest).
  const cases: [Mine, Record<string, unknown>, ErrCode, string][] = [
    ['fleet_assign', { template: 'nope', input: 'x' }, 'not_found', 'template nope: not found'],
    ['fleet_assign', { project: 'hers', template: 'spec', input: 'x' }, 'forbidden_peer', 'project hers belongs to another account'],
    ['fleet_assign', { template: 'spec', input: 'x', deps: [99] }, 'not_found', 'dep 99: not found'],
    ['fleet_status', {}, 'internal', 'internal error: the store is closed'],
    ['fleet_result', { task: 9 }, 'not_found', 'task 9: not found'],
    ['fleet_answer', { question: 5, text: 'yes' }, 'conflict', 'question 5 is answered'],
    ['fleet_cancel', { id: 12 }, 'bad_request', 'cancel takes a pipeline root'],
    ['fleet_cancel', { id: 12 }, 'forbidden_peer', 'pipeline 12 belongs to another account'],
    ['fleet_retry', { id: 13 }, 'conflict', 'task 13 is running, not retryable'],
  ]
  for (const [name, args, code, message] of cases) {
    test(`${name}: ${code} "${message}" is the answer’s text`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      w.fleetd.answer(CALL[name], err(code, message))
      await w.start()
      const text = answerText(await w.tool(name, args))
      expect(text).toContain(message)
    })
  }

  test('a 501 from any call but result passes fleetd’s message through, not the step-2 line', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('status', err('not_implemented', 'status is not implemented yet (build step 9)'))
    await w.start()
    const text = answerText(await w.tool('fleet_status'))
    expect(text).toContain('status is not implemented yet (build step 9)')
    expect(text).not.toContain(STEP_2_501)
  })
})

describe('no task id is invented on failure (T8)', () => {
  const failures: [string, (w: World) => void, string][] = [
    ['a 404', w => w.fleetd.answer('create_task', err('not_found', 'template nope: not found')), 'template nope: not found'],
    ['a 403', w => w.fleetd.answer('create_task', err('forbidden_peer', 'project hers belongs to another account')), 'project hers belongs to another account'],
    ['a 500', w => w.fleetd.answer('create_task', err('internal', 'internal error')), 'internal error'],
    ['fleetd unreachable', w => w.fleetd.setDown(true), `fleetd is not reachable at ${SOCK}`],
    ['an answer with no root', w => w.fleetd.answer('create_task', ok({})), ''],
  ]
  for (const [what, fail, message] of failures) {
    test(`${what}: the answer holds no number but fleetd’s own, after a success answered 42`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      w.fleetd.answer('create_task', ok({ root: 42 }))
      await w.start()
      expect(answerText(await w.tool('fleet_assign', { template: 'spec', input: 'first' }))).toMatch(/\b42\b/)
      fail(w)
      const text = answerText(await w.tool('fleet_assign', { template: 'spec', input: 'second' }))
      expect(text).toContain(message)
      expect(message === '' ? text : text.split(message).join(' ')).not.toMatch(/\d/)
      expect(text).not.toMatch(/\bundefined\b|\bNaN\b|\bnull\b/)
    })
  }
})

describe('fleetd unreachable, no socket set (T9)', () => {
  for (const name of MINE) {
    test(`${name}: unreachable → "fleetd is not reachable at <socket>"`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      await w.start()
      w.fleetd.setDown(true)
      const text = answerText(await w.tool(name, VALID[name]))
      expect(text).toContain(`fleetd is not reachable at ${SOCK}`)
    })
  }

  for (const name of MINE) {
    test(`${name}: no socket set → how to set it, and nothing fetched`, { options: UNCONFIGURED }, async ($, on) => {
      const w = world($, on)
      await w.start()
      const text = answerText(await w.tool(name, VALID[name]))
      expect(text).toContain(UNCONFIGURED_MESSAGE)
      expect(w.fleetd.requests).toEqual([])
    })
  }
})

describe('invalid arguments are refused in the mod (T10)', () => {
  const cases: [Mine, Record<string, unknown>, RegExp][] = [
    ['fleet_cancel', { id: 0 }, /\bid\b/],
    ['fleet_retry', { id: '13' }, /\bid\b/],
    ['fleet_result', { task: 1.5 }, /\btask\b/],
    ['fleet_answer', { question: 5 }, /\btext\b/],
    ['fleet_answer', { question: 5, text: '' }, /\btext\b/],
    ['fleet_status', { root: 1 }, /\broot\b/],
    ['fleet_assign', { input: 'x' }, /template.*task|task.*template/],
    ['fleet_assign', { template: 'spec', task: 'researcher', input: 'x' }, /template.*task|task.*template/],
    ['fleet_assign', { template: 'spec' }, /\binput\b/],
    ['fleet_assign', { template: 'spec', input: 'x', rounds: { qa: -1 } }, /\brounds\b/],
    ['fleet_assign', { template: 'spec', input: 'x', root: 3 }, /\broot\b/],
  ]
  for (const [name, args, field] of cases) {
    test(`${name} ${JSON.stringify(args)}: L1’s message, nothing sent`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      await w.start()
      const n = w.fleetd.requests.length
      const r = await w.tool(name, args)
      expect(w.fleetd.requests.slice(n).filter(q => q.call !== 'poll_wakes')).toEqual([])
      expect(w.ran).toEqual([])
      expect(answerText(r)).toMatch(field)
      expect(w.reachedEngine).toEqual([])
    })
  }
})

describe('no approve, merge or token tool (T11)', () => {
  test('no registered name is a person’s act, and no tool call reaches one of fleetd’s acting calls', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start()
    for (const r of w.registered) expect(r.name).not.toMatch(PERSONS_WORDS)
    for (const name of MINE) await w.tool(name, VALID[name])
    for (const c of PERSONS_CALLS) expect(w.fleetd.of(c)).toEqual([])
  })
})

describe('a 410 on a tool’s call (T12)', () => {
  test('fleet_assign answered 410: one re-attach, create_task retried once with the new id, the retry’s root answered', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.queue('create_task', reattach())
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start()
    const text = answerText(await w.tool('fleet_assign', { template: 'spec', input: 'requirements' }))
    expect(w.fleetd.of('create_task').map(r => r.body?.attachment)).toEqual(['att-1', 'att-2'])
    expect(w.fleetd.of('attach')).toHaveLength(2)
    expect(text).toMatch(/\b42\b/)
  })
})
