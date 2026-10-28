// G139 (4c impl review, fixed in 4h): pushBeforeAssign reads the attachment as call() does. A
// dispatch reads $.state at one moment, so a re-attach another dispatch made (the poll's retry
// after a failed start attach) is invisible to it; call() falls back to the attachment the module
// made for this session id, and the push must too, or create_task goes out unpushed.
// The hand-made `$` follows socket.test.ts's: each dispatch answers $.state from its first get.
//
// M1, M2 (added 2026-10-27 for the 4h review's [should] and the owner's G147 ruling, "The
// orchestrator's call", taken as BUILD-STATUS G147's proposal): the same seam end to end, through
// tools.ts's fleet_assign hook. registerTools is given a stand-in `on` that keeps each tool.call
// handler, and the fleet_assign handler is called with a hand-made dispatch, since the test kit's
// recordState lands every write in the moment at once and so cannot show a tool a moment older
// than the module (tools.test.ts A1–A3 pin G147 through the kit). One `events` list holds every
// fetch and every git push in order.
//  M1  the tool's moment shows no attachment, the module holds one (the retry, another dispatch,
//      attached after a refused start attach): fleet_assign pushes that attachment's target, then
//      sends create_task with its id, and sends no attach of its own. A guard restored in assign on
//      the moment's attachment, as before G139,
//          const { connection, attachment } = await readFleetState($)
//          if (attachment !== null) { const pushed = await pushBeforeAssign($, options); … }
//      reads null here and skips the push, so M1 fails on it; M1's last assertion shows that the
//      moment the guard would read is null (checked by mutation in a scratch copy, 2026-10-27).
//  M2  neither holds one (G147): attach, then push, then create_task; on today's tools.ts the push
//      runs nothing (liveAttachment is null) and create_task's call() attaches, so M2 fails there.
import { test, expect, describe } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { attachSession, call } from './socket.ts'
import { pushBeforeAssign } from './git.ts'
import { registerTools } from './tools.ts'

const SOCK = '/run/fleet-test/fleetd.sock'
const CWD = '/home/owner/src/proj'
const OPTS: FleetOptions = { role: 'client', socket: SOCK, account: '', issue: '', task: '', attempt: 0, git: false }

const envelope = (data: unknown) => ({ status: 200, ok: true, headers: {}, text: JSON.stringify({ ok: true, data }) })

let testNo = 0

function fakeHost(initial: Record<string, unknown>, sessionId: string) {
  const state = new Map<string, unknown>(Object.entries(initial))
  const runs: string[][] = []
  const fetched: string[] = []
  /** Every fetch (its path) and every git push ('push'), in order. */
  const events: string[] = []
  /** The bodies sent, by path. */
  const bodies: { path: string; body: Record<string, unknown> }[] = []
  const fetch = async (url: string, init?: { body?: string }) => {
    const name = new URL(url).pathname
    fetched.push(name)
    events.push(name)
    bodies.push({ path: name, body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> })
    if (name === '/v1/attach') return envelope({ attachment: `${sessionId}-att`, project: 'proj', project_target: 'main', protocol: 1, poll_interval_ms: 5000 })
    if (name === '/v1/create_task') return envelope({ root: 42 })
    return envelope({})
  }
  const run = async (argv: string[]) => {
    runs.push(argv)
    if (argv.includes('push')) events.push('push')
    if (argv.includes('push')) return { exitCode: 0, stdout: 'To fleet\n=\trefs/heads/main:refs/heads/main\t[up to date]\nDone\n', stderr: '' }
    if (argv.includes('--show-toplevel')) return { exitCode: 0, stdout: `${CWD}\n`, stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const dispatch = (): EngineInterface => {
    let moment: Map<string, unknown> | undefined
    const nouns: Record<string, Record<string, (...args: any[]) => unknown>> = {
      http: { fetch },
      process: { run },
      state: {
        get: async (ref: { plugin: string; key: string }) => {
          moment ??= new Map(state)
          return { value: ref.plugin === 'fleet' ? moment.get(ref.key) : undefined, version: 0 }
        },
        set: async (ref: { plugin: string; key: string }, value: unknown) => {
          if (ref.plugin === 'fleet') state.set(ref.key, value)
          return { isSet: true, version: 0 }
        },
      },
      session: { id: async () => sessionId, cwd: async () => CWD },
      clock: { now: async () => 1_000_000 },
    }
    return new Proxy({}, {
      get: (_t, noun: string) => new Proxy({}, {
        get: (_u, method: string) => (...args: unknown[]) => {
          const f = nouns[noun]?.[method]
          return f ? f(...args) : Promise.resolve(undefined)
        },
      }),
    }) as unknown as EngineInterface
  }
  return { dispatch, runs, fetched, events, bodies }
}

type ToolHandler = (dispatch: EngineInterface, e: Record<string, unknown>) => Promise<unknown>

/** tools.ts's fleet_assign hook, as registerTools adds it (a stand-in `on` keeps each handler). */
function assignHook(options: FleetOptions): ToolHandler {
  const handlers = new Map<string, ToolHandler>()
  const on = ((_event: string, filter: { tool: string }, handler: ToolHandler) => {
    handlers.set(filter.tool, handler)
    return { catch: () => undefined }
  }) as unknown as On
  registerTools(on, options)
  const h = handlers.get('mcp__fleet__fleet_assign')
  if (h === undefined) throw new Error('registerTools added no fleet_assign hook')
  return h
}

const ASSIGN = { tool: 'mcp__fleet__fleet_assign', tool_use_id: 'tu-e', template: 'spec', input: 'requirements: a CSV export' }

const pushes = (runs: string[][]) => runs.filter(a => a.includes('push'))

describe('the push reads the attachment as call() does (G139)', () => {
  test('a re-attach made by another dispatch is pushed to, though this dispatch\'s $.state shows none', async () => {
    const sess = `g139-${++testNo}`
    const h = fakeHost({ attachment: null, connection: { state: 'down', message: 'down' } }, sess)
    const tool = h.dispatch()
    await tool.state.get({ plugin: 'fleet', key: 'attachment' } as never)   // the tool's moment: no attachment
    const r = await call(h.dispatch(), OPTS, 'poll_wakes', {})               // the poll attaches (another dispatch)
    expect(r.ok).toBe(true)
    expect(h.fetched).toContain('/v1/attach')
    const pushed = await pushBeforeAssign(tool, OPTS)
    expect(pushed).toEqual({ ok: true })
    expect(pushes(h.runs)).toHaveLength(1)
    expect(pushes(h.runs)[0]).toContain('refs/heads/main:refs/heads/main')
  })

  test('an attachment in $.state made under another session id is not pushed for', async () => {
    const sess = `g139-${++testNo}`
    const stale = { id: 'old-att', sessionId: `${sess}-before-clear`, project: 'proj', target: 'main', pollIntervalMs: 5000 }
    const h = fakeHost({ attachment: stale, connection: { state: 'ok' } }, sess)
    const pushed = await pushBeforeAssign(h.dispatch(), OPTS)
    expect(pushed).toEqual({ ok: true })
    expect(pushes(h.runs)).toHaveLength(0)
  })

  test('this session\'s $.state attachment alone is still pushed for (the control)', async () => {
    const sess = `g139-${++testNo}`
    const mine = { id: 'mine-att', sessionId: sess, project: 'proj', target: 'main', pollIntervalMs: 5000 }
    const h = fakeHost({ attachment: mine, connection: { state: 'ok' } }, sess)
    expect(await pushBeforeAssign(h.dispatch(), OPTS)).toEqual({ ok: true })
    expect(pushes(h.runs)).toHaveLength(1)
  })
})

describe('fleet_assign end to end: the attachment it pushes for (M1, M2; 4h review, G139, G147)', () => {
  test('M1: the tool\'s moment shows none, the module holds one: push, then create_task with its id, no attach', async () => {
    const sess = `m1-${++testNo}`
    // The start attach was refused: fleetd answered (connection ok), nothing was attached.
    const h = fakeHost({ attachment: null, connection: { state: 'ok' } }, sess)
    const tool = h.dispatch()
    await tool.state.get({ plugin: 'fleet', key: 'attachment' } as never)   // the tool's moment: no attachment
    const retried = await attachSession(h.dispatch(), OPTS)                 // the retry lands (another dispatch)
    expect(retried.ok).toBe(true)
    const n = h.events.length
    const r = await assignHook(OPTS)(tool, ASSIGN) as { result?: unknown; deny?: unknown }
    expect(r.deny).toBeUndefined()
    expect(String(r.result)).toMatch(/\b42\b/)
    expect(h.events.slice(n)).toEqual(['push', '/v1/create_task'])
    expect(pushes(h.runs)[0]).toContain('refs/heads/main:refs/heads/main')
    expect(h.bodies.filter(b => b.path === '/v1/create_task').map(b => b.body.attachment)).toEqual([`${sess}-att`])
    // What a guard on the moment would read (the control): null, so it would skip the push above.
    expect((await tool.state.get({ plugin: 'fleet', key: 'attachment' } as never)).value ?? null).toBeNull()
  })

  test('M2: neither the moment nor the module holds one: attach, then push, then create_task (G147)', async () => {
    const sess = `m2-${++testNo}`
    const h = fakeHost({ attachment: null, connection: { state: 'ok' } }, sess)
    const r = await assignHook(OPTS)(h.dispatch(), ASSIGN) as { result?: unknown; deny?: unknown }
    expect(r.deny).toBeUndefined()
    expect(String(r.result)).toMatch(/\b42\b/)
    expect(h.events).toEqual(['/v1/attach', 'push', '/v1/create_task'])
    expect(h.bodies.filter(b => b.path === '/v1/create_task').map(b => b.body.attachment)).toEqual([`${sess}-att`])
  })
})
