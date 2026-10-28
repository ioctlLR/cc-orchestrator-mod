// 4b (STEP-4-PLAN §3): the attachment lifecycle, driven through the engine: session.start attaches,
// turn.start re-attaches when the session id changed, session.end detaches, the poll timer is the
// liveness signal, 410 re-attaches once, 426 stops, an unreachable or unconfigured socket shows as
// connection state. fleetd is the fake in ./fixtures/fake-fleetd.ts, speaking the wire of
// fleetd/src/socket/{server,protocol}.ts and handlers/attach.ts (F4: account optional,
// project_target in the reply).
//
// DESIGN §2 "Chat sessions" (attach with id, cwd, account, kind; re-attach whenever the id changes,
// read on turn.start since /clear fires session.end{clear} and no session.start; live while it
// polls; session.end detaches); §11 channel 1 (poll_wakes from a $.clock.every poll is the liveness
// signal; every attach carries a protocol; fleetd refuses an incompatible client with a message);
// STEP-4-PLAN §2.1 ($.state contract), G62 (account optional), G63 (project_target), G64 (no socket
// default), G71 (connection state and $.ui.status).
//
// Pins:
//  W1  every call is `POST /v1/<call>` over `socketPath` = userConfig.socket.
//  W2  attach's body: session_id = $.session.id(), cwd, kind `chat` or `issue:<issue>`, protocol 1;
//      `account` only when userConfig.account is set (absent, not "", when empty: fleetd's schema
//      takes a non-empty string or nothing); attach carries no `attachment` envelope.
//  W3  every other call carries the live attachment id as `attachment`.
//  S1  the reply lands in $.state: attachment { id, sessionId, project, target: project_target,
//      pollIntervalMs: poll_interval_ms }; connection { state: 'ok' }.
//  P1  poll_wakes runs every reply.poll_interval_ms (not a constant), from session.start (one
//      poll at start itself is allowed: 4e may deliver queued digests there).
//  C1  session.end{clear} detaches the old attachment; the next turn.start with a new id attaches
//      once with the new id; no later call carries the old id.
//  C2  turn.start with an unchanged id attaches nothing.
//  E1  session.end (any reason) detaches. After clear or resume the process goes on under a new
//      id: the next turn.start attaches once with it. After any other end nothing more is called
//      (a poll would 410 and re-attach a dying session).
//  R1  410 on a poll: one attach, then the poll retried once with the new id; a 410 on the retry
//      too ends that call (no second attach for it).
//  V1  426 on attach: connection { state: 'protocol', message: fleetd's }, the message on
//      $.ui.status (one line), and no call at all afterwards until a reload.
//  D1  an unreachable socket: connection { state: 'down' }, message naming the socket, on the
//      status line; retries at most once a second (no tight loop) and at least every 30 s; when
//      fleetd answers again the next tick attaches (or polls) and connection is 'ok', the status
//      line cleared with $.ui.status(undefined). session.start resolves either way. A transient
//      outage keeps the attachment: the first tick after recovery polls with it, and no new
//      attachment is made (a 410 there would re-attach by R1).
//  H1  a hot reload (session.start again, $.state kept): a live attachment whose sessionId is
//      $.session.id() is reused (no attach, no detach; the first poll carries it, and a 410 there
//      re-attaches once by R1), polling at its recorded pollIntervalMs. One of another session id
//      is not reused: start attaches once, and the old id is never sent. A reload clears a 426
//      stop: start attaches once and connection is 'ok'. Without a reload the stop holds, through
//      /clear and a new id too.
//  U1  socket '' (G64): connection { state: 'unconfigured' }, a $.ui.status line naming the
//      `socket` setting, and no fetch ever.
//
// Not pinned: the hook and fetch budgets (10 s / 30 s) and session.end's 1.5 s bound; headers; the
// retry interval's number while down (bounded 1–30 s) and before any attach reply; whether polls
// tick (and 410 into an attach) between /clear and the next turn.start. One re-attach shared by a
// poll and a tool call is pinned in socket.test.ts (K10).
import { test, expect, describe, mock, type Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { fakeFleetd, recordState, ok, down, reattach, protocol, err, type FakeFleetd, type StateLog } from './fixtures/fake-fleetd.ts'

const SOCK = '/home/fleet/.cache/fleet/fleetd.sock'
const CWD = '/home/owner/src/proj'
const START = { cwd: CWD, surface: 'terminal', isInteractive: true } as const
const CHAT = { role: 'client', socket: SOCK } as const
const INTERVAL = 7_000           // the reply's poll_interval_ms; fleetd's default is 5000
const SPIKE_HORIZON_MS = 120_000

type World = {
  fleetd: FakeFleetd
  state: StateLog
  status: (string | undefined)[]
  /** What $.session.id() answers from now on. */
  setSessionId: (id: string) => void
  // The events the test raises, each a dispatch of its own (the $.state moment is committed first).
  start: Engine['session']['start']
  turn: Engine['turn']['start']
  end: Engine['session']['end']
  /** Moves the mocked clock in steps of at most a second, each step a fresh $.state moment. */
  advance: (ms: number) => Promise<void>
}

// The world beneath the plugin: the session's reads, display calls, the bottoms of the events the
// test raises, the nouns later client parts (4c–4g) call at start, and the fake fleetd.
type Reload = {
  /** fleet.<key> values $.state holds at start, as a hot reload finds them. */
  seed?: Record<string, unknown>
  /** Attachment ids fleetd holds live at start. */
  live?: string[]
}

function world($: Engine, on: On, reply: Parameters<typeof fakeFleetd>[1] = { poll_interval_ms: INTERVAL }, reload: Reload = {}): World {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, {})
  const state = recordState(on, reload.seed)
  const status: (string | undefined)[] = []
  let sessionId = 'sess-1'
  on('session.id', () => ({ value: sessionId }) as never)
  on('session.cwd', () => ({ value: CWD }) as never)
  on('session.model', () => ({ value: 'test-model' }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } as never })
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }) as never)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  const fleetd = fakeFleetd(on, reply, reload.live)
  return {
    fleetd, state, status, setSessionId: id => { sessionId = id },
    start: e => { state.commit(); return $.session.start(e) },
    turn: e => { state.commit(); return $.turn.start(e) },
    end: e => { state.commit(); return $.session.end(e) },
    advance: async ms => {
      for (let left = ms; left > 0; left -= 1_000) {
        state.commit()
        await clock.advance(Math.min(1_000, left))
      }
    },
  }
}

const att = (r: { body: Record<string, unknown> | undefined }) => r.body?.attachment
const lastStatus = (w: World) => w.status[w.status.length - 1]

describe('session.start attaches (W1, W2, S1)', () => {
  test('a terminal chat attaches over the configured socket with its id, cwd, kind chat and protocol 1', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const attaches = w.fleetd.of('attach')
    expect(attaches).toHaveLength(1)
    const a = attaches[0]!
    expect(a.method).toBe('POST')
    expect(a.socketPath).toBe(SOCK)
    expect(a.body).toEqual({ session_id: 'sess-1', cwd: CWD, kind: 'chat', protocol: 1 })
  })

  test('an empty account is left out of attach, not sent as "" (G62)', { options: { ...CHAT, account: '' } }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    expect(w.fleetd.of('attach')[0]?.body).toBeDefined()
    expect(Object.keys(w.fleetd.of('attach')[0]!.body!)).not.toContain('account')
  })

  test('a configured account is sent', { options: { ...CHAT, account: 'owner' } }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    expect(w.fleetd.of('attach')[0]?.body).toMatchObject({ account: 'owner', kind: 'chat' })
  })

  test('an issue chat (DESIGN §11a launch line) attaches as issue:<n>, with no account', { options: { role: 'client', socket: SOCK, issue: '7' } }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const body = w.fleetd.of('attach')[0]?.body
    expect(body).toMatchObject({ session_id: 'sess-1', cwd: CWD, kind: 'issue:7', protocol: 1 })
    expect(Object.keys(body ?? {})).not.toContain('account')
  })

  test('the reply lands in $.state: attachment with project and target, connection ok', { options: CHAT }, async ($, on) => {
    const w = world($, on, { poll_interval_ms: INTERVAL, project: 'proj', project_target: 'main' })
    await w.start(START)
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-1', sessionId: 'sess-1', project: 'proj', target: 'main', pollIntervalMs: INTERVAL })
    expect(w.state.last('connection')).toMatchObject({ state: 'ok' })
  })

  test('a cwd with no project: project and target are null', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-1', sessionId: 'sess-1', project: null, target: null, pollIntervalMs: INTERVAL })
  })

  test('session.start still resolves with the engine’s result', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await expect(w.start(START)).resolves.toEqual({ cwd: CWD })
  })
})

describe('the poll timer is the liveness signal (P1, W3)', () => {
  test('poll_wakes runs every poll_interval_ms of the reply, carrying the attachment', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const atStart = w.fleetd.of('poll_wakes').length
    expect(atStart).toBeLessThanOrEqual(1)
    await w.advance(INTERVAL * 3 + INTERVAL / 2)
    const polls = w.fleetd.of('poll_wakes')
    expect(polls.length - atStart).toBe(3)
    for (const p of polls) {
      expect(p.socketPath).toBe(SOCK)
      expect(p.method).toBe('POST')
      expect(att(p)).toBe('att-1')
    }
  })

  test('the interval is the reply’s, not a constant (a different reply, a different count)', { options: CHAT }, async ($, on) => {
    const w = world($, on, { poll_interval_ms: 2_000 })
    await w.start(START)
    const atStart = w.fleetd.of('poll_wakes').length
    await w.advance(10_500)
    expect(w.fleetd.of('poll_wakes').length - atStart).toBe(5)
  })
})

describe('/clear: detach, then re-attach on the next turn (C1, C2)', () => {
  test('session.end{clear} detaches the old attachment', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.end({ reason: 'clear', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    const detaches = w.fleetd.of('detach')
    expect(detaches).toHaveLength(1)
    expect(att(detaches[0]!)).toBe('att-1')
    expect(detaches[0]!.socketPath).toBe(SOCK)
  })

  test('the next turn.start reads the new id and attaches once with it; polls carry the new attachment', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.advance(INTERVAL)
    await w.end({ reason: 'clear', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    w.setSessionId('sess-2')
    await w.turn({ text: 'hello again', turnId: 'turn-1' })

    const attaches = w.fleetd.of('attach')
    expect(attaches).toHaveLength(2)
    expect(attaches[1]!.body).toMatchObject({ session_id: 'sess-2', cwd: CWD, kind: 'chat', protocol: 1 })
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-2', sessionId: 'sess-2' })

    const before = w.fleetd.of('poll_wakes').length
    await w.advance(INTERVAL * 2 + INTERVAL / 2)
    const after = w.fleetd.of('poll_wakes').slice(before)
    expect(after.length).toBeGreaterThanOrEqual(2)
    for (const p of after) expect(att(p)).toBe('att-2')
  })

  test('nothing after the detach carries the old attachment (a new one, never the old reused)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.end({ reason: 'clear', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    const detachAt = w.fleetd.requests.findIndex(r => r.call === 'detach')
    w.setSessionId('sess-2')
    await w.advance(INTERVAL * 2)
    await w.turn({ text: 'next', turnId: 'turn-1' })
    await w.advance(INTERVAL * 3)
    const later = w.fleetd.requests.slice(detachAt + 1)
    expect(later.length).toBeGreaterThan(0)
    for (const r of later) expect(att(r)).not.toBe('att-1')
  })

  test('turn.start with an unchanged id attaches nothing', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.turn({ text: 'one', turnId: 'turn-1' })
    await w.turn({ text: 'two', turnId: 'turn-2' })
    expect(w.fleetd.of('attach')).toHaveLength(1)
    expect(w.fleetd.of('detach')).toHaveLength(0)
  })

  test('turn.start resolves with the engine’s result', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await expect(w.turn({ text: 'x', turnId: 'turn-9' })).resolves.toEqual({ turnId: 'turn-9' })
  })
})

describe('session.end detaches (E1)', () => {
  for (const reason of ['prompt_input_exit', 'other', 'logout'] as const) {
    test(`reason ${reason}: one detach with the attachment, then no call at all`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      await w.start(START)
      await w.advance(INTERVAL)
      await w.end({ reason, sessionId: 'sess-1', resume: { id: 'sess-1' } })
      const detaches = w.fleetd.of('detach')
      expect(detaches).toHaveLength(1)
      expect(att(detaches[0]!)).toBe('att-1')
      const n = w.fleetd.requests.length
      await w.advance(INTERVAL * 5)
      expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual([])
    })
  }

  test('reason resume: detach, then the next turn.start attaches once with the new id', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.end({ reason: 'resume', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    expect(w.fleetd.of('detach').map(att)).toEqual(['att-1'])
    w.setSessionId('sess-2')
    await w.turn({ text: 'resumed', turnId: 'turn-1' })
    const attaches = w.fleetd.of('attach')
    expect(attaches).toHaveLength(2)
    expect(attaches[1]!.body).toMatchObject({ session_id: 'sess-2', cwd: CWD, kind: 'chat', protocol: 1 })
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-2', sessionId: 'sess-2' })
    const n = w.fleetd.requests.length
    await w.advance(INTERVAL * 2 + INTERVAL / 2)
    const later = w.fleetd.requests.slice(n)
    expect(later.filter(r => r.call === 'poll_wakes').length).toBeGreaterThanOrEqual(2)
    for (const r of later) expect(att(r)).toBe('att-2')
  })

  test('a detach that cannot reach fleetd still lets session.end resolve', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.setDown(true)
    await expect(w.end({ reason: 'prompt_input_exit', sessionId: 'sess-1', resume: { id: 'sess-1' } })).resolves.toEqual({ sessionId: 'sess-1' })
  })
})

describe('410: one re-attach and one retry (R1)', () => {
  test('a poll answered 410 re-attaches once and retries the poll with the new attachment', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const atStart = w.fleetd.requests.length   // the attach, and a poll at start if there is one
    w.fleetd.queue('poll_wakes', reattach())
    await w.advance(INTERVAL)
    const calls = w.fleetd.requests.slice(atStart).map(r => `${r.call}:${String(att(r) ?? '-')}`)
    expect(calls).toEqual(['poll_wakes:att-1', 'attach:-', 'poll_wakes:att-2'])
    expect(w.fleetd.of('attach')[1]!.body).toMatchObject({ session_id: 'sess-1', cwd: CWD, kind: 'chat', protocol: 1 })
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-2', sessionId: 'sess-1' })
    expect(w.state.last('connection')).toMatchObject({ state: 'ok' })
  })

  test('410 on the retry too ends that call: no second re-attach for it', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const atStart = w.fleetd.requests.length
    w.fleetd.queue('poll_wakes', reattach(), reattach())
    await w.advance(INTERVAL)
    expect(w.fleetd.requests.slice(atStart).map(r => r.call)).toEqual(['poll_wakes', 'attach', 'poll_wakes'])
  })

  test('a fleetd that answers 410 to every poll gets at most one attach and two polls per interval', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const polls0 = w.fleetd.of('poll_wakes').length
    const attaches0 = w.fleetd.of('attach').length
    w.fleetd.answer('poll_wakes', reattach())
    await w.advance(INTERVAL * 4 + INTERVAL / 2)
    expect(w.fleetd.of('poll_wakes').length - polls0).toBeLessThanOrEqual(8)
    expect(w.fleetd.of('attach').length - attaches0).toBeLessThanOrEqual(4)
  })
})

describe('426: an incompatible client stops (V1)', () => {
  test('426 on attach: connection protocol with fleetd’s message, shown on one status line, and no call afterwards', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('attach', protocol())
    await expect(w.start(START)).resolves.toEqual({ cwd: CWD })
    expect(w.state.last('connection')).toEqual({ state: 'protocol', message: 'fleetd speaks protocol 2, this client 1: update the fleet mod or fleetd' })
    const shown = w.status.filter((t): t is string => typeof t === 'string')
    expect(shown.some(t => t.includes('fleetd speaks protocol 2'))).toBe(true)
    for (const t of shown) expect(t).not.toContain('\n')
    const n = w.fleetd.requests.length
    await w.advance(SPIKE_HORIZON_MS)
    expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual([])
  })

  test('after a 426, /clear and a turn under a new id attach nothing (the stop holds until a reload)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.answer('attach', protocol())
    await w.start(START)
    const n = w.fleetd.requests.length
    await w.end({ reason: 'clear', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    w.setSessionId('sess-2')
    await w.turn({ text: 'again', turnId: 'turn-1' })
    await w.advance(INTERVAL * 3)
    expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual([])
    expect(w.state.last('connection')).toMatchObject({ state: 'protocol' })
  })

  test('a 410 whose re-attach is answered 426 (fleetd upgraded under the chat) stops the polls too', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.queue('poll_wakes', reattach())
    w.fleetd.answer('attach', protocol())
    await w.advance(INTERVAL)
    expect(w.state.last('connection')).toMatchObject({ state: 'protocol' })
    const n = w.fleetd.requests.length
    await w.advance(SPIKE_HORIZON_MS)
    expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual([])
  })
})

describe('an unreachable socket (D1)', () => {
  test('at start: connection down naming the socket, on the status line; session.start resolves', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.setDown(true)
    await expect(w.start(START)).resolves.toEqual({ cwd: CWD })
    const c = w.state.last('connection') as { state?: string; message?: string } | undefined
    expect(c?.state).toBe('down')
    expect(c?.message).toContain(`fleetd is not reachable at ${SOCK}`)
    expect(c?.message).not.toContain('\n')
    expect(String(lastStatus(w))).toContain(`fleetd is not reachable at ${SOCK}`)
  })

  test('while down it retries at most once a second and at least every 30 s, then attaches when fleetd answers', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.setDown(true)
    await w.start(START)
    await w.advance(60_000)
    const tries = w.fleetd.requests.length
    expect(tries).toBeGreaterThanOrEqual(3)        // start, then at least every 30 s
    expect(tries).toBeLessThanOrEqual(61)          // no tight loop
    w.fleetd.setDown(false)
    await w.advance(30_000)
    expect(w.fleetd.attachments).toEqual(['att-1'])
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-1', sessionId: 'sess-1' })
    expect(w.state.last('connection')).toMatchObject({ state: 'ok' })
    expect(w.status.length).toBeGreaterThan(0)
    expect(lastStatus(w)).toBeUndefined()
  })

  test('down mid-session: connection down, polls continue at the interval, ok again when fleetd answers', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.setDown(true)
    const n = w.fleetd.requests.length
    await w.advance(INTERVAL * 5 + INTERVAL / 2)
    expect(w.state.last('connection')).toMatchObject({ state: 'down' })
    expect(String(lastStatus(w))).toContain(`fleetd is not reachable at ${SOCK}`)
    const during = w.fleetd.requests.length - n
    expect(during).toBeGreaterThanOrEqual(4)       // the timer goes on
    expect(during).toBeLessThanOrEqual(10)         // at most a poll and an attach per interval
    w.fleetd.setDown(false)
    await w.advance(INTERVAL)
    expect(w.state.last('connection')).toMatchObject({ state: 'ok' })
    expect(lastStatus(w)).toBeUndefined()
    expect(w.fleetd.attachments).toEqual(['att-1'])
    const last = w.fleetd.requests[w.fleetd.requests.length - 1]!
    expect(last.call).toBe('poll_wakes')
    expect(att(last)).toBe('att-1')
  })
})

describe('a hot reload (H1): $.state kept, session.start again', () => {
  const LIVE = { id: 'att-7', sessionId: 'sess-1', project: 'proj', target: 'main', pollIntervalMs: 3_000 }

  test('a live attachment of this session id is reused: no attach, no detach, the first poll carries it', { options: CHAT }, async ($, on) => {
    const w = world($, on, undefined, { seed: { attachment: LIVE, connection: { state: 'ok' } }, live: ['att-7'] })
    await w.start(START)
    await w.advance(30_000)
    expect(w.fleetd.of('attach')).toHaveLength(0)
    expect(w.fleetd.of('detach')).toHaveLength(0)
    const polls = w.fleetd.of('poll_wakes')
    expect(polls.length).toBeGreaterThanOrEqual(1)
    for (const p of polls) expect(att(p)).toBe('att-7')
  })

  test('a reused attachment polls at its recorded pollIntervalMs', { options: CHAT }, async ($, on) => {
    const w = world($, on, undefined, { seed: { attachment: LIVE, connection: { state: 'ok' } }, live: ['att-7'] })
    await w.start(START)
    const atStart = w.fleetd.of('poll_wakes').length
    expect(atStart).toBeLessThanOrEqual(1)
    await w.advance(3_000 * 4 + 1_500)
    expect(w.fleetd.of('poll_wakes').length - atStart).toBe(4)
  })

  test('an attachment of another session id (sess-0) is not reused: one attach as sess-1, the old id never sent', { options: CHAT }, async ($, on) => {
    const w = world($, on, undefined, { seed: { attachment: { ...LIVE, sessionId: 'sess-0' }, connection: { state: 'ok' } }, live: ['att-7'] })
    await w.start(START)
    await w.advance(30_000)
    const attaches = w.fleetd.of('attach')
    expect(attaches).toHaveLength(1)
    expect(attaches[0]!.body).toMatchObject({ session_id: 'sess-1', cwd: CWD, kind: 'chat', protocol: 1 })
    for (const r of w.fleetd.requests) expect(att(r)).not.toBe('att-7')
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-1', sessionId: 'sess-1' })
  })

  test('if fleetd no longer holds it, the first poll’s 410 re-attaches once and retries', { options: CHAT }, async ($, on) => {
    const w = world($, on, undefined, { seed: { attachment: LIVE, connection: { state: 'ok' } } })
    await w.start(START)
    await w.advance(30_000)
    const calls = w.fleetd.requests.map(r => `${r.call}:${String(att(r) ?? '-')}`)
    expect(calls.slice(0, 3)).toEqual(['poll_wakes:att-7', 'attach:-', 'poll_wakes:att-1'])
    expect(w.fleetd.attachments).toEqual(['att-1'])
    expect(w.fleetd.of('detach')).toHaveLength(0)
    expect(w.state.last('attachment')).toMatchObject({ id: 'att-1', sessionId: 'sess-1' })
  })

  test('a reload clears a 426 stop: one attach, connection ok, polls resume', { options: CHAT }, async ($, on) => {
    const msg = 'fleetd speaks protocol 2, this client 1: update the fleet mod or fleetd'
    const w = world($, on, undefined, { seed: { attachment: null, connection: { state: 'protocol', message: msg } } })
    await w.start(START)
    expect(w.fleetd.of('attach')).toHaveLength(1)
    expect(w.fleetd.of('attach')[0]!.body).toMatchObject({ session_id: 'sess-1', cwd: CWD, kind: 'chat', protocol: 1 })
    expect(w.state.last('connection')).toMatchObject({ state: 'ok' })
    await w.advance(INTERVAL + INTERVAL / 2)
    const polls = w.fleetd.of('poll_wakes')
    expect(polls.length).toBeGreaterThanOrEqual(1)
    for (const p of polls) expect(att(p)).toBe('att-1')
  })
})

describe('no socket configured (U1, G64)', () => {
  test('connection unconfigured, a status line naming the socket setting, and no fetch ever', { options: { role: 'client', socket: '' } }, async ($, on) => {
    const w = world($, on)
    await expect(w.start(START)).resolves.toEqual({ cwd: CWD })
    await w.advance(SPIKE_HORIZON_MS)
    await w.turn({ text: 'hi', turnId: 'turn-1' })
    await w.end({ reason: 'prompt_input_exit', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    expect(w.fleetd.requests).toEqual([])
    expect(w.state.last('connection')).toMatchObject({ state: 'unconfigured' })
    expect(w.state.last('attachment') ?? null).toBeNull()
    expect(w.status.some(t => typeof t === 'string' && /socket/i.test(t))).toBe(true)
  })
})

// Final review of 4b (orchestrator): items 1–4.
describe('review follow-ups', () => {
  test('a successful attach clears the status line, even with nothing in $.state to show a change (a refusal line from before a reload)', { options: CHAT }, async ($, on) => {
    const w = world($, on, undefined, { seed: { attachment: null, connection: { state: 'ok' } } })
    await w.start(START)
    expect(w.fleetd.of('attach')).toHaveLength(1)
    expect(w.status.length).toBeGreaterThan(0)
    expect(lastStatus(w)).toBeUndefined()
  })

  test('an attach in flight at session.end starts no poll, and the attachment it made late is detached', { options: CHAT }, async ($, on) => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let hold = false
    // Holds attach's answer once armed (a matched hook, above the fake's).
    on('http.fetch', { url: /\/v1\/attach$/ }, async ($, e, next) => {
      if (hold) await held
      return next(e)
    })
    const w = world($, on)
    w.fleetd.setDown(true)
    await w.start(START)                 // down: the retry timer runs
    w.fleetd.setDown(false)
    hold = true
    await w.advance(30_000)              // a retry tick's attach is now out, held
    expect(w.fleetd.attachments).toEqual([])
    await w.end({ reason: 'prompt_input_exit', sessionId: 'sess-1', resume: { id: 'sess-1' } })
    release()
    for (let i = 0; i < 200; i++) await Promise.resolve()
    await w.advance(INTERVAL * 4)
    expect(w.fleetd.attachments).toEqual(['att-1'])
    expect(w.fleetd.of('detach').map(att)).toEqual(['att-1'])
    expect(w.fleetd.live.has('att-1')).toBe(false)
    expect(w.fleetd.of('poll_wakes')).toEqual([])
    expect(w.fleetd.of('attach').length).toBeLessThanOrEqual(1 + 1 + 30 / 5)
    expect(w.state.last('attachment')).toBeNull()
  })

  test('a poll whose 410 re-attach is refused (403) stops polling: the refusal on the status line, a retry every 30 s', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const n = w.fleetd.requests.length
    w.fleetd.queue('poll_wakes', reattach())
    w.fleetd.answer('attach', err('forbidden_peer', 'account owner is not this uid'))
    await w.advance(INTERVAL)
    expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual(['poll_wakes', 'attach'])
    expect(String(lastStatus(w))).toContain('account owner is not this uid')
    expect(w.state.last('attachment')).toBeNull()
    await w.advance(20_000)
    expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual(['poll_wakes', 'attach'])
    await w.advance(15_000)
    expect(w.fleetd.requests.slice(n).map(r => r.call)).toEqual(['poll_wakes', 'attach', 'attach'])
  })

  // G147 follow-up: fleet_assign's own attach (tools.ts, after a refused start attach) leaves the
  // module as a start or retry attach does: remembered, the retry timer cleared, polling started.
  test('after a refused start attach, fleet_assign’s attach is the one polled, and the retry timer attaches nothing more (G147)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    w.fleetd.queue('attach', err('forbidden_peer', 'account guest is not one of this fleet’s accounts'))
    w.fleetd.answer('create_task', ok({ root: 42 }))
    await w.start(START)
    expect(w.fleetd.of('attach').map(r => r.status)).toEqual([403])
    expect(w.fleetd.of('poll_wakes')).toEqual([])
    w.state.commit()
    const r = await $.tool.call({ tool: 'mcp__fleet__fleet_assign', tool_use_id: 'tu-a', template: 'spec', input: 'x' } as never) as { result?: unknown }
    expect(String(r.result)).toMatch(/\b42\b/)
    expect(w.fleetd.of('attach')).toHaveLength(2)
    const id = w.fleetd.attachments.at(-1)
    expect(w.fleetd.of('create_task').map(att)).toEqual([id])
    await w.advance(65_000)                                // past two of the refused retry's 30 s ticks
    expect(w.fleetd.of('attach')).toHaveLength(2)          // no attach from the retry timer
    const polls = w.fleetd.of('poll_wakes')
    expect(polls.length).toBeGreaterThanOrEqual(Math.floor(65_000 / INTERVAL) - 1)
    for (const p of polls) expect(att(p)).toBe(id)
    expect(lastStatus(w)).toBeUndefined()                 // the refusal line is cleared, as an attach clears it
  })

  test('a poll_interval_ms under a second polls once a second', { options: CHAT }, async ($, on) => {
    const w = world($, on, { poll_interval_ms: 10 })
    await w.start(START)
    expect(w.state.last('attachment')).toMatchObject({ pollIntervalMs: 1_000 })
    const atStart = w.fleetd.of('poll_wakes').length
    await w.advance(5_500)
    expect(w.fleetd.of('poll_wakes').length - atStart).toBe(5)
  })
})
