// The attachment's lifecycle (DESIGN §2 chat sessions, §11 channel 1; STEP-4-PLAN 4b): attach at
// session start, re-attach when turn.start finds a new session id (/clear fires session.end{clear}
// and no session.start), detach at session.end, and the poll timer, the liveness signal, at the
// attach reply's poll_interval_ms. A hot reload reuses a live attachment of the same session id.
//
// Timers are module variables: a reload drops the old environment's timers and runs session.start
// again, which starts them over. The timer callbacks run on the `$` of the dispatch that made them;
// each tick is a dispatch of its own and reads $.state fresh.
//
// A tool that needs an attachment before its call (fleet_assign, G147) attaches through
// attachForTool, which is establish itself: the same attach, then polling started and the retry
// timer cleared, or on a failure what establish does there, exactly as at start or on a retry tick.
import type { EngineInterface, On, Timer } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import {
  attachSession, attachmentOf, call, detachSession, readFleetState, rememberAttachment, resetSocket,
  setConnection, UNCONFIGURED_MESSAGE, type Attachment, type CallResult,
} from './socket.ts'
import { wakesBody, wakesOnReply } from './wakes.ts'
import { ffBody, ffOnReply } from './git.ts'

/** The retry while no attachment was ever made: fleetd down at start (D1: 1 s ≤ it ≤ 30 s). */
const RETRY_DOWN_MS = 5_000
/** The retry after fleetd answered attach with a refusal (a bad account, a 403). */
const RETRY_REFUSED_MS = 30_000

let pollTimer: Timer | undefined
let pollMs = 0
let polling = false
/** An establish (attach, then a timer) is out: a retry tick does not start another. */
let establishing = false
let retryTimer: Timer | undefined
let retryMs = 0
/**
 * Bumped by every stopAll (session start, a 426 stop, session.end): work begun under an older
 * generation (an attach in flight at session.end) starts no timer, and an attachment it made late
 * is detached.
 */
let generation = 0

function stopPolling(): void {
  pollTimer?.cancel()
  pollTimer = undefined
  pollMs = 0
}

function stopRetry(): void {
  retryTimer?.cancel()
  retryTimer = undefined
  retryMs = 0
}

function stopAll(): void {
  generation++
  stopPolling()
  stopRetry()
}

function startPolling($: EngineInterface, options: FleetOptions, ms: number, gen: number): void {
  if (gen !== generation) return
  stopRetry()
  if (pollTimer !== undefined && pollMs === ms) return
  stopPolling()
  pollMs = ms
  pollTimer = $.clock.every(ms, () => { void pollTick($, options) })
}

function startRetry($: EngineInterface, options: FleetOptions, ms: number, gen: number): void {
  if (gen !== generation) return
  if (pollTimer !== undefined) return
  if (retryTimer !== undefined && retryMs === ms) return
  stopRetry()
  retryMs = ms
  retryTimer = $.clock.every(ms, () => { void retryTick($, options) })
}

/** fleetd answered attach with a refusal (a bad account, a 403): say so, and try again slowly. */
function showRefusal($: EngineInterface, options: FleetOptions, message: string, gen: number): void {
  if (gen !== generation) return
  $.ui.status(`fleet: fleetd refused to attach this session: ${message}`)
  startRetry($, options, RETRY_REFUSED_MS, gen)
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * One poll: poll_wakes carries the attachment and each part's body (wakes.ts's `ack`, git.ts's
 * `ff_done`; G115), and a good reply goes to each part; call() re-attaches on a 410 (R1) and
 * retries with the same body.
 */
async function pollTick($: EngineInterface, options: FleetOptions): Promise<void> {
  if (polling) return
  polling = true
  const gen = generation
  try {
    const sessionId = await $.session.id()
    const r = await call($, options, 'poll_wakes', { ...wakesBody($), ...ffBody($) })
    if (gen !== generation) return
    if (r.ok && isRecord(r.data)) {
      try {
        await wakesOnReply($, options, r.data)
      } catch { /* a part's failure never stops the poll */ }
      try {
        await ffOnReply($, options, r.data)
      } catch { /* a part's failure never stops the poll */ }
    }
    if (!r.ok && r.code === 'protocol') { stopAll(); return }
    const a = attachmentOf(sessionId)
    if (a === undefined) {
      // The 410's re-attach was refused and the attachment dropped: stop polling a dead id.
      if (!r.ok) { stopPolling(); showRefusal($, options, r.message, gen) }
      return
    }
    // A re-attach may have brought another interval.
    if (pollTimer !== undefined && a.pollIntervalMs !== pollMs) startPolling($, options, a.pollIntervalMs, gen)
  } catch {
    // call() never rejects; a refused $.session.id() as the session ends leaves the timer as it is
  } finally {
    polling = false
  }
}

async function retryTick($: EngineInterface, options: FleetOptions): Promise<void> {
  if (pollTimer !== undefined) { stopRetry(); return }
  if (establishing) return
  try {
    await establish($, options, generation)
  } catch { /* the next tick tries again */ }
}

/** Attaches this session and starts the poll timer, or the retry while it cannot; the attach's result. */
async function establish($: EngineInterface, options: FleetOptions, gen: number): Promise<CallResult<Attachment>> {
  establishing = true
  let r: Awaited<ReturnType<typeof attachSession>>
  try {
    r = await attachSession($, options)
  } finally {
    establishing = false
  }
  if (gen !== generation) {
    // The session ended (or the client stopped) while this attach was out: undo a late attachment.
    if (r.ok) {
      await detachSession($, options, r.data.sessionId)
      return { ok: false, code: 'internal', message: 'fleet: the session ended while it attached' }
    }
    return r
  }
  if (r.ok) {
    $.ui.status(undefined)   // a refusal line (perhaps from before a reload) does not outlive an attach
    startPolling($, options, r.data.pollIntervalMs, gen)
    return r
  }
  if (r.code === 'protocol' || r.code === 'unconfigured') { stopAll(); return r }
  if (r.code === 'unreachable') { startRetry($, options, RETRY_DOWN_MS, gen); return r }
  showRefusal($, options, r.message, gen)
  return r
}

/**
 * A tool's attach when nothing is attached for this session (fleet_assign, G147): establish's
 * attach, so a success is remembered, polled and ends the retry, and a failure does what establish does (the retry kept, or
 * sped up when unreachable, or everything stopped on a 426 or with no socket).
 */
export async function attachForTool($: EngineInterface, options: FleetOptions): Promise<CallResult<Attachment>> {
  return establish($, options, generation)
}

/** Session start (and every hot reload): reuse a live attachment of this session id, else attach. */
export async function startAttachment($: EngineInterface, options: FleetOptions): Promise<void> {
  stopAll()
  resetSocket()
  const gen = generation
  if (options.socket === '') {
    await setConnection($, { state: 'unconfigured', message: UNCONFIGURED_MESSAGE })
    return
  }
  const sessionId = await $.session.id()
  const { connection, attachment } = await readFleetState($)
  // A reload clears a 426 stop: it attaches afresh rather than reuse what the stop left.
  if (connection?.state !== 'protocol' && attachment !== null && attachment.sessionId === sessionId) {
    rememberAttachment(attachment)
    startPolling($, options, attachment.pollIntervalMs, gen)
    return
  }
  await establish($, options, gen)   // the caller's generation: a session.end during the reads above wins
}

/** Adds the lifecycle's hooks: turn.start re-attaches on a new session id; session.end detaches. */
export function registerAttach(on: On, options: FleetOptions): void {
  if (options.socket === '') return

  on('turn.start', async ($, e, next) => {
    const gen = generation
    try {
      const { connection, attachment } = await readFleetState($)
      if (connection?.state !== 'protocol') {
        const sessionId = await $.session.id()
        const held = attachmentOf(sessionId) ?? (attachment?.sessionId === sessionId ? attachment : undefined)
        if (held === undefined) {
          if (retryTimer === undefined) {
            stopPolling()
            await establish($, options, gen)
          }
        } else if (pollTimer === undefined && retryTimer === undefined) {
          // Attached under this id by a call made before this turn (a command after /clear): poll it.
          rememberAttachment(held)
          startPolling($, options, held.pollIntervalMs, generation)
        }
      }
    } catch { /* never in the way of the turn */ }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    stopAll()
    try {
      await detachSession($, options, e.sessionId)
    } catch { /* never in the way of the end */ }
    return next(e)
  })
}
