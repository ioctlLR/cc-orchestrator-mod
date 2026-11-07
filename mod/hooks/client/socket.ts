// The one way every client part (4b–4g) reaches fleetd: `POST /v1/<call>` over the socket named by
// userConfig.socket, fleetd's envelope (fleetd/src/socket/{server,protocol}.ts), and the protocol
// rules (DESIGN §2 chat sessions, §11 channel 1; STEP-4-PLAN §1, BUILD-STATUS's 4b rulings).
//
// call() never rejects. Its codes are fleetd's, passed through verbatim, plus three of the mod's
// own: `unconfigured` (no socket set), `unreachable` (the fetch was refused) and `bad_response`
// (an answer that is not fleetd's envelope). Every message is one line of plain text.
// failureText() is how a tool words a failed call for its `{ deny }` (G106): the message, then
// retryStance()'s words on whether calling again would help.
//
// The attachment lives in $.state (fleet.attachment), which outlives a hot reload. A dispatch reads
// $.state at one moment, so a re-attach made by another dispatch (a poll tick beside a tool call)
// is invisible to it: the module keeps the newest attachment it made per session id, and the one
// re-attach in flight per session id, so concurrent 410s share one attach and a late 410 retries
// with the newer id. Both are keyed by session id, so an attachment made under another id is never
// sent (K11); a reload starts them over and $.state answers again.
import type { EngineInterface, PluginState } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { receivesNotices } from './mode.ts'

export const PROTOCOL = 2   // 2026-11-05 (D-P8): attach carries no `kind`; must match fleetd's src/socket/protocol.ts
/** The shortest poll interval the mod keeps, whatever attach answers. */
export const MIN_POLL_MS = 1_000

const CONNECTION = { plugin: 'fleet', key: 'connection' } as const
const ATTACHMENT = { plugin: 'fleet', key: 'attachment' } as const

export type Connection = PluginState['fleet']['connection']
export type Attachment = NonNullable<PluginState['fleet']['attachment']>

export type CallOk<T> = { ok: true; data: T }
export type CallErr = { ok: false; code: string; message: string }
export type CallResult<T> = CallOk<T> | CallErr

/** The newest attachment this module made or reused, per session id. */
const newest = new Map<string, Attachment>()
/** The attach in flight, per session id: every 410 meanwhile waits on it. */
const attaching = new Map<string, Promise<CallResult<Attachment>>>()

/** Forgets what this module instance holds (a session start, which is also every reload). */
export function resetSocket(): void {
  newest.clear()
  attaching.clear()
}

/** Records an attachment found live in $.state (a reload reusing it). */
export function rememberAttachment(a: Attachment): void {
  newest.set(a.sessionId, a)
}

/** The newest attachment this module holds for a session id. */
export function attachmentOf(sessionId: string): Attachment | undefined {
  return newest.get(sessionId)
}

/** The message for an empty socket setting (G64). */
export const UNCONFIGURED_MESSAGE = "fleet: no fleetd socket is set; set the fleet mod's `socket` setting to fleetd's socket path"

const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()

/**
 * Whether calling again would help, in the mod's own words, by a failure's code (G106): a retry
 * may help when fleetd was not reached or failed in itself; otherwise not until something changes.
 * No digits and none of orchestrator mode's wording (tools.test.ts W1, W2, T8).
 */
export function retryStance(code: string): string {
  switch (code) {
    case 'unreachable': return 'retrying may help once fleetd is reachable again'
    case 'internal':
    case 'bad_response':
    case 'reattach': return 'retrying may help'
    case 'unconfigured': return 'retrying will not help until the socket setting is set'
    case 'protocol': return 'retrying will not help until the fleet mod or fleetd is updated'
    default: return 'retrying the same call will not help until that changes'
  }
}

/** A reason and a retry stance as one text: the reason exactly as given, then the stance. */
export function withStance(reason: string, stance: string): string {
  return /[.!?]$/.test(reason)
    ? `${reason} ${stance.charAt(0).toUpperCase()}${stance.slice(1)}.`
    : `${reason}; ${stance}.`
}

/** A failed call's text for a tool's `{ deny }` (G106): call()'s message as it stands, then the stance. */
export function failureText(r: { code: string; message: string }): string {
  return withStance(r.message, retryStance(r.code))
}

function unreachable(socket: string, reason: unknown): CallErr {
  // The engine's wording of a refused fetch names `$.http.fetch`; keep only its errno, if any.
  const text = reason instanceof Error ? reason.message : String(reason)
  const errno = /\b(E[A-Z]{2,})\b/.exec(text)?.[1]
  return { ok: false, code: 'unreachable', message: `fleet: fleetd is not reachable at ${socket}${errno ? ` (${errno})` : ''}` }
}

function badResponse(name: string, status: number, why: string): CallErr {
  return { ok: false, code: 'bad_response', message: `fleetd's answer to ${name} (HTTP ${status}) is not its envelope: ${why}` }
}

/** One request and its envelope; no state, no retry. */
async function send<T>(
  $: EngineInterface, options: FleetOptions, name: string, body: Record<string, unknown>,
): Promise<CallResult<T>> {
  let res: { status: number; text: string }
  try {
    res = await $.http.fetch(`http://fleetd/v1/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      socketPath: options.socket,
    })
  } catch (err) {
    return unreachable(options.socket, err)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(res.text)
  } catch {
    return badResponse(name, res.status, res.text === '' ? 'an empty body' : 'not JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return badResponse(name, res.status, 'not a JSON object')
  const env = parsed as { ok?: unknown; data?: unknown; error?: unknown }
  if (env.ok === true) return { ok: true, data: (env.data ?? null) as T }
  if (env.ok !== false) return badResponse(name, res.status, 'no ok field')
  const e = env.error as { code?: unknown; message?: unknown } | null | undefined
  if (e === null || typeof e !== 'object' || typeof e.code !== 'string' || e.code === '') {
    return badResponse(name, res.status, 'an error with no code')
  }
  const message = typeof e.message === 'string' && e.message.trim() !== '' ? oneLine(e.message) : e.code
  return { ok: false, code: e.code, message }
}

/** The attach body: this session's id and cwd, the protocol, the account when set (G62). */
async function attachBody($: EngineInterface, options: FleetOptions, sessionId: string): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    session_id: sessionId,
    cwd: await $.session.cwd(),
  }
  if (options.account !== '') body.account = options.account
  body.protocol = PROTOCOL
  body.notices = receivesNotices()   // 4b: only such chats get digests (and the creating chat its own pipelines')
  return body
}

type AttachReply = { attachment: string; project: string | null; project_target: string | null; poll_interval_ms: number }

function isAttachReply(d: unknown): d is AttachReply {
  if (d === null || typeof d !== 'object') return false
  const r = d as Record<string, unknown>
  const nullableString = (v: unknown) => v === undefined || v === null || typeof v === 'string'
  return typeof r.attachment === 'string' && r.attachment !== ''
    && typeof r.poll_interval_ms === 'number' && Number.isFinite(r.poll_interval_ms) && r.poll_interval_ms > 0
    && nullableString(r.project) && nullableString(r.project_target)
}

/** One attach under `sessionId`; the new attachment written to $.state and kept as the newest. */
async function attachOnce($: EngineInterface, options: FleetOptions, sessionId: string): Promise<CallResult<Attachment>> {
  const r = await send<unknown>($, options, 'attach', await attachBody($, options, sessionId))
  if (!r.ok) return r
  if (!isAttachReply(r.data)) return badResponse('attach', 200, 'no attachment or poll interval in the reply')
  const a: Attachment = {
    id: r.data.attachment,
    sessionId,
    project: r.data.project ?? null,
    target: r.data.project_target ?? null,
    pollIntervalMs: Math.max(MIN_POLL_MS, r.data.poll_interval_ms),
  }
  newest.set(sessionId, a)
  await $.state.set(ATTACHMENT, a)
  return { ok: true, data: a }
}

/** The attach for a session id, shared with any already in flight for it (K10). */
function attachShared($: EngineInterface, options: FleetOptions, sessionId: string): Promise<CallResult<Attachment>> {
  const inFlight = attaching.get(sessionId)
  if (inFlight) return inFlight
  const p = attachOnce($, options, sessionId).finally(() => { attaching.delete(sessionId) })
  attaching.set(sessionId, p)
  return p
}

/** Forgets a session's attachment, here and in $.state. */
async function dropAttachment($: EngineInterface, sessionId: string, seen: Attachment | null): Promise<void> {
  newest.delete(sessionId)
  if (seen !== null && seen.sessionId === sessionId) await $.state.set(ATTACHMENT, null)
}

/** Writes the connection fleetd's answer shows, and the status line with it, when it changed. */
async function settleConnection($: EngineInterface, seen: Connection | undefined, r: CallResult<unknown>): Promise<void> {
  let next: Connection | undefined
  if (r.ok) next = { state: 'ok' }
  else if (r.code === 'unreachable') next = { state: 'down', message: r.message }
  else if (r.code === 'protocol') next = { state: 'protocol', message: r.message }
  else if (r.code === 'unconfigured') next = { state: 'unconfigured', message: r.message }
  else if (r.code !== 'bad_response') next = { state: 'ok' }   // fleetd answered, with a refusal
  if (next === undefined) return
  if (seen !== undefined && seen.state === next.state && seen.message === next.message) return
  await $.state.set(CONNECTION, next)
  $.ui.status(next.state === 'ok' ? undefined : next.message)
}

/** Writes the connection and its status line whatever the moment shows (session start). */
export async function setConnection($: EngineInterface, c: Connection): Promise<void> {
  await $.state.set(CONNECTION, c)
  $.ui.status(c.state === 'ok' ? undefined : c.message)
}

/** The connection and the attachment this dispatch's moment shows. */
export async function readFleetState($: EngineInterface): Promise<{ connection: Connection | undefined; attachment: Attachment | null }> {
  const connection = (await $.state.get(CONNECTION)).value
  const attachment = (await $.state.get(ATTACHMENT)).value ?? null
  return { connection, attachment }
}

/**
 * The attachment call() would send for this session: the newest this module made for its id, else
 * $.state's when it is this session's. A re-attach made by another dispatch shows here, not in
 * this dispatch's $.state (G139).
 */
export async function liveAttachment($: EngineInterface): Promise<Attachment | null> {
  const sessionId = await $.session.id()
  const { attachment } = await readFleetState($)
  return newest.get(sessionId) ?? (attachment?.sessionId === sessionId ? attachment : null)
}

/**
 * Attaches this session (session start, a new session id at turn.start, the retry while down):
 * one attach, shared with a re-attach in flight; the attachment and the connection written.
 */
export async function attachSession($: EngineInterface, options: FleetOptions): Promise<CallResult<Attachment>> {
  if (options.socket === '') return { ok: false, code: 'unconfigured', message: UNCONFIGURED_MESSAGE }
  const seen = (await $.state.get(CONNECTION)).value
  const r = await attachShared($, options, await $.session.id())
  await settleConnection($, seen, r)
  return r
}

/**
 * Detaches the attachment of `sessionId` (session.end; the id may no longer be $.session.id()).
 * No re-attach on a 410: there is nothing left to detach. The attachment is cleared either way.
 */
export async function detachSession($: EngineInterface, options: FleetOptions, sessionId: string): Promise<CallResult<unknown>> {
  if (options.socket === '') return { ok: false, code: 'unconfigured', message: UNCONFIGURED_MESSAGE }
  const { connection, attachment } = await readFleetState($)
  const id = newest.get(sessionId)?.id ?? (attachment?.sessionId === sessionId ? attachment.id : undefined)
  newest.delete(sessionId)
  let r: CallResult<unknown>
  if (id === undefined) r = { ok: true, data: null }
  else if (connection?.state === 'protocol') r = { ok: false, code: 'protocol', message: connection.message ?? 'fleetd refused this client' }
  else {
    r = await send<unknown>($, options, 'detach', { attachment: id })
    await settleConnection($, connection, r)
  }
  if (attachment !== null) await $.state.set(ATTACHMENT, null)
  return r
}

/**
 * Calls fleetd: `POST /v1/<name>` with `body` plus the live attachment (none for attach). A 410
 * re-attaches once (shared with any re-attach in flight) and retries once with the new id; a 426
 * stops every call but attach until a reload. Never rejects.
 */
export async function call<T = unknown>(
  $: EngineInterface, options: FleetOptions, name: string, body: Record<string, unknown> = {},
): Promise<CallResult<T>> {
  try {
    return await callInner<T>($, options, name, body)
  } catch {
    // A `$` call refused under us (a state write as the session ends): plain text, never a throw.
    return { ok: false, code: 'internal', message: `fleet: the call to ${name} could not complete in the mod` }
  }
}

async function callInner<T>(
  $: EngineInterface, options: FleetOptions, name: string, body: Record<string, unknown>,
): Promise<CallResult<T>> {
  if (options.socket === '') return { ok: false, code: 'unconfigured', message: UNCONFIGURED_MESSAGE }
  const { connection, attachment } = await readFleetState($)

  if (name === 'attach') {
    const r = await send<T>($, options, name, body)
    await settleConnection($, connection, r)
    return r
  }
  if (connection?.state === 'protocol') {
    return { ok: false, code: 'protocol', message: connection.message ?? 'fleetd refused this client: update the fleet mod or fleetd' }
  }

  const sessionId = await $.session.id()
  let id = newest.get(sessionId)?.id ?? (attachment?.sessionId === sessionId ? attachment.id : undefined)
  let r: CallResult<T>

  if (id === undefined) {
    // No attachment for this session yet (the attach at start failed): attach, then one call.
    const a = await attachShared($, options, sessionId)
    if (!a.ok) {
      await settleConnection($, connection, a)
      return a
    }
    id = a.data.id
    r = await send<T>($, options, name, { ...body, attachment: id })
  } else {
    r = await send<T>($, options, name, { ...body, attachment: id })
    if (!r.ok && r.code === 'reattach' && name !== 'detach') {
      // A late 410: a newer attachment was made while this call was out. Else (re-)attach, shared.
      const held = newest.get(sessionId)
      let next: CallResult<Attachment>
      if (held !== undefined && held.id !== id && !attaching.has(sessionId)) next = { ok: true, data: held }
      else next = await attachShared($, options, sessionId)
      if (!next.ok) {
        // fleetd said the old id is dead (410) and refused a new one: drop it, so nothing polls it.
        if (next.code !== 'unreachable' && next.code !== 'protocol') await dropAttachment($, sessionId, attachment)
        await settleConnection($, connection, next)
        return next
      }
      r = await send<T>($, options, name, { ...body, attachment: next.data.id })
    }
  }
  await settleConnection($, connection, r)
  return r
}
