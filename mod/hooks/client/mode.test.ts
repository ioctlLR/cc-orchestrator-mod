// 4d (STEP-4-PLAN §3): orchestrator mode. `/fleet on|off`, remembered per project root in $.store;
// while on, the allowlist guard on tool.call, the tool.describe rewrites of the denied tools and one
// prompt.compose section; off, nothing at all. Driven through the plugin (register.ts → client/
// index.ts → mode.ts) with the engine's own `$` from the kit, the test's hooks standing for the
// engine beneath: the store, the git root, the tool bottom, the description and prompt bottoms.
// fleetd is ./fixtures/fake-fleetd.ts; mode needs nothing from it.
//
// Sources: DESIGN §9 "Orchestrator mode" (opt-in; off until /fleet on so an ordinary session stays
// ordinary; stored per project root in $.store, on in later sessions until /fleet off; fleet_*
// tools work in either mode); §10 "Chat allowlist" (fleet_*, Read, Grep, Glob, WebSearch, WebFetch,
// SendMessage, ListAgents; everything else, esa-mcp's tools included, denied with a reason that
// says to assign it; tool.describe rewrites the denied tools; prompt.compose appends one section:
// what the fleet is, how to assign, not to do the work itself); §3 Accounts;
// STEP-4-PLAN §1 ("Mode is a pure function of $.store and the project root …, so /fleet on takes
// effect on the next call with no reload"), §2.1 ($.state fleet.mode: boolean, for step 6's band),
// §3 4d (the bullets pinned below), G61 (the fleet's tools are listed as mcp__fleet__<name>), G70
// (key `mode:<git root of the cwd, else the cwd>`, L1's modeKey).
// Engine facts (types/claude-code/index.d.ts): tool.describe is "cached for the session until
// $.ui.invalidate('tool.describe')"; a tool.call guard that fails is skipped (the tool runs) unless
// its registration's .catch refuses; tool.call's `agentId` is set in a subagent's loop.
//
// Seam (mod/hooks/client/mode.ts; the orchestrator wires it into client/index.ts):
//   export const FLEET_TOOL_PREFIX = 'mcp__fleet__'
//   export const CHAT_ALLOWLIST: readonly string[]   // exactly the seven built-in names below
//   export const DELEGATED = 'delegated: assign it with fleet_assign'
//   export const MODE_SECTION_ID: string             // the prompt section's id, `fleet:<name>`
//   export function registerMode(on: On, options: FleetOptions): void
//     // command.run {command:'fleet'}, the tool.call guard (with a .catch), tool.describe,
//     // prompt.compose. Registered whatever the socket (registerAttach returns early on '').
//   export async function startMode($: EngineInterface, options: FleetOptions): Promise<void>
//     // $.command.register({ name: 'fleet', … }); the mode key (git root via $.process.run of
//     // `git rev-parse --show-toplevel` in the session's cwd, `-C <cwd>` or init.cwd, a failure
//     // meaning no root, then L1's modeKey); $.state fleet.mode from $.store. Never throws, and
//     // never waits on fleetd: startClient calls it in a try of its own, whatever attach did.
//
// Pins:
//  C1  session.start registers `fleet` with $.command.register.
//  C2  `/fleet on` stores `true` under modeKey(root, cwd) and sets $.state fleet.mode true;
//      `/fleet off` leaves that key unset or false and sets fleet.mode false. Each toggle raises
//      $.ui.invalidate('tool.describe'). Both take effect on the next call, with no reload.
//  C3  a later session reads the store: a stored `true` under the key is on from session.start.
//      $.state is a mirror for the band, never the source: a stale fleet.mode true from before a
//      reload, with nothing stored, is off.
//  K1  the key is the git root of the cwd (a subdirectory shares its root's mode; another root
//      does not), else the cwd itself when the cwd is in no repository.
//  O1  off (the default): every tool call reaches the engine unchanged, no description is
//      rewritten, prompt.compose answers exactly what the engine composed.
//  G1  on: mcp__fleet__* and the seven names pass, exactly (a prefix or lookalike does not);
//      everything else is { deny } with DELEGATED in it and never reaches the engine.
//  G2  on: a subagent's call (agentId set) is not the chat's and passes, whatever the tool.
//  G3  the guard fails closed: with the mode on and every read it might make failing (the store,
//      $.state's fleet.mode, the git run), a tool outside the fleet's is still denied; the fleet's
//      own tools still pass.
//  D1  on: tool.describe rewrites each denied tool's description to say it is delegated and to
//      use fleet_assign; allowed and fleet tools keep the engine's text; the answer is stable.
//  P1  on: prompt.compose answers the engine's sections in order plus one more, last, scope
//      'session', id MODE_SECTION_ID, naming fleet_assign; stable across composes; never two.
//  N1  the mode needs no fleetd: an unconfigured socket or a fleetd that is down changes nothing.
//
// Not pinned: the wording of the command answers (beyond I1's "apply"), of the rewritten
// descriptions (beyond D1's words) and of the section (beyond fleet_assign); a denied tool's
// isDeferred; ToolSearch (proposed G112); a read failing while the mode is off (proposed G113); a
// subagent's call while reads fail; `/fleet` with arguments other than on and off, beyond changing
// nothing (step 6 adds the other subcommands, G111).
import { test, expect, describe, mock, type Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { err, fakeFleetd, ok, recordState, type FakeFleetd, type StateLog } from './fixtures/fake-fleetd.ts'
import { CHAT_ALLOWLIST, DELEGATED, FLEET_TOOL_PREFIX, MODE_SECTION_ID } from './mode.ts'

const SOCK = '/home/fleet/run/fleetd.sock'
const ROOT = '/home/owner/src/proj'
const SUB = `${ROOT}/pkg/sub`
const OTHER = '/home/owner/src/other'
const PLAIN = '/home/owner/notes'          // in no git repository
const KEY = `mode:${ROOT}`
const CHAT = { role: 'client', socket: SOCK } as const

/** What `git rev-parse --show-toplevel` answers, by the directory it runs in. */
const GIT_ROOTS: Readonly<Record<string, string>> = { [ROOT]: ROOT, [SUB]: ROOT, [OTHER]: OTHER }

const ALLOWED_BUILTINS = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'SendMessage', 'ListAgents'] as const

type Call = Record<string, unknown> & { tool: string }

const ALLOWED: readonly Call[] = [
  { tool: 'Read', file_path: `${ROOT}/README.md` },
  { tool: 'Grep', pattern: 'TODO' },
  { tool: 'Glob', pattern: '**/*.ts' },
  { tool: 'WebSearch', query: 'llama.cpp router' },
  { tool: 'WebFetch', url: 'https://example.com/', prompt: 'summarize' },
  { tool: 'SendMessage', to: 'notes-session', message: 'what did we settle on the schema?' },
  { tool: 'ListAgents' },
  { tool: 'mcp__fleet__fleet_status' },
  { tool: 'mcp__fleet__fleet_assign', template: 'spec', input: 'add a dark mode' },
  { tool: 'mcp__fleet__fleet_unseen' },
]

const DENIED: readonly Call[] = [
  { tool: 'Bash', command: 'npm test' },
  { tool: 'Edit', file_path: `${ROOT}/a.ts`, old_string: 'a', new_string: 'b' },
  { tool: 'Write', file_path: `${ROOT}/b.ts`, content: 'x' },
  { tool: 'NotebookEdit', notebook_path: `${ROOT}/n.ipynb`, new_source: 'x' },
  { tool: 'Agent', description: 'do it', prompt: 'implement the feature' },
  { tool: 'mcp__external-subagents__delegate', task: 'implement the feature' },   // esa-mcp, as installed here
  { tool: 'mcp__esa-mcp__delegate', task: 'implement the feature' },             // esa-mcp, as DESIGN names it
  { tool: 'mcp__github__create_pull_request', title: 'x' },
  // Lookalikes: the prefix is exactly mcp__fleet__, the names exact.
  { tool: 'mcp__fleetd__status' },
  { tool: 'mcp__fleet_x__fleet_status' },
  { tool: 'ReadMcpResourceTool', server: 'github', uri: 'x' },
]

const ENGINE_SECTIONS = [
  { id: 'intro', text: 'You are Claude Code.', scope: 'shared' },
  { id: 'env', text: `Working directory: ${ROOT}`, scope: 'session' },
] as const

const COMPOSE = { model: 'test-model', promptModel: 'test-model', surfaces: ['terminal'], tools: ['Bash', 'Read'], outputStyle: null, traits: [] } as const

const providerOf = (tool: string) =>
  tool.startsWith('mcp__fleet__') ? { plugin: 'fleet', tier: 'user' }
    : tool.startsWith('mcp__') ? { plugin: `mcp:${tool.split('__')[1]}`, tier: 'user' }
      : { plugin: 'engine', tier: 'core' }

const engineText = (tool: string) => `The engine's own description of ${tool}.`

type World = {
  fleetd: FakeFleetd
  state: StateLog
  /** Every $.store write the plugin made: a set or a delete (value undefined, deleted true). */
  writes: { key: string; value: unknown; deleted: boolean }[]
  /** What $.store holds now. */
  store: Map<string, unknown>
  /** Each event $.ui.invalidate was raised for. */
  invalidated: string[]
  /** Each $.command.register spec. */
  commands: { name: string; description: string }[]
  /** Every tool call that reached the engine (the test's bottom). */
  ran: Call[]
  /** Every $.process.run argv. */
  procs: { argv: readonly string[]; cwd: string | undefined }[]
  /** Makes every read the mode might be decided from fail: the store, fleet.mode, the git run. */
  fault: (on: boolean) => void
  start: () => Promise<unknown>
  fleet: (args: string) => Promise<{ text?: string }>
  call: (input: Call) => Promise<{ deny?: string; result?: unknown }>
  describe: (tool: string) => Promise<{ description: string }>
  compose: () => Promise<{ sections: readonly { id: string; text: string; scope: string }[] }>
}

type Setup = {
  /** The session's cwd (session.start's and $.session.cwd()'s). */
  cwd?: string
  /** What $.store holds at the start: an earlier session's choices. */
  store?: Record<string, unknown>
  /** fleet.<key> values $.state holds at the start (a hot reload's). */
  seed?: Record<string, unknown>
}

function world($: Engine, on: On, setup: Setup = {}): World {
  const cwd = setup.cwd ?? ROOT
  let faulty = false
  // Above recordState (registered first): fleet.mode's read fails while faulted.
  on('state.get', { key: 'mode' }, ($, e, next) => (faulty ? { deny: 'state unavailable' } as never : next(e)))
  const state = recordState(on, setup.seed)
  mock.clock(on, { now: 1_000_000 })
  mock.env(on, {})

  // $.store, in memory, every write recorded.
  const store = new Map<string, unknown>(Object.entries(setup.store ?? {}))
  const writes: World['writes'] = []
  on('store.get', ($, e) => (faulty ? { deny: 'store unavailable' } : { value: store.get(e.key) }) as never)
  on('store.set', ($, e) => {
    const value: unknown = JSON.parse(JSON.stringify(e.value) ?? 'null')
    writes.push({ key: e.key, value, deleted: false })
    store.set(e.key, value)
    return { value: undefined } as never
  })
  on('store.delete', ($, e) => {
    writes.push({ key: e.key, value: undefined, deleted: true })
    store.delete(e.key)
    return { value: undefined } as never
  })
  on('store.keys', () => (faulty ? { deny: 'store unavailable' } : { value: [...store.keys()] }) as never)

  // The git root of a directory.
  const procs: World['procs'] = []
  on('process.run', ($, e) => {
    const argv = e.argv
    const c = argv.indexOf('-C')
    const dir = c >= 0 ? argv[c + 1] : e.init?.cwd
    procs.push({ argv, cwd: dir })
    if (faulty) return { deny: 'spawn failed' } as never
    if (argv[0] === 'git' && argv.includes('rev-parse') && argv.includes('--show-toplevel')) {
      const root = dir === undefined ? undefined : GIT_ROOTS[dir]
      return { value: root === undefined
        ? { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', isStdoutTruncated: false }
        : { exitCode: 0, stdout: `${root}\n`, stderr: '', isStdoutTruncated: false } } as never
    }
    return { value: { exitCode: 1, stdout: '', stderr: 'not answered by this test\n', isStdoutTruncated: false } } as never
  })

  const invalidated: string[] = []
  const commands: World['commands'] = []
  const ran: Call[] = []
  on('session.id', () => ({ value: 'sess-1' }) as never)
  on('session.cwd', () => ({ value: cwd }) as never)
  on('session.model', () => ({ value: 'test-model' }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.invalidate', ($, e) => { invalidated.push(e.event); return { value: undefined } as never })
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', ($, e) => { commands.push({ name: e.name, description: e.description }); return { value: undefined } as never })
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }) as never)
  on('tool.call', ($, e) => {
    const { tool_use_id: _id, ...rest } = e as unknown as Call & { tool_use_id?: string }
    ran.push(rest as Call)
    return { result: 'ran', text: 'ran' } as never
  })
  on('tool.describe', ($, e) => ({ description: e.description }))
  on('prompt.compose', () => ({ sections: ENGINE_SECTIONS.map(s => ({ ...s })) }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  const fleetd = fakeFleetd(on, { poll_interval_ms: 5_000 })

  return {
    fleetd, state, writes, store, invalidated, commands, ran, procs,
    fault: v => { faulty = v },
    start: () => { state.commit(); return $.session.start({ cwd, surface: 'terminal', isInteractive: true }) },
    fleet: args => { state.commit(); return $.command.run({ command: 'fleet', args } as never) },
    call: input => { state.commit(); return $.tool.call(input as never) as Promise<{ deny?: string; result?: unknown }> },
    describe: tool => { state.commit(); return $.tool.describe({ tool, description: engineText(tool), provider: providerOf(tool) } as never) },
    compose: () => { state.commit(); return $.prompt.compose(COMPOSE as never) as Promise<{ sections: readonly { id: string; text: string; scope: string }[] }> },
  }
}

const modeWrites = (w: World) => w.writes.filter(x => x.key.startsWith('mode:'))
const isOn = (v: unknown) => v === true

describe('the seam', () => {
  test('the exports: the fleet prefix, the seven names, the reason, a fleet: section id', () => {
    expect(FLEET_TOOL_PREFIX).toBe('mcp__fleet__')
    expect([...CHAT_ALLOWLIST].sort()).toEqual([...ALLOWED_BUILTINS].sort())
    expect(DELEGATED).toBe('delegated: assign it with fleet_assign')
    expect(MODE_SECTION_ID).toMatch(/^fleet:[a-z0-9_-]+$/)
  })
})

describe('/fleet on|off (C1, C2)', () => {
  test('session.start registers the fleet command', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const fleet = w.commands.filter(c => c.name === 'fleet')
    expect(fleet).toHaveLength(1)
    expect(fleet[0]!.description.length).toBeGreaterThan(0)
  })

  test('/fleet on stores true under the project root’s key and mirrors it in $.state', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.state.last('mode')).toBe(false)
    const r = await w.fleet('on')
    expect(typeof r.text).toBe('string')
    expect(modeWrites(w)).toEqual([{ key: KEY, value: true, deleted: false }])
    expect(w.store.get(KEY)).toBe(true)
    expect(w.state.last('mode')).toBe(true)
  })

  test('/fleet off leaves the key unset or false and mirrors it in $.state', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    expect(w.state.last('mode')).toBe(true)
    await w.fleet('off')
    expect(isOn(w.store.get(KEY))).toBe(false)
    expect(modeWrites(w).every(x => x.key === KEY)).toBe(true)
    expect(w.state.last('mode')).toBe(false)
  })

  test('each toggle takes effect on the next call, with no reload', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    await w.fleet('on')
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toContain(DELEGATED)
    await w.fleet('off')
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    expect(w.ran.map(c => c.tool)).toEqual(['Bash', 'Bash'])
  })

  test('each toggle invalidates the cached tool descriptions', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    const before = w.invalidated.filter(x => x === 'tool.describe').length
    await w.fleet('on')
    const afterOn = w.invalidated.filter(x => x === 'tool.describe').length
    expect(afterOn).toBeGreaterThan(before)
    await w.fleet('off')
    expect(w.invalidated.filter(x => x === 'tool.describe').length).toBeGreaterThan(afterOn)
  })

  test('/fleet with another argument changes nothing', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    await w.fleet('bogus')
    await w.fleet('')
    expect(modeWrites(w)).toEqual([])
    expect(isOn(w.state.last('mode'))).toBe(false)
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  })
})

describe('a later session, a reload (C3)', () => {
  test('a stored true under the key is on from session.start, with nothing written', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    expect(w.state.last('mode')).toBe(true)
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toContain(DELEGATED)
    expect(modeWrites(w)).toEqual([])
  })

  test('a stored false is off', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: false } })
    await w.start()
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  })

  test('$.state is not the source: a stale fleet.mode true with nothing stored is off', { options: CHAT }, async ($, on) => {
    const w = world($, on, { seed: { mode: true } })
    await w.start()
    expect(w.state.last('mode')).toBe(false)
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  })
})

describe('the key is the project root (K1, G70)', () => {
  test('a subdirectory shares its git root’s mode', { options: CHAT }, async ($, on) => {
    const w = world($, on, { cwd: SUB, store: { [KEY]: true } })
    await w.start()
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toContain(DELEGATED)
  })

  test('/fleet on in a subdirectory stores the root’s key, not the subdirectory’s', { options: CHAT }, async ($, on) => {
    const w = world($, on, { cwd: SUB })
    await w.start()
    await w.fleet('on')
    expect(modeWrites(w)).toEqual([{ key: KEY, value: true, deleted: false }])
  })

  test('another project’s root is not on because this one is', { options: CHAT }, async ($, on) => {
    const w = world($, on, { cwd: OTHER, store: { [KEY]: true } })
    await w.start()
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    await w.fleet('on')
    expect(modeWrites(w)).toEqual([{ key: `mode:${OTHER}`, value: true, deleted: false }])
    expect(w.store.get(KEY)).toBe(true)
  })

  test('a cwd in no repository is its own key', { options: CHAT }, async ($, on) => {
    const w = world($, on, { cwd: PLAIN })
    await w.start()
    await w.fleet('on')
    expect(modeWrites(w)).toEqual([{ key: `mode:${PLAIN}`, value: true, deleted: false }])
  })

  test('… and read back as such in a later session', { options: CHAT }, async ($, on) => {
    const w = world($, on, { cwd: PLAIN, store: { [`mode:${PLAIN}`]: true } })
    await w.start()
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toContain(DELEGATED)
  })
})

describe('off changes nothing (O1)', () => {
  for (const input of [...DENIED, ...ALLOWED]) {
    test(`off: ${input.tool} reaches the engine as called`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      await w.start()
      const r = await w.call(input)
      expect(r.deny).toBeUndefined()
      if (!input.tool.startsWith('mcp__fleet__')) {   // 4c's tools answer the fleet's own
        expect(w.ran).toEqual([input])
        expect(r.result).toBe('ran')
      }
    })
  }

  test('off: no description is rewritten', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    for (const { tool } of [...DENIED, ...ALLOWED]) expect((await w.describe(tool)).description).toBe(engineText(tool))
  })

  test('off: prompt.compose answers exactly the engine’s sections', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect((await w.compose()).sections).toEqual(ENGINE_SECTIONS)
  })
})

describe("the connector's copies (owner, 2026-11-06)", () => {
  for (const mode of ['off', 'on'] as const) {
    test(`${mode}: mcp__claude_ai_fleet__fleet_status is denied, naming the mod's tool; fleet_issue is not`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      await w.start()
      if (mode === 'on') await w.fleet('on')
      const r = await w.call({ tool: 'mcp__claude_ai_fleet__fleet_status' })
      expect(r.deny).toContain('mcp__fleet__fleet_status')
      expect(w.ran).toEqual([])
      expect((await w.describe('mcp__claude_ai_fleet__fleet_mark_seen')).description).toContain('mcp__fleet__fleet_mark_seen')
      const issue = await w.call({ tool: 'mcp__claude_ai_fleet__fleet_issue', id: 1 })
      if (mode === 'off') expect(issue.deny).toBeUndefined()
      else expect(issue.deny).toContain(DELEGATED)
    })
  }
})

describe('on: the allowlist guard (G1, G2)', () => {
  for (const input of ALLOWED) {
    test(`on: ${input.tool} passes`, { options: CHAT }, async ($, on) => {
      const w = world($, on, { store: { [KEY]: true } })
      await w.start()
      const r = await w.call(input)
      expect(r.deny).toBeUndefined()
      if (!input.tool.startsWith('mcp__fleet__')) expect(w.ran).toEqual([input])
    })
  }

  for (const input of DENIED) {
    test(`on: ${input.tool} is denied as delegated and never runs`, { options: CHAT }, async ($, on) => {
      const w = world($, on, { store: { [KEY]: true } })
      await w.start()
      const r = await w.call(input)
      expect(r.deny).toContain(DELEGATED)
      expect(w.ran).toEqual([])
    })
  }

  for (const input of DENIED.slice(0, 6)) {
    test(`on: a subagent’s ${input.tool} passes; the chat’s own is denied`, { options: CHAT }, async ($, on) => {
      const w = world($, on, { store: { [KEY]: true } })
      await w.start()
      expect((await w.call(input)).deny).toContain(DELEGATED)
      expect(w.ran).toEqual([])
      const r = await w.call({ ...input, agentId: 'agent-1' })
      expect(r.deny).toBeUndefined()
      expect(w.ran).toHaveLength(1)
      expect(w.ran[0]).toMatchObject({ ...input, agentId: 'agent-1' })
    })
  }
})

describe('the guard fails closed (G3)', () => {
  test('every read failing: a tool outside the fleet’s is denied; the fleet’s own pass', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    w.fault(true)
    for (const input of [{ tool: 'Bash', command: 'npm test' }, { tool: 'Write', file_path: `${ROOT}/b.ts`, content: 'x' }, { tool: 'mcp__external-subagents__delegate', task: 'x' }]) {
      const r = await w.call(input)
      expect(r.deny).toContain(DELEGATED) // DESIGN §10: every denial says to assign it
    }
    expect(w.ran).toEqual([])
    for (const tool of ['mcp__fleet__fleet_status', 'mcp__fleet__fleet_unseen']) {
      expect((await w.call({ tool })).deny).toBeUndefined()
    }
  })

  test('control: the same reads answering, the fleet’s tools and the allowlist pass and Bash is denied', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    expect((await w.call({ tool: 'mcp__fleet__fleet_status' })).deny).toBeUndefined()
    expect((await w.call({ tool: 'Read', file_path: `${ROOT}/x` })).deny).toBeUndefined()
    expect((await w.call({ tool: 'Bash', command: 'npm test' })).deny).toContain(DELEGATED)
  })
})

describe('on: tool.describe (D1)', () => {
  test('each denied tool’s description says it is delegated and to use fleet_assign', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    for (const { tool } of DENIED) {
      const d = (await w.describe(tool)).description
      expect(d).not.toBe(engineText(tool))
      expect(d).toMatch(/delegated/i)
      expect(d).toContain('fleet_assign')
    }
  })

  test('allowed and fleet tools keep the engine’s text', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    for (const { tool } of ALLOWED) expect((await w.describe(tool)).description).toBe(engineText(tool))
  })

  test('the answer is stable (the engine caches it; an unstable one spends the prompt cache)', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    const a = await w.describe('Bash')
    const b = await w.describe('Bash')
    expect(b).toEqual(a)
  })

  test('/fleet on in the session rewrites, /fleet off restores', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect((await w.describe('Bash')).description).toBe(engineText('Bash'))
    await w.fleet('on')
    expect((await w.describe('Bash')).description).toContain('fleet_assign')
    await w.fleet('off')
    expect((await w.describe('Bash')).description).toBe(engineText('Bash'))
  })
})

describe('on: the prompt section (P1)', () => {
  test('one section appended last, scope session, naming fleet_assign; the engine’s kept in order', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    const { sections } = await w.compose()
    expect(sections).toHaveLength(ENGINE_SECTIONS.length + 1)
    expect(sections.slice(0, ENGINE_SECTIONS.length)).toEqual(ENGINE_SECTIONS)
    const s = sections[sections.length - 1]!
    expect(s.id).toBe(MODE_SECTION_ID)
    expect(s.scope).toBe('session')
    expect(s.text).toContain('fleet_assign')
  })

  test('stable across composes, and never two', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    const a = await w.compose()
    const b = await w.compose()
    expect(b).toEqual(a)
    expect(b.sections.filter(s => s.id === MODE_SECTION_ID)).toHaveLength(1)
  })

  test('/fleet on adds it in the session, /fleet off drops it', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect((await w.compose()).sections).toEqual(ENGINE_SECTIONS)
    await w.fleet('on')
    expect((await w.compose()).sections.map(s => s.id)).toEqual([...ENGINE_SECTIONS.map(s => s.id), MODE_SECTION_ID])
    await w.fleet('off')
    expect((await w.compose()).sections).toEqual(ENGINE_SECTIONS)
  })
})

describe('the mode needs no fleetd (N1)', () => {
  test('an unconfigured socket: a stored mode is on, and /fleet off and on still work', { options: { role: 'client', socket: '' } }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    expect(w.fleetd.requests).toEqual([])
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toContain(DELEGATED)
    await w.fleet('off')
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    await w.fleet('on')
    expect(w.store.get(KEY)).toBe(true)
  })

  test('fleetd down at start: a stored mode is on', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    w.fleetd.setDown(true)
    await w.start()
    expect(w.state.last('mode')).toBe(true)
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toContain(DELEGATED)
  })
})

// 4b (DESIGN §9 Fleet notices, Commands): `/fleet notify on|off` switches this chat's fleet notices whatever the mode;
// it is never written to $.store and changes neither the mode nor the guard. The attach says whether the chat
// receives notices: orchestrator mode on, or notify on.
describe('/fleet notify (4b)', () => {
  test('orchestrator mode on: the attach says notices; off: it does not', { options: CHAT }, async ($, on) => {
    const w = world($, on, { store: { [KEY]: true } })
    await w.start()
    expect(w.fleetd.of('attach')[0]!.body?.notices).toBe(true)
  })

  test('notify on and off: no store write, the guard and the mode untouched, the answer says what changed', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect(w.fleetd.of('attach')[0]!.body?.notices).toBe(false)
    expect((await w.fleet('notify on')).text).toMatch(/notices/)
    expect(w.state.last('notify')).toBe(true)
    expect(w.state.last('mode')).toBe(false)
    expect((await w.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
    expect((await w.fleet('notify off')).text).toMatch(/no longer/)
    expect(w.state.last('notify')).toBe(false)
    expect(w.writes).toEqual([])
  })

  test('/fleet with another argument names the notify subcommand in its usage and changes nothing', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect((await w.fleet('bogus')).text).toMatch(/notify on/)
    expect((await w.fleet('notify maybe')).text).toMatch(/notify on/)
    expect(w.writes).toEqual([])
    expect(w.state.last('notify')).toBeUndefined()
  })
})

// Step 6's subcommands (commands.ts, 2026-11-15). S1 each sends one call with the body shown (the envelope aside) and
// answers text from fleetd's reply; S2 malformed arguments are usage with no call; S3 a refusal is fleetd's message;
// S4 status, answer, cancel, retry and parcels run the chat's tools (the same calls and bodies those send).
describe('/fleet subcommands (S1–S4)', () => {
  const body = (w: World, call: string) => w.fleetd.of(call).map(r => { const { attachment: _a, ...b } = r.body ?? {}; return b })

  test('S1 approve, deny, grants, revoke: bodies and answers', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    expect((await w.fleet('approve 5 type')).text).toMatch(/Ask 5 approved \(for every task of its agent type, until \/fleet revoke\)/)
    expect((await w.fleet('approve 6')).text).toMatch(/Ask 6 approved \(this call only\)/)
    expect((await w.fleet('approve spec 7')).text).toBe('Spec 7 approved.')
    expect((await w.fleet('approve check 8')).text).toBe('Check 8 approved.')
    expect(body(w, 'approve')).toEqual([{ ask: 5, scope: 'type' }, { ask: 6, scope: 'once' }, { spec: 7 }, { check: 8 }])
    await w.fleet('deny 9')
    await w.fleet('deny check 10 the spec   misses the API')
    expect(body(w, 'deny')).toEqual([{ ask: 9 }, { check: 10, notes: 'the spec   misses the API' }])
    w.fleetd.answer('grants', ok({ grants: [{ id: 3, agent_type: 'implementer', tool: 'Bash', scope_key: 'npm test', created_by: 'owner', created_at: 0 }] }))
    expect((await w.fleet('grants')).text).toMatch(/- 3: implementer may Bash npm test \(by owner, 1970-01-01T00:00:00\.000Z\)/)
    w.fleetd.answer('grants', ok({ grants: [] }))
    expect((await w.fleet('grants judge')).text).toBe('No standing grants for judge.')
    expect(body(w, 'grants')).toEqual([{}, { type: 'judge' }])
    expect((await w.fleet('revoke 3')).text).toBe('Grant 3 revoked.')
    expect(body(w, 'revoke')).toEqual([{ grant: 3 }])
  })

  test('S1 pause, resume, stop, gc, endpoints, token: empty bodies, answers from the reply', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.fleetd.answer('pause', ok({ state: 'paused' }))
    expect((await w.fleet('pause')).text).toMatch(/paused: no new launches.*fleetd restart/)
    w.fleetd.answer('stop', ok({ state: 'stopped', stopping: 2 }))
    expect((await w.fleet('stop')).text).toMatch(/stopped: no new launches; 2 local job\(s\) stopping.*until \/fleet resume \(a fleetd restart keeps it\)/)
    w.fleetd.answer('resume', ok({ state: 'running' }))
    expect((await w.fleet('resume')).text).toBe('The fleet is running.')
    w.fleetd.answer('gc', ok({ retention: 1, stale: { marked: 2, cancelled: 0 }, incoming: 0 }))
    expect((await w.fleet('gc')).text).toBe('gc: 1 artifact dir(s) past retention removed; 2 pipeline(s) marked stale, 0 cancelled; 0 push quarantine dir(s) pruned.')
    w.fleetd.answer('endpoints', ok({ health: { state: 'up' }, since: 0, models: { 'flash-next': { state: 'ready' } }, key: { ok: true } }))
    expect((await w.fleet('endpoints')).text).toBe('llama-router: up since 1970-01-01T00:00:00.000Z; router key ok.\nModels: flash-next (ready).')
    w.fleetd.answer('endpoints', ok({ health: { state: 'down', reason: 'unreachable', message: 'connect ECONNREFUSED' }, since: 0, models: {} }))
    expect((await w.fleet('endpoints')).text).toBe('llama-router: down (connect ECONNREFUSED) since 1970-01-01T00:00:00.000Z.')
    w.fleetd.answer('token', ok({ accounts: [{ account: 'owner', present: true, expiresAt: 0, expiring: true }, { account: 'second', present: false, refused: 'mode', expiring: false }] }))
    expect((await w.fleet('token')).text).toBe('owner: token present, expires 1970-01-01T00:00:00.000Z (soon: fleet token set at the fleet host)\nsecond: no usable token (mode)')
    for (const c of ['pause', 'stop', 'resume', 'gc', 'token']) expect(body(w, c)).toEqual([{}])
    expect(body(w, 'endpoints')).toEqual([{}, {}])
  })

  test('S2 malformed arguments are usage, and nothing is sent', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    for (const a of ['approve', 'approve x', 'approve 5 forever', 'approve spec', 'deny', 'deny 1 2', 'revoke', 'revoke 0',
      'grants a b', 'pause now', 'cancel', 'cancel 1 2', 'retry -1', 'cancel 1234567890123456', 'answer 4', 'answer x hi', 'parcels sideways', 'status now']) {
      expect((await w.fleet(a)).text).toMatch(/^fleet: .*\nUsage:\n/)
    }
    for (const c of ['approve', 'deny', 'revoke', 'grants', 'pause', 'cancel', 'retry', 'answer', 'parcel_list', 'status']) expect(w.fleetd.of(c)).toEqual([])
  })

  test("S3 a refusal is fleetd's message", { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.fleetd.answer('pause', err('forbidden_peer', "pause is the engineer's"))
    expect((await w.fleet('pause')).text).toMatch(/pause is the engineer's/)
  })

  test('S4 status, answer, cancel, retry and parcels send what the tools send', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start()
    w.fleetd.answer('status', ok({ running: 1, queued: 0 }))
    expect((await w.fleet('status')).text).toMatch(/^Fleet status: 1 running, 0 queued\./)
    expect((await w.fleet('answer 4 use   the second one')).text).toMatch(/Question 4 is answered/)
    expect(body(w, 'answer')).toEqual([{ question: 4, text: 'use   the second one' }])
    await w.fleet('cancel 12')
    await w.fleet('retry 13')
    expect(body(w, 'cancel')).toEqual([{ task: 12 }])
    expect(body(w, 'retry')).toEqual([{ task: 13 }])
    w.fleetd.answer('parcel_list', ok({ parcels: [] }))
    await w.fleet('parcels')
    await w.fleet('parcels out')
    expect(body(w, 'parcel_list').map(b => b.box)).toEqual(['in', 'out'])
  })
})
