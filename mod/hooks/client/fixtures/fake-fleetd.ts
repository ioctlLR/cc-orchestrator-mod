// A fake fleetd for the client mod's tests (4b on): one test `http.fetch` hook beneath the plugin
// that speaks fleetd's wire (fleetd/src/socket/server.ts, protocol.ts): `POST /v1/<call>` over the
// socket, a JSON object in, `{ ok: true, data }` or `{ ok: false, error: { code, message, ... } }`
// out, at the code's HTTP status. Every request is recorded. Answers come from a per-call queue
// (one answer each, used in order) and then the call's standing answer; both can be changed while
// a test runs. With neither, it answers in server.ts's check order: an unknown call 404 "no such
// call"; an envelope (every call but attach) that names no live attachment 410 (attach makes an id
// live, detach ends it); a LATER_CALLS call 501; else a default answer. A `down` answer is the `{ deny }` that makes the plugin's `$.http.fetch` reject, as a
// refused or missing socket does in a session.
//
// poll_wakes' default answer is F1's (fleetd/src/socket/handlers/wakes.ts, src/wakes/queue.ts):
// the body, envelope aside, is checked against a copy of the handler's strict schema
// (pollWakesBodyError; a refused body is 400 bad_request and acks nothing); then `ack` (by id,
// idempotent, unknown ids ignored) and `ff_done` are applied; then the reply is every wake still
// unacked, ascending id (an unacked wake is resent unchanged, poll after poll), and `ff_requests`,
// every request no ff_done has reported, the key absent when there are none (G88: a fast-forward
// request is not a wake). Tests add wakes and requests with pushWake/pushFf. Routing is not
// modelled: whichever live attachment polls gets them (fleetd routes per account and project). A
// queued or standing answer bypasses all of this (nothing is checked or acked), as for any call.
//
// Not a test file: `claude plugin test` loads only `*.test.ts`, and nothing the mod's hooks.json
// names imports this.
import type { On } from 'claude-code'

/** fleetd's error codes and their statuses (protocol.ts STATUS). */
export const STATUS = {
  protocol: 426, reattach: 410, forbidden_peer: 403, bad_request: 400, not_found: 404, conflict: 409,
  not_implemented: 501, internal: 500, too_large: 413,
} as const
export type ErrCode = keyof typeof STATUS

/** The wire's own messages, as fleetd words them (server.ts step 6; attach.ts checkProtocol). */
export const REATTACH_MESSAGE = 'no live attachment: attach again'
export const PROTOCOL_MESSAGE = 'fleetd speaks protocol 2, this client 1: update the fleet mod or fleetd'

// Keep in sync with fleetd: LATER_CALLS and STATUS with src/socket/protocol.ts; BUILT_CALLS with
// server.ts's built-ins (attach, detach, and poll_wakes from handlers/wakes.ts) then
// handlers/index.ts's buildCalls, in that order. test/mod-lib/fake-fleetd-sync.test.ts checks all
// three. Checked 2026-10-20: F1-F4 are built. F3's four parcel calls (send, list, read, import)
// left LATER_CALLS; main.ts registers them beside buildCalls, but this fake leaves them unknown
// (404 "no such call") and the parcel tests answer them explicitly. Checked 2026-10-28: 8c's
// result, guide and gc left LATER_CALLS; 8b's pause, resume and stop followed; fleetd's
// src/daemon/wire.ts (9b) registers all six beside buildCalls; they come last here, with the
// default answer `{}`. Checked 2026-11-04: 4k's token left LATER_CALLS (now empty); wire.ts registers it.
export const BUILT_CALLS = [
  'attach', 'detach', 'poll_wakes',
  'status', 'endpoints', 'create_task', 'cancel', 'retry', 'answer', 'approve', 'deny', 'grants', 'revoke', 'unseen', 'mark_seen',
  'result', 'guide', 'gc', 'pause', 'resume', 'stop',
] as const
export const LATER_CALLS: Readonly<Record<string, number>> = {}

/** fleetd's ff_done outcomes (src/store/wakes.ts FF_OUTCOMES; the sync test checks the copy). */
export const FF_OUTCOMES = ['ff', 'dirty', 'not-checked-out-moved', 'diverged'] as const
export type FfOutcome = (typeof FF_OUTCOMES)[number]

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
/** zod's `z.number().int().positive()`: a safe integer above 0. */
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

/**
 * A copy of poll_wakes' strict schema (fleetd/src/socket/handlers/wakes.ts pollWakesSchema), on
 * the body without its `attachment` envelope: `ack?` an array of positive integers; `ff_done?` an
 * array of strict `{ id: positive integer, outcome: one of FF_OUTCOMES, head?: string }`; `notices?` a boolean (4b);
 * no other key. Returns null when the body passes, else a one-line reason (fleetd's wording is not copied).
 * test/mod-lib/fake-fleetd-sync.test.ts checks it accepts and refuses what fleetd's does.
 */
export function pollWakesBodyError(body: Record<string, unknown>): string | null {
  for (const k of Object.keys(body)) if (k !== 'ack' && k !== 'ff_done' && k !== 'notices') return `body: unrecognized key ${JSON.stringify(k)}`
  if (Object.hasOwn(body, 'notices') && typeof body.notices !== 'boolean') return 'notices: expected a boolean'   // 4b
  if (Object.hasOwn(body, 'ack')) {
    const ack = body.ack
    if (!Array.isArray(ack)) return 'ack: expected an array'
    for (let i = 0; i < ack.length; i++) if (!isId(ack[i])) return `ack.${i}: expected a positive integer`
  }
  if (Object.hasOwn(body, 'ff_done')) {
    const done = body.ff_done
    if (!Array.isArray(done)) return 'ff_done: expected an array'
    for (let i = 0; i < done.length; i++) {
      const d: unknown = done[i]
      if (!isRecord(d)) return `ff_done.${i}: expected an object`
      for (const k of Object.keys(d)) if (k !== 'id' && k !== 'outcome' && k !== 'head') return `ff_done.${i}: unrecognized key ${JSON.stringify(k)}`
      if (!isId(d.id)) return `ff_done.${i}.id: expected a positive integer`
      if (typeof d.outcome !== 'string' || !(FF_OUTCOMES as readonly string[]).includes(d.outcome)) return `ff_done.${i}.outcome: expected one of ${FF_OUTCOMES.join(', ')}`
      if (Object.hasOwn(d, 'head') && typeof d.head !== 'string') return `ff_done.${i}.head: expected a string`
    }
  }
  return null
}

/** A digest wake as poll_wakes answers it (src/wakes/queue.ts DigestWake). */
export type DigestWake = { id: number; kind: 'digest'; text: string; roots: number[] }
/** A fast-forward request as poll_wakes answers it (queue.ts FfRequest; G88). */
export type FfRequest = { id: number; project: string; target: string; head: string; checkout: string }
export type FfDone = { id: number; outcome: FfOutcome; head?: string }

export type Answer =
  | { kind: 'ok'; data: unknown }
  | { kind: 'err'; code: ErrCode; message: string; extra?: Record<string, unknown> }
  /** The socket refuses: the plugin's fetch rejects. */
  | { kind: 'down'; reason?: string }
  /** A raw HTTP answer (a body that is not fleetd's envelope). */
  | { kind: 'raw'; status: number; text: string }

export const ok = (data: unknown): Answer => ({ kind: 'ok', data })
export const err = (code: ErrCode, message: string, extra?: Record<string, unknown>): Answer => ({ kind: 'err', code, message, extra })
export const down = (reason = 'connect ECONNREFUSED'): Answer => ({ kind: 'down', reason })
export const raw = (status: number, text: string): Answer => ({ kind: 'raw', status, text })
export const reattach = (): Answer => err('reattach', REATTACH_MESSAGE)
export const protocol = (message = PROTOCOL_MESSAGE): Answer => err('protocol', message, { server_protocol: 2 })

export type Request = {
  /** `<call>` of `/v1/<call>`; '' when the path is not fleetd's. */
  call: string
  url: string
  method: string | undefined
  socketPath: string | undefined
  /** The parsed JSON body; undefined when it did not parse. */
  body: Record<string, unknown> | undefined
  /** The HTTP status the fake answered; 0 for a `down` answer (the fetch was refused). */
  status: number
}

export type AttachReply = {
  attachment: string
  project: string | null
  project_target: string | null
  protocol: number
  poll_interval_ms: number
}

export type FakeFleetd = {
  requests: Request[]
  /** The requests of one call, in order. */
  of: (call: string) => Request[]
  /** Sets a call's standing answer. */
  answer: (call: string, a: Answer) => void
  /** Queues one-time answers for a call, used before the standing one. */
  queue: (call: string, ...as: Answer[]) => void
  /** Makes every call refuse (down) or answer again (up). */
  setDown: (isDown: boolean) => void
  /** The attachment ids handed out so far, in order. */
  attachments: string[]
  /** The ids fleetd holds live now (attach adds, detach removes). */
  live: Set<string>
  /**
   * Queues a digest wake; it is in every default poll_wakes reply until acked. The id defaults to
   * one above every wake id so far; give one to stand for a wake fleetd made earlier (a lower id
   * rerouted here, F1 rule 2). Returns the id.
   */
  pushWake: (text: string, opts?: { id?: number; roots?: number[] }) => number
  /** Queues a fast-forward request; it is in every default reply until an ff_done reports it. */
  pushFf: (r: Omit<FfRequest, 'id'> & { id?: number }) => number
  /** Wake ids acked, each once, in the order the acks landed. */
  acked: number[]
  /** The ids of the wakes still unacked, ascending. */
  unacked: () => number[]
  /** ff_done entries applied, in order (a repeat for a reported id is ignored). */
  ffDone: FfDone[]
}

const POLL_INTERVAL_MS = 5_000

/**
 * Registers the fake. By default: attach hands out `att-1`, `att-2`, ... with `reply`'s other
 * fields; poll_wakes answers as F1 does (above), `{ wakes: [] }` while nothing is pushed; detach
 * `{}`; any other built call `{}`. Ids in
 * `live` at the start stand for attachments fleetd already holds (a reload's).
 */
export function fakeFleetd(on: On, reply: Partial<Omit<AttachReply, 'attachment'>> = {}, live: Iterable<string> = []): FakeFleetd {
  const liveIds = new Set<string>(live)
  const requests: Request[] = []
  const standing = new Map<string, Answer>()
  const queued = new Map<string, Answer[]>()
  const attachments: string[] = []
  let isDown = false
  const wakes = new Map<number, DigestWake>()      // unacked
  const ffs = new Map<number, FfRequest>()         // not yet reported
  const acked: number[] = []
  const ackedSet = new Set<number>()
  const ffDone: FfDone[] = []
  let wakeSeq = 0
  let ffSeq = 0

  /** F1's poll: a strict body, then ack and ff_done, then the unacked wakes and pending requests. */
  const pollAnswer = (rest: Record<string, unknown>): Answer => {
    const why = pollWakesBodyError(rest)
    if (why !== null) return err('bad_request', why)
    for (const id of (rest.ack as number[] | undefined) ?? []) {
      if (wakes.delete(id) && !ackedSet.has(id)) { ackedSet.add(id); acked.push(id) }
    }
    for (const d of (rest.ff_done as FfDone[] | undefined) ?? []) {
      if (ffs.delete(d.id)) ffDone.push({ ...d })
    }
    const data: { wakes: DigestWake[]; ff_requests?: FfRequest[] } = {
      wakes: [...wakes.values()].sort((a, b) => a.id - b.id).map(w => ({ ...w, roots: [...w.roots] })),
    }
    if (ffs.size > 0) data.ff_requests = [...ffs.values()].sort((a, b) => a.id - b.id).map(f => ({ ...f }))
    return ok(data)
  }

  const attachAnswer = (): Answer => {
    const id = `att-${attachments.length + 1}`
    attachments.push(id)
    liveIds.add(id)
    return ok({ attachment: id, project: null, project_target: null, protocol: 2, poll_interval_ms: POLL_INTERVAL_MS, ...reply })
  }

  on('http.fetch', ($, e) => {
    let call = ''
    try {
      const m = /^\/v1\/([^/?#]+)$/.exec(new URL(e.url).pathname)
      call = m?.[1] ?? ''
    } catch { /* not a URL */ }
    let body: Record<string, unknown> | undefined
    try {
      const parsed: unknown = JSON.parse(e.init?.body ?? '')
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
    } catch { /* not JSON */ }
    const request: Request = { call, url: e.url, method: e.init?.method, socketPath: e.init?.socketPath, body, status: 0 }
    requests.push(request)

    let a: Answer | undefined
    if (isDown) a = down()
    else {
      const q = queued.get(call)
      a = q && q.length > 0 ? q.shift() : standing.get(call)
      if (a === undefined) {
        const known = (BUILT_CALLS as readonly string[]).includes(call) || Object.hasOwn(LATER_CALLS, call)
        const envelope = body?.attachment
        if (call === '') a = raw(404, JSON.stringify({ ok: false, error: { code: 'not_found', message: 'not found: calls are POST /v1/<call>' } }))
        else if (!known) a = err('not_found', 'no such call')
        else if (call !== 'attach' && (typeof envelope !== 'string' || !liveIds.has(envelope))) a = reattach()
        else if (Object.hasOwn(LATER_CALLS, call)) a = err('not_implemented', `${call} is not implemented yet (build step ${LATER_CALLS[call]})`)
        else if (call === 'attach') a = attachAnswer()
        else if (call === 'detach') { liveIds.delete(envelope as string); a = ok({}) }
        else if (call === 'poll_wakes') {
          const { attachment: _envelope, ...rest } = body ?? {}
          a = pollAnswer(rest)
        } else a = ok({})
      } else if (call === 'attach' && a.kind === 'ok') {
        const d = a.data as { attachment?: unknown }
        if (typeof d?.attachment === 'string') { attachments.push(d.attachment); liveIds.add(d.attachment) }
      } else if (call === 'detach' && a.kind === 'ok' && typeof body?.attachment === 'string') {
        liveIds.delete(body.attachment)
      }
    }

    const json: Record<string, string> = { 'content-type': 'application/json' }
    const http = (status: number, text: string, headers: Record<string, string> = {}) => {
      request.status = status
      return { value: { status, ok: status >= 200 && status < 300, headers, text } }
    }
    switch (a.kind) {
      case 'down':
        return { deny: a.reason ?? 'connect ECONNREFUSED' }
      case 'raw':
        return http(a.status, a.text)
      case 'ok':
        return http(200, JSON.stringify({ ok: true, data: a.data ?? null }), json)
      case 'err':
        return http(STATUS[a.code], JSON.stringify({ ok: false, error: { code: a.code, message: a.message, ...(a.extra ?? {}) } }), json)
    }
  })

  return {
    requests,
    of: call => requests.filter(r => r.call === call),
    answer: (call, a) => { standing.set(call, a) },
    queue: (call, ...as) => { queued.set(call, [...(queued.get(call) ?? []), ...as]) },
    setDown: v => { isDown = v },
    attachments,
    live: liveIds,
    pushWake: (text, opts = {}) => {
      const id = opts.id ?? wakeSeq + 1
      wakeSeq = Math.max(wakeSeq, id)
      wakes.set(id, { id, kind: 'digest', text, roots: [...(opts.roots ?? [id * 10])] })
      return id
    },
    pushFf: r => {
      const id = r.id ?? ffSeq + 1
      ffSeq = Math.max(ffSeq, id)
      ffs.set(id, { id, project: r.project, target: r.target, head: r.head, checkout: r.checkout })
      return id
    },
    acked,
    unacked: () => [...wakes.keys()].sort((a, b) => a - b),
    ffDone,
  }
}

/**
 * The plugin's `$.state`, answered beneath it (the test's `$` has no state): every write recorded,
 * and every `fleet.*` read answered from a moment, after the engine's rule that "every `get` of
 * one dispatch reads one moment, whatever is written meanwhile" (types/claude-code/index.d.ts,
 * `state.get`). A dispatch sees its own writes; another dispatch's writes stay hidden until the
 * next moment; a `$` captured across a clock tick (a timer's callback) reads fresh values, since
 * each tick is a dispatch of its own. A test hook cannot tell dispatches apart, so the test marks
 * where one starts with `commit()`: the moment becomes every write so far. attach.test.ts's world
 * commits before each event the test raises and before each one-second step of the clock (so a
 * timer tick reads what was written before it). Here a write lands in the moment at once (its own
 * dispatch sees it), which also shows it to a dispatch running alongside: the one approximation.
 * `seed` is what $.state holds at the start (what a hot reload finds, since $.state outlives the
 * module). Writes go to the kit's own store beneath, and its answer (and version) stands.
 */
export type StateLog = {
  writes: { key: string; value: unknown }[]
  /** The last value written under `fleet.<key>`; undefined when never written. */
  last: (key: string) => unknown
  /** A dispatch starts: reads see every write so far. */
  commit: () => void
}

export function recordState(on: On, seed: Readonly<Record<string, unknown>> = {}): StateLog {
  const writes: { key: string; value: unknown }[] = []
  const current = new Map<string, { value: unknown; version: number }>()
  for (const [k, v] of Object.entries(seed)) current.set(k, { value: v, version: 0 })
  let moment = new Map(current)
  on('state.get', ($, e, next) => {
    const r = e as unknown as { plugin?: string; key: string }
    if (r.plugin !== undefined && r.plugin !== 'fleet') return next(e)
    return { value: moment.get(r.key) ?? { value: undefined, version: 0 } } as never
  })
  on('state.set', async ($, e, next) => {
    const w = e as unknown as { plugin?: string; key: string; value: unknown }
    const r = (await next(e) as { value: { isSet: boolean; version: number } }).value
    if ((w.plugin === undefined || w.plugin === 'fleet') && r.isSet) {
      writes.push({ key: w.key, value: w.value })
      const held = { value: w.value, version: r.version }
      current.set(w.key, held)
      moment.set(w.key, held)
    }
    return { value: r } as never
  })
  return {
    writes,
    last: key => {
      for (let i = writes.length - 1; i >= 0; i--) if (writes[i]!.key === key) return writes[i]!.value
      return undefined
    },
    commit: () => { moment = new Map(current) },
  }
}
