// 4b (STEP-4-PLAN §1 "One socket client", §2.2): `call()` in ./socket.ts, the one way every client
// part (4b–4g) reaches fleetd. Unit tests with a hand-made `$` holding only what call() may use
// ($.http.fetch, $.state, $.session.id/cwd, $.ui.*, $.clock.now); the lifecycle around it is in
// attach.test.ts. The wire is fleetd's (fleetd/src/socket/{server,protocol}.ts).
//
// Seam (amends §2.2's sketch, which had no way to name the socket):
//   call<T>($: EngineInterface, options: FleetOptions, name: string, body?: Record<string, unknown>)
//     : Promise<{ ok: true; data: T } | { ok: false; code: string; message: string }>
// It never rejects. The attachment comes from $.state fleet.attachment (it survives a reload).
//
// The engine's rule for $.state (types/claude-code/index.d.ts, `state.get`): every get of one
// dispatch reads one moment. A dispatch sees its own writes; another dispatch's writes stay hidden
// within that moment; a `$` captured across a clock tick (a timer's callback) sees fresh values,
// each tick being a dispatch of its own. Each `$` here is one dispatch (a tool call, a poll tick),
// and its gets answer what $.state held at its first get. That is stricter than the engine on one
// point, kept on purpose: the fake hides a dispatch's own writes too, so call() must carry a new
// attachment from attach's answer rather than read it back from $.state, and must not rely on
// $.state to learn what a dispatch running alongside wrote (a late 410, K10). Two calls running
// at once are two dispatches (`f.dispatch()`).
//
// socket.ts is one module instance for this whole file, so a module-scope cache would outlive a
// test: every test runs under its own session id and attachment ids (`fresh()`), and a cache made
// under another session id must never answer (K11).
//
// Pins:
//  K1  `POST http(s)://…/v1/<name>` with socketPath = options.socket; the body is the caller's body
//      plus `attachment` (the $.state attachment's id), except for attach, which has none.
//  K2  `{ ok: true, data }` → `{ ok: true, data }`.
//  K3  fleetd's `{ ok: false, error: { code, message } }` → `{ ok: false, code, message }`, both
//      verbatim, for every code (4c words a 501 itself; fleetd's messages are already one line).
//  K4  a rejected fetch → code `unreachable`, message `fleetd is not reachable at <socket>`; the
//      connection becomes `down`. A later answered call makes it `ok` again.
//  K5  a body that is not fleetd's envelope (not JSON, not an object, no `ok`) → code
//      `bad_response`, a one-line message; never a thrown SyntaxError.
//  K6  410: one attach (session_id = $.session.id(), cwd = $.session.cwd(), kind, protocol 1,
//      account only when set), the new attachment written to $.state as { id, sessionId, project,
//      target, pollIntervalMs }, one retry with its id. A second 410 is returned as `reattach`; a
//      426 on the re-attach as `protocol` (connection `protocol`); an unreachable re-attach as
//      `unreachable`. A 410 on attach itself is not re-attached.
//  K7  options.socket '' → code `unconfigured`, a message naming the `socket` setting, no fetch.
//  K8  connection `protocol` (a 426 stopped this mod until a reload) → every call but attach
//      answers `protocol` with that message and no fetch; attach always reaches fleetd (so a
//      reload can recover).
//  K9  every error message is plain text: one line, no stack frame, no `Error:`/`SyntaxError`,
//      no `$.http.fetch` (the engine's own wording of a rejection).
//  K10 one re-attach in flight: calls that get 410 while a re-attach is under way (a poll tick and
//      a tool call) share it: one attach, each retried once with its id. A late 410 (a call that
//      sent the old id, answered after the new attachment was made) retries with the new id and
//      attaches nothing.
//  K11 an attachment made under another session id is never sent, nor retried with.
//
// Not pinned: headers; the Host in the URL; whether `ok` is re-written on every answered call.
import { test, expect, describe } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { call } from './socket.ts'

const SOCK = '/run/fleet-test/fleetd.sock'
const CWD = '/home/owner/src/proj'
const REATTACH = 'no live attachment: attach again'
const PROTOCOL_MSG = 'fleetd speaks protocol 2, this client 1: update the fleet mod or fleetd'

const OPTS: FleetOptions = { role: 'client', socket: SOCK, account: '', issue: '', task: '', attempt: 0, git: false }

type Http = { status: number; ok: boolean; headers: Record<string, string>; text: string }
type Reply = Http | { reject: string }
type Body = Record<string, unknown> | undefined
type Router = (path: string, body: Body) => Reply | Promise<Reply>

const envelope = (data: unknown): Http => ({ status: 200, ok: true, headers: {}, text: JSON.stringify({ ok: true, data }) })
const STATUS: Record<string, number> = {
  protocol: 426, reattach: 410, forbidden_peer: 403, bad_request: 400, not_found: 404, conflict: 409,
  not_implemented: 501, internal: 500, too_large: 413,
}
const failure = (code: string, message: string, extra: Record<string, unknown> = {}): Http =>
  ({ status: STATUS[code]!, ok: false, headers: {}, text: JSON.stringify({ ok: false, error: { code, message, ...extra } }) })
const gone = () => failure('reattach', REATTACH)
const attachReply = (id: string) => envelope({ attachment: id, project: 'proj', project_target: 'main', protocol: 1, poll_interval_ms: 5000 })
const pathOf = (url: string) => new URL(url).pathname

type Fetched = { url: string; method?: string; socketPath?: string; body: Body }

// Ids no other test uses: a session id and its attachment ids.
let testNo = 0
function fresh() {
  const n = ++testNo
  const sess = `sess-${n}`
  const att = (k: number) => `t${n}-att-${k}`
  const attachment = (k = 1) => ({ id: att(k), sessionId: sess, project: 'proj', target: 'main', pollIntervalMs: 5000 })
  return { sess, att, attachment, attached: () => ({ attachment: attachment(1), connection: { state: 'ok' } }) }
}

type Fake = {
  /** The first dispatch. */
  $: EngineInterface
  /** Another dispatch over the same host: its own moment of $.state. */
  dispatch: () => EngineInterface
  fetched: Fetched[]
  /** $.state fleet.<key> as the host holds it now (every write applied). */
  state: Map<string, unknown>
  /** What $.session.id() answers from now on. */
  setSession: (id: string) => void
}

/**
 * The host beneath call(). Fetches are answered from `replies` in order (an empty list answers a
 * plain `{}` envelope), or by a router. Any `$` call it does not model resolves undefined.
 */
function fakeEngine(replies: Reply[] | Router, initial: Record<string, unknown>, sessionId: string): Fake {
  const fetched: Fetched[] = []
  const state = new Map<string, unknown>(Object.entries(initial))
  const versions = new Map<string, number>()
  let session = sessionId

  const fetch = async (url: string, init?: { method?: string; body?: string; socketPath?: string }) => {
    let body: Body
    try { body = JSON.parse(init?.body ?? '') } catch { body = undefined }
    fetched.push({ url, method: init?.method, socketPath: init?.socketPath, body })
    const r = typeof replies === 'function' ? await replies(pathOf(url), body) : replies.shift() ?? envelope({})
    if ('reject' in r) throw new Error(`fleet: $.http.fetch: ${r.reject}`)
    return r
  }

  const dispatch = (): EngineInterface => {
    let moment: Map<string, { value: unknown; version: number }> | undefined
    const nouns: Record<string, Record<string, (...args: any[]) => unknown>> = {
      http: { fetch },
      state: {
        get: async (ref: { plugin: string; key: string }) => {
          moment ??= new Map([...state].map(([k, v]) => [k, { value: v, version: versions.get(k) ?? 0 }]))
          const v = ref.plugin === 'fleet' ? moment.get(ref.key) : undefined
          return v ?? { value: undefined, version: 0 }
        },
        set: async (ref: { plugin: string; key: string }, value: unknown) => {
          if (ref.plugin === 'fleet') { state.set(ref.key, value); versions.set(ref.key, (versions.get(ref.key) ?? 0) + 1) }
          return { isSet: true, version: versions.get(ref.key) ?? 0 }
        },
      },
      session: { id: async () => session, cwd: async () => CWD },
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

  return { $: dispatch(), dispatch, fetched, state, setSession: id => { session = id } }
}

function plain(message: string): void {
  expect(message.length).toBeGreaterThan(0)
  expect(message).not.toContain('\n')
  expect(message).not.toMatch(/\bat .+:\d+:\d+/)
  expect(message).not.toMatch(/\b(Syntax|Type)?Error\b/)
  expect(message).not.toContain('$.http.fetch')
}

const settle = async (turns = 200) => { for (let i = 0; i < turns; i++) await Promise.resolve() }

describe('the wire (K1, K2)', () => {
  test('a call is POST /v1/<name> over the configured socket, its body plus the attachment', async () => {
    const t = fresh()
    const f = fakeEngine([envelope({ running: 1 })], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', { root: 12 })
    expect(r).toEqual({ ok: true, data: { running: 1 } })
    expect(f.fetched).toHaveLength(1)
    const req = f.fetched[0]!
    expect(pathOf(req.url)).toBe('/v1/status')
    expect(req.method).toBe('POST')
    expect(req.socketPath).toBe(SOCK)
    expect(req.body).toEqual({ root: 12, attachment: t.att(1) })
  })

  test('a call with no body sends just the envelope', async () => {
    const t = fresh()
    const f = fakeEngine([envelope({ wakes: [] })], t.attached(), t.sess)
    await call(f.$, OPTS, 'poll_wakes')
    expect(f.fetched[0]!.body).toEqual({ attachment: t.att(1) })
  })

  test('attach carries no envelope', async () => {
    const t = fresh()
    const f = fakeEngine([attachReply(t.att(9))], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'attach', { session_id: t.sess, cwd: CWD, kind: 'chat', protocol: 1 })
    expect(r.ok).toBe(true)
    expect(pathOf(f.fetched[0]!.url)).toBe('/v1/attach')
    expect(f.fetched[0]!.body).toEqual({ session_id: t.sess, cwd: CWD, kind: 'chat', protocol: 1 })
  })

  test('a null data answers ok with null', async () => {
    const t = fresh()
    const f = fakeEngine([envelope(null)], t.attached(), t.sess)
    expect(await call(f.$, OPTS, 'detach')).toEqual({ ok: true, data: null })
  })
})

describe('fleetd’s errors pass through as text (K3, K9)', () => {
  const cases: [string, string][] = [
    ['bad_request', 'input: required'],
    ['forbidden_peer', "fleetd's own uid may not make this call"],
    ['not_found', 'no such task 99'],
    ['conflict', 'task 4 is already done'],
    ['not_implemented', 'result is not implemented yet (build step 2)'],
    ['internal', 'internal error'],
    ['too_large', 'the body is over 1048576 bytes'],
  ]
  for (const [code, message] of cases) {
    test(`${STATUS[code]} ${code}: code and message verbatim, no retry`, async () => {
      const t = fresh()
      const f = fakeEngine([failure(code, message)], t.attached(), t.sess)
      const r = await call(f.$, OPTS, 'status', {})
      expect(r).toEqual({ ok: false, code, message })
      expect(f.fetched).toHaveLength(1)
    })
  }
})

describe('an unreachable socket (K4, K9)', () => {
  test('a rejected fetch answers unreachable, naming the socket, and never rejects', async () => {
    const t = fresh()
    const f = fakeEngine([{ reject: 'connect ENOENT /run/fleet-test/fleetd.sock' }], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', {})
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('unreachable')
    expect(r.message).toContain(`fleetd is not reachable at ${SOCK}`)
    plain(r.message)
  })

  test('it marks the connection down; a later answered call (another dispatch) marks it ok', async () => {
    const t = fresh()
    const f = fakeEngine([{ reject: 'connect ECONNREFUSED' }, envelope({})], t.attached(), t.sess)
    await call(f.$, OPTS, 'status', {})
    expect(f.state.get('connection')).toMatchObject({ state: 'down' })
    expect((f.state.get('connection') as { message?: string }).message).toContain(SOCK)
    await call(f.dispatch(), OPTS, 'status', {})
    expect(f.state.get('connection')).toMatchObject({ state: 'ok' })
  })
})

describe('the unreachable message is the mod’s (review item 6)', () => {
  test('it starts fleet:', async () => {
    const t = fresh()
    const f = fakeEngine([{ reject: 'connect ECONNREFUSED' }], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', {})
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.message.startsWith(`fleet: fleetd is not reachable at ${SOCK}`)).toBe(true)
  })
})

describe('an answer that is not fleetd’s envelope (K5, K9)', () => {
  const bodies: [string, Http][] = [
    ['an HTML 502', { status: 502, ok: false, headers: { 'content-type': 'text/html' }, text: '<html><body>Bad Gateway</body></html>' }],
    ['a 200 that is not JSON', { status: 200, ok: true, headers: {}, text: 'hello' }],
    ['an empty 200', { status: 200, ok: true, headers: {}, text: '' }],
    ['a JSON array', { status: 200, ok: true, headers: {}, text: '[]' }],
    ['a JSON object with no ok', { status: 200, ok: true, headers: {}, text: '{"data":1}' }],
    ['an error with no code', { status: 500, ok: false, headers: {}, text: '{"ok":false}' }],
  ]
  for (const [name, http] of bodies) {
    test(`${name}: bad_response, plain text, no throw`, async () => {
      const t = fresh()
      const f = fakeEngine([http], t.attached(), t.sess)
      const r = await call(f.$, OPTS, 'status', {})
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.code).toBe('bad_response')
      plain(r.message)
    })
  }
})

describe('410: one re-attach and one retry (K6)', () => {
  test('re-attaches with the session’s id and cwd, stores the new attachment, retries with it', async () => {
    const t = fresh()
    const f = fakeEngine([gone(), attachReply(t.att(2)), envelope({ running: 0 })], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', { root: 3 })
    expect(r).toEqual({ ok: true, data: { running: 0 } })
    expect(f.fetched.map(x => pathOf(x.url))).toEqual(['/v1/status', '/v1/attach', '/v1/status'])
    expect(f.fetched[1]!.body).toEqual({ session_id: t.sess, cwd: CWD, kind: 'chat', protocol: 1 })
    expect(f.fetched[1]!.socketPath).toBe(SOCK)
    expect(f.fetched[2]!.body).toEqual({ root: 3, attachment: t.att(2) })
    expect(f.state.get('attachment')).toEqual({ id: t.att(2), sessionId: t.sess, project: 'proj', target: 'main', pollIntervalMs: 5000 })
  })

  test('the re-attach of an issue chat with an account names both', async () => {
    const t = fresh()
    const f = fakeEngine([gone(), attachReply(t.att(2)), envelope({})], t.attached(), t.sess)
    await call(f.$, { ...OPTS, issue: '7', account: 'second' }, 'status', {})
    expect(f.fetched[1]!.body).toEqual({ session_id: t.sess, cwd: CWD, kind: 'issue:7', account: 'second', protocol: 1 })
  })

  test('with no attachment yet (the attach at start failed), a call attaches once and goes through', async () => {
    // Either order is fine: the call first (410, as fleetd answers a missing envelope) or the attach.
    const t = fresh()
    let attached = false
    const f = fakeEngine((path, body) => {
      if (path === '/v1/attach') { attached = true; return attachReply(t.att(1)) }
      return attached && body?.attachment === t.att(1) ? envelope({ ok: 1 }) : gone()
    }, { attachment: null, connection: { state: 'down', message: `fleetd is not reachable at ${SOCK}` } }, t.sess)
    const r = await call(f.$, OPTS, 'status', {})
    expect(r).toEqual({ ok: true, data: { ok: 1 } })
    expect(f.fetched.filter(x => pathOf(x.url) === '/v1/attach')).toHaveLength(1)
    expect(f.state.get('attachment')).toMatchObject({ id: t.att(1), sessionId: t.sess })
    expect(f.state.get('connection')).toMatchObject({ state: 'ok' })
  })

  test('a second 410 is answered as reattach: one attach, no third try', async () => {
    const t = fresh()
    const f = fakeEngine([gone(), attachReply(t.att(2)), gone(), attachReply(t.att(3)), envelope({})], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', {})
    expect(r).toEqual({ ok: false, code: 'reattach', message: REATTACH })
    expect(f.fetched).toHaveLength(3)
  })

  test('a 426 on the re-attach answers protocol with fleetd’s message and marks the connection', async () => {
    const t = fresh()
    const f = fakeEngine([gone(), failure('protocol', PROTOCOL_MSG, { server_protocol: 2 })], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', {})
    expect(r).toEqual({ ok: false, code: 'protocol', message: PROTOCOL_MSG })
    expect(f.fetched).toHaveLength(2)
    expect(f.state.get('connection')).toEqual({ state: 'protocol', message: PROTOCOL_MSG })
  })

  test('an unreachable re-attach answers unreachable', async () => {
    const t = fresh()
    const f = fakeEngine([gone(), { reject: 'connect ECONNREFUSED' }], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'status', {})
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('unreachable')
    plain(r.message)
  })

  test('a 410 on attach itself is not re-attached', async () => {
    const t = fresh()
    const f = fakeEngine([gone(), attachReply(t.att(2))], t.attached(), t.sess)
    const r = await call(f.$, OPTS, 'attach', { session_id: t.sess, cwd: CWD, kind: 'chat', protocol: 1 })
    expect(r.ok).toBe(false)
    expect(f.fetched).toHaveLength(1)
  })
})

describe('one re-attach in flight (K10, K11)', () => {
  test('a poll and a tool call both answered 410 share one attach, and both retry with its id', async () => {
    const t = fresh()
    let attaches = 0
    let gones = 0
    let secondGone!: () => void
    const bothRefused = new Promise<void>(resolve => { secondGone = resolve })
    const f = fakeEngine(async (path, body) => {
      if (path === '/v1/attach') {
        attaches++
        await bothRefused   // the attach answers only once the other call's 410 has been served
        return attachReply(t.att(attaches + 1))
      }
      if (body?.attachment === t.att(2)) return envelope({ path })
      if (++gones === 2) secondGone()
      return gone()
    }, t.attached(), t.sess)
    const [poll, tool] = await Promise.all([call(f.$, OPTS, 'poll_wakes'), call(f.dispatch(), OPTS, 'status', { root: 1 })])
    expect(attaches).toBe(1)
    expect(poll).toEqual({ ok: true, data: { path: '/v1/poll_wakes' } })
    expect(tool).toEqual({ ok: true, data: { path: '/v1/status' } })
    expect(f.state.get('attachment')).toMatchObject({ id: t.att(2), sessionId: t.sess })
  })

  test('a late 410 (the old id, answered after the new attachment was made) retries with the new id and attaches nothing', async () => {
    const t = fresh()
    let attaches = 0
    let attachDone!: () => void
    const madeNew = new Promise<void>(resolve => { attachDone = resolve })
    const f = fakeEngine(async (path, body) => {
      if (path === '/v1/attach') { attaches++; return attachReply(t.att(attaches + 1)) }
      if (body?.attachment === t.att(2)) {
        if (path === '/v1/poll_wakes') attachDone()
        return envelope({ path })
      }
      if (path === '/v1/status') { await madeNew; await settle(); return gone() }   // the slow call
      return gone()
    }, t.attached(), t.sess)
    const slow = call(f.$, OPTS, 'status', { root: 1 })
    const quick = await call(f.dispatch(), OPTS, 'poll_wakes')
    expect(quick).toEqual({ ok: true, data: { path: '/v1/poll_wakes' } })
    expect(await slow).toEqual({ ok: true, data: { path: '/v1/status' } })
    expect(attaches).toBe(1)
    const statuses = f.fetched.filter(x => pathOf(x.url) === '/v1/status').map(x => x.body?.attachment)
    expect(statuses).toEqual([t.att(1), t.att(2)])
  })

  test('an attachment made under another session id is never used (K11)', async () => {
    const t = fresh()
    const u = fresh()
    // The first session re-attaches (so a cache, if any, holds t's new attachment)...
    const f = fakeEngine((path, body) => {
      if (path === '/v1/attach') return attachReply(body?.session_id === t.sess ? t.att(2) : u.att(2))
      return body?.attachment === t.att(2) || body?.attachment === u.att(2) ? envelope({ who: body?.attachment }) : gone()
    }, t.attached(), t.sess)
    expect(await call(f.$, OPTS, 'status', {})).toEqual({ ok: true, data: { who: t.att(2) } })
    // ...then the process goes on under another session id, its own attachment gone stale.
    f.state.set('attachment', u.attachment(1))
    f.setSession(u.sess)
    const n = f.fetched.length
    expect(await call(f.dispatch(), OPTS, 'status', {})).toEqual({ ok: true, data: { who: u.att(2) } })
    const later = f.fetched.slice(n)
    for (const x of later) expect(x.body?.attachment).not.toBe(t.att(2))
    expect(later.filter(x => pathOf(x.url) === '/v1/attach').map(x => x.body?.session_id)).toEqual([u.sess])
  })
})

describe('no socket, or a refused protocol (K7, K8)', () => {
  test('socket "": unconfigured, naming the setting, with no fetch', async () => {
    const t = fresh()
    const f = fakeEngine([], { attachment: null, connection: { state: 'unconfigured' } }, t.sess)
    const r = await call(f.$, { ...OPTS, socket: '' }, 'status', {})
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('unconfigured')
    expect(r.message).toMatch(/socket/i)
    plain(r.message)
    expect(f.fetched).toHaveLength(0)
  })

  for (const name of ['status', 'poll_wakes', 'detach', 'create_task'] as const) {
    test(`after a 426 stopped the mod, ${name} answers protocol with fleetd’s message and no fetch`, async () => {
      const t = fresh()
      const f = fakeEngine([envelope({})], { attachment: t.attachment(1), connection: { state: 'protocol', message: PROTOCOL_MSG } }, t.sess)
      const r = await call(f.$, OPTS, name, {})
      expect(r).toEqual({ ok: false, code: 'protocol', message: PROTOCOL_MSG })
      expect(f.fetched).toHaveLength(0)
    })
  }

  test('after a 426, attach still reaches fleetd (a reload recovers through it)', async () => {
    const t = fresh()
    const f = fakeEngine([attachReply(t.att(1))], { attachment: null, connection: { state: 'protocol', message: PROTOCOL_MSG } }, t.sess)
    const r = await call(f.$, OPTS, 'attach', { session_id: t.sess, cwd: CWD, kind: 'chat', protocol: 1 })
    expect(r.ok).toBe(true)
    expect(f.fetched.map(x => pathOf(x.url))).toEqual(['/v1/attach'])
  })
})
