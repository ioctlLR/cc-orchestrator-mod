// 4a (STEP-4-PLAN §3): the mod scaffold. The manifest's userConfig, the role
// switch in register.ts, the $.state contract, and the spike gone.
//
// DESIGN §2 "One mod codebase, role from userConfig: client or agent";
// DESIGN §11a launch lines (agent: role, task, attempt <n>, git <bool>;
// issue chat: role client, socket, issue); STEP-4-PLAN §1, §2.1.
//
// The client parts (attach, tools, mode, wakes, git, parcels) land in 4b–4g
// with their own tests; these tests pin only what 4a owns, and answer the
// nouns a later client part may call so they keep passing as those land.
import { test, expect, describe, mock } from 'claude-code/testing'
import type { On, PluginOptions, PluginState } from 'claude-code'
import { register } from './register.ts'

const CHAT_START = { cwd: '/home/owner/src/proj', surface: 'terminal', isInteractive: true } as const
const AGENT_START = { cwd: '/work/checkout', surface: null, isInteractive: false } as const

// The options as DESIGN §11a's launch lines pass them.
const AGENT_LAUNCH = { role: 'agent', task: '12', attempt: 3, git: true }
const ISSUE_CHAT_LAUNCH = { role: 'client', socket: '/home/fleet/.cache/fleet/fleetd.sock', issue: '7' }

// What the spike did and the design dropped: hub nudges over session.send,
// the fleet:probe agent types, the fleet-tail child (DESIGN §10: "no fleet
// agent type is offered to the Agent tool"; §2: no hub session).
const SPIKE_CALLS = ['session.send', 'agent.register', 'agent.spawn', 'process.spawn'] as const

// The agent role's nine tools (4j; mod/hooks/agent/agent.test.ts pins them): its only hooks
// besides session.start are a tool.check and a tool.call on each.
const AGENT_TOOLS = [
  'fleet_handoff', 'fleet_ask', 'fleet_escalate', 'fleet_verdict', 'fleet_answer',
  'fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status',
].map(n => `mcp__fleet__${n}`)

type World = { logs: string[]; forbidden: string[] }

// The test's hooks beneath the plugin: answers for the session's reads and
// the display calls (so a hook is not cut short before what it would do),
// a recorder for each forbidden call, and the session.start bottom.
function world(on: On, forbidden: readonly string[]): World {
  const w: World = { logs: [], forbidden: [] }
  on('session.id', () => ({ value: 'sess-test-1' }) as never)
  on('session.cwd', () => ({ value: CHAT_START.cwd }) as never)
  on('session.model', () => ({ value: 'test-model' }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('fs.write', () => ({ value: undefined }) as never)
  on('ui.log', ($, e) => { w.logs.push(e.text); return { value: undefined } as never })
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  // A minimal fleetd for a client that attaches (4b): attach, poll_wakes and detach answered on
  // fleetd's wire (fleetd/src/socket/protocol.ts); left out where http.fetch is forbidden.
  if (!forbidden.includes('http.fetch')) {
    on('http.fetch', ($, e) => {
      const call = /\/v1\/([^/?#]+)$/.exec(e.url)?.[1]
      const data = call === 'attach'
        ? { attachment: 'att-test-1', project: null, project_target: null, protocol: 1, poll_interval_ms: 5000 }
        : call === 'poll_wakes' ? { wakes: [] } : {}
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ ok: true, data }) } } as never
    })
  }
  for (const ev of forbidden) {
    if (ev === 'process.spawn') {
      // a streaming event: its hook is an async generator
      on('process.spawn', async function* ($: unknown, e: unknown) {
        w.forbidden.push(`process.spawn ${JSON.stringify(e).slice(0, 120)}`)
        throw new Error('test: process.spawn is not expected here')
      } as never)
      continue
    }
    on(ev as 'session.send', ($, e) => {
      w.forbidden.push(`${ev} ${JSON.stringify(e).slice(0, 120)}`)
      throw new Error(`test: ${ev} is not expected here`)
    })
  }
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  return w
}

// A recording `on` for calling register() directly: which events it hooks, with each matcher's tool.
function recordingOn(): { on: On; events: string[]; matched: { event: string; tool: unknown }[] } {
  const events: string[] = []
  const matched: { event: string; tool: unknown }[] = []
  const registration = { catch: () => registration }
  const on = ((event: string, a: unknown, b?: unknown) => {
    events.push(event)
    matched.push({ event, tool: b === undefined ? undefined : (a as { tool?: unknown } | undefined)?.tool })
    return registration
  }) as unknown as On
  return { on, events, matched }
}

const AGENT_ROLE_LOG = /agent role/i

describe('userConfig (plugin.json)', () => {
  // A value of the wrong type fails the load (the engine validates options
  // against the declared type); an undeclared field would be ignored and load.
  // So each refusal below shows the field is declared, with that type.
  const cases: [string, PluginOptions, RegExp][] = [
    ['socket is a string', { role: 'client', socket: 1 }, /must be a string/],
    ['account is a string', { role: 'client', account: 1 }, /must be a string/],
    ['issue is a string', { role: 'client', issue: 7 }, /must be a string/],
    ['task is a string', { role: 'agent', task: 12 }, /must be a string/],
    ['attempt is a number (DESIGN §11a passes "attempt": <n>)', { role: 'agent', attempt: '3' }, /must be a number/],
    ['git is a boolean', { role: 'agent', git: 'yes' }, /must be a boolean/],
  ]
  for (const [name, options, refusal] of cases) {
    test(name, { options }, async ($, on) => {
      world(on, [])
      await expect($.session.start(CHAT_START)).rejects.toThrow(refusal)
    })
  }

  test('the agent launch line of DESIGN §11a loads', { options: AGENT_LAUNCH }, async ($, on) => {
    world(on, [])
    await expect($.session.start(AGENT_START)).resolves.toEqual({ cwd: AGENT_START.cwd })
  })

  test('the issue-chat launch line of DESIGN §11a loads', { options: ISSUE_CHAT_LAUNCH }, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    world(on, [])
    await expect($.session.start(CHAT_START)).resolves.toEqual({ cwd: CHAT_START.cwd })
  })
})

describe('role switch (register.ts)', () => {
  test('readOptions refuses an unknown role (direct call; the engine coerces one to the default)', () => {
    const { on } = recordingOn()
    expect(() => register(on, { role: 'hub' })).toThrow(/role/)
    expect(() => register(on, { role: 'worker' })).toThrow(/role/)
  })

  test('role agent registers none of the client parts and no guard', () => {
    const { on, matched } = recordingOn()
    register(on, { ...AGENT_LAUNCH, socket: '', account: '', issue: '' })
    // session.start, and tool.check / tool.call hooks matched to the agent's nine tools only (4j)
    for (const h of matched.filter(m => m.event !== 'session.start')) {
      expect(['tool.check', 'tool.call']).toContain(h.event)
      expect(AGENT_TOOLS, `an agent-role ${h.event} hook on ${String(h.tool)} (a guard, or a client tool)`).toContain(h.tool)
    }
  })

  test('role client hooks nothing of the spike (no agent offer)', () => {
    const { on, events } = recordingOn()
    register(on, { role: 'client', socket: '', account: '', issue: '', task: '', attempt: 0, git: false })
    // session.receive is not banned: DESIGN §9 may deliver issue-chat news over the session socket (4b/4e)
    expect(events).not.toContain('agent.offer')
  })
})

describe('role agent (4j: its tools are pinned in agent/agent.test.ts)', () => {
  test('starts with none of the spike’s calls', { options: AGENT_LAUNCH }, async ($, on) => {
    on('tool.register', ($, e) => ({ value: { tool: `mcp__fleet__${(e as { name: string }).name}` } }) as never)
    // the agent role's two once-per-session git reads (4j): the object format, then the filter drivers
    on('process.run', ($, e) => {
      const argv = (e as { argv: readonly string[] }).argv
      const r = (exitCode: number, stdout: string) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never
      if (argv.includes('--show-object-format')) return r(0, 'sha1\n')
      if (argv.includes('config') && argv.includes('--get-regexp')) return r(1, '')
      return r(1, '')
    })
    const w = world(on, SPIKE_CALLS)
    await $.session.start(AGENT_START)
    expect(w.forbidden).toEqual([])
  })

  test('no guard: the model’s tool calls reach the engine untouched (fleetd’s wire hook decides)', { options: AGENT_LAUNCH }, async ($, on) => {
    world(on, [])
    const reached: string[] = []
    on('tool.call', ($, e) => { reached.push(String(e.tool)); return { result: 'ran' } as never })
    await $.session.start(AGENT_START)
    const bash = await $.tool.call({ tool: 'Bash', command: 'make test', tool_use_id: 'tu-1' } as never)
    const esa = await $.tool.call({ tool: 'mcp__external-subagents__delegate', task: 'x', tool_use_id: 'tu-2' } as never)
    expect(bash).toMatchObject({ result: 'ran' })
    expect(esa).toMatchObject({ result: 'ran' })
    expect(reached).toEqual(['Bash', 'mcp__external-subagents__delegate'])
  })
})

describe('role client: the spike is gone', () => {
  // Spike timers fired at 5 s to 20 s after start; run the clock well past them.
  const SPIKE_HORIZON_MS = 60_000

  test('the default role is client, and starting it sends no nudge, offers no probe, spawns no tail', async ($, on) => {
    const clock = mock.clock(on)
    mock.store(on)
    mock.env(on, {})
    const w = world(on, SPIKE_CALLS)
    await $.session.start(CHAT_START)
    await clock.advance(SPIKE_HORIZON_MS)
    expect(w.forbidden).toEqual([])
    expect(w.logs.some(t => AGENT_ROLE_LOG.test(t))).toBe(false)
  })

  for (const old of ['hub', 'worker']) test(`an old "${old}" setting is not a role: it reads as the default, client`, { options: { role: old } }, async ($, on) => {
    const clock = mock.clock(on)
    mock.store(on)
    mock.env(on, {})
    const w = world(on, SPIKE_CALLS)
    await $.session.start(CHAT_START)
    await clock.advance(SPIKE_HORIZON_MS)
    expect(w.forbidden).toEqual([])
    expect(w.logs.some(t => AGENT_ROLE_LOG.test(t))).toBe(false)
  })
})

// ---- the $.state contract (mod/types/index.d.ts), STEP-4-PLAN §2.1 ----
// Type-level: `tsc -p mod` fails here until the contract declares these
// values; the step 6 band and pane read them, 4b and 4e write them.
type Fleet = PluginState['fleet']
type FleetConnection = Fleet['connection']
type FleetAttachment = Fleet['attachment']
type FleetMode = Fleet['mode']
type FleetWakes = Fleet['wakes']
type FleetStatus = Fleet['status']

export const stateContract: {
  connection: FleetConnection[]
  attachment: FleetAttachment[]
  mode: FleetMode[]
  wakes: FleetWakes
  status: FleetStatus[]
} = {
  connection: [
    { state: 'ok' },
    { state: 'down', message: 'fleetd is not reachable at /run/fleet.sock' },
    { state: 'protocol', message: 'fleetd speaks protocol 2; update the mod' },
    { state: 'unconfigured' },
  ],
  attachment: [null, { id: 'att-1', sessionId: 'sess-1', project: null, target: null, pollIntervalMs: 5000 }, { id: 'att-2', sessionId: 'sess-2', project: 'proj', target: 'main', pollIntervalMs: 5000 }],
  mode: [true, false],
  wakes: { submitted: [], deferred: 0 },
  status: [null, { running: 1, queued: 2, asks: 0, unseen: 3 }],
}

test('the $.state contract is declared (checked by tsc -p mod)', () => {
  expect(stateContract.connection).toHaveLength(4)
})
