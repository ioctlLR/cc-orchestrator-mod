// Wakes, digests and compaction (DESIGN §0, §2 chat sessions, §7; STEP-4-PLAN 4e; G67, G72, G87,
// G88, G100, G102, G114–G117, G142). The poll is attach.ts's: it merges wakesBody($) into
// poll_wakes' body and, on a good reply only, awaits wakesOnReply($, options, data) (G115).
//
// Delivery is at least once: the digest wakes of a reply become one $.prompt.submit turn (L1's
// text); once the submit resolves (the turn entered) their ids join `submitted`, which every poll
// carries as `ack` until a poll carrying them is answered 200. fleetd resends every unacked wake
// poll after poll, so a wake that is submitted (or in the submit still out) is never submitted
// again; the memory is a set, not a high-water mark (G114: a rerouted wake may have a lower id).
// One submit is out at a time, never awaited, so the poll keeps its interval while a turn runs.
// A draft in the prompt box changes nothing (G142, replacing G66's deferral): the turn starts at
// once and the draft stays in the box, unsent and untouched (SPIKE §9); the box is never read or
// filled here. `deferred` in fleet.wakes is always 0 (nothing is held back).
//
// Module variables start over on a hot reload; `submitted` outlives it in $.state (fleet.wakes)
// and is read back at the first good reply, so a reload's wakes are acked within two polls.
import type { EngineInterface, On, PluginState } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { formatDigestTurn, type Wake } from '../lib/digest.ts'
import { call } from './socket.ts'
import { receivesNotices } from './mode.ts'

/** What every main-conversation compaction is told to keep (DESIGN §7 "Chat compaction"). */
export const COMPACT_INSTRUCTIONS =
  'Keep the fleet\'s facts: every open fleet task id with what it is for and its state, every pending ask '
  + '(needs-input or needs-approval) with its task id, and the projects this chat works on with their targets.'

const WAKES = { plugin: 'fleet', key: 'wakes' } as const
const STATUS = { plugin: 'fleet', key: 'status' } as const

type FleetWakes = PluginState['fleet']['wakes']

/** Delivered (the submit resolved), not yet acked by a 200. Mirrors $.state fleet.wakes.submitted. */
const submitted = new Set<number>()
/** The ids of the one submit still out; undefined when none is. */
let inFlight: Set<number> | undefined
/** The ids the last poll body carried as `ack`. */
let carried: number[] = []
/** Whether $.state's `submitted` (a reload's) has been read into `submitted`. */
let hydrated = false

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

/** The digest wakes of a reply; anything else (ff requests ride beside them, G88) is skipped. */
function digestsOf(data: Record<string, unknown>): Wake[] {
  const out: Wake[] = []
  if (!Array.isArray(data.wakes)) return out
  for (const w of data.wakes as unknown[]) {
    if (!isRecord(w) || !isId(w.id) || w.kind !== 'digest' || typeof w.text !== 'string') continue
    const roots = Array.isArray(w.roots) ? (w.roots as unknown[]).filter(isId) : []
    out.push({ id: w.id, kind: 'digest', text: w.text, roots })
  }
  return out
}

async function writeWakes($: EngineInterface): Promise<void> {
  // `deferred` stays in the shape (mod/types) but nothing is held back since G142.
  const v: FleetWakes = { submitted: [...submitted].sort((a, b) => a - b), deferred: 0 }
  await $.state.set(WAKES, v)
}

/**
 * The poll body's part: `notices` (4b: whether this chat receives fleet notices now, so a toggle counts from the next
 * poll), and `{ ack }` with every delivered, unacked id when there is one.
 */
export function wakesBody(_$: EngineInterface): Record<string, unknown> {
  carried = [...submitted].sort((a, b) => a - b)
  return carried.length > 0 ? { notices: receivesNotices(), ack: carried } : { notices: receivesNotices() }
}

/** The submit resolved or failed: a turn that entered is acked from the next poll on (G67). */
async function settleSubmit($: EngineInterface, ids: Set<number>, entered: boolean): Promise<void> {
  if (inFlight !== ids) return
  inFlight = undefined
  if (!entered) return   // dropped: nothing entered, fleetd resends it and a later poll submits it
  for (const id of ids) submitted.add(id)
  await writeWakes($)
}

async function submitDigest($: EngineInterface, text: string, ids: Set<number>): Promise<void> {
  let entered = false
  try {
    const r = await $.prompt.submit({ text })
    entered = r.drop === undefined
  } catch { /* refused: as a drop */ }
  try {
    await settleSubmit($, ids, entered)
  } catch { /* a state write refused as the session ends; the ids are held in the module */ }
}

/**
 * A good poll reply: the acks it answered are done; its digest wakes not yet delivered become one
 * turn, unless a submit is still out (a draft in the box does not hold it, G142). Returns promptly:
 * the submit is started, never awaited.
 */
export async function wakesOnReply($: EngineInterface, options: FleetOptions, data: Record<string, unknown>): Promise<void> {
  if (!hydrated) {
    // A failed read throws out (attach's poll catches it) and is retried on the next reply, so a
    // reload's submitted ids are never skipped.
    const held = (await $.state.get(WAKES)).value
    for (const id of held?.submitted ?? []) if (isId(id)) submitted.add(id)
    hydrated = true
  }
  const acked = carried
  carried = []
  if (acked.length > 0) {
    for (const id of acked) submitted.delete(id)
    await writeWakes($)
  }
  if (inFlight !== undefined) return
  const done = new Set(acked)
  const candidates = digestsOf(data).filter(w => !submitted.has(w.id) && !done.has(w.id))
  if (candidates.length === 0) return
  const turn = formatDigestTurn(candidates)
  if (turn === null) return
  const ids = new Set(turn.delivered)
  inFlight = ids
  void submitDigest($, turn.text, ids)
}

type StatusReply = { running?: unknown; queued?: unknown; asks_pending?: unknown; unseen?: unknown }

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** After a compaction installed its summary: a fresh `status`, written and told as one turn (G72). */
async function summarizeAfterCompaction($: EngineInterface, options: FleetOptions): Promise<void> {
  try {
    const r = await call<StatusReply>($, options, 'status')
    if (!r.ok || !isRecord(r.data)) return
    const d = r.data as StatusReply
    // fleetd's status has no unseen count yet (G101, G116): 0 until it does.
    const status = { running: count(d.running), queued: count(d.queued), asks: count(d.asks_pending), unseen: count(d.unseen) }
    await $.state.set(STATUS, status)
    const asks = `${status.asks === 1 ? '1 permission ask' : `${status.asks} permission asks`} pending (approved in the fleet web app's inbox, not with fleet_answer)`
    void $.prompt.submit({
      text: `fleetd: after the compaction, the fleet has ${status.running} running, ${status.queued} queued, ${asks}; `
        + 'fleet_status and fleet_unseen give the details.',
    }).catch(() => undefined)
  } catch { /* never in the way: the summary is a convenience */ }
}

/** Adds the session.compact hook: the fleet's facts kept, and a fresh summary after (DESIGN §7). */
export function registerWakes(on: On, options: FleetOptions): void {
  if (options.socket === '') return

  on('session.compact', async ($, e, next) => {
    // A subagent's transcript is not the chat's (G117).
    if (e.agentId !== undefined) return next(e)
    const instructions = e.instructions !== undefined && e.instructions.trim() !== ''
      ? `${e.instructions}\n\n${COMPACT_INSTRUCTIONS}`
      : COMPACT_INSTRUCTIONS
    const r = await next({ ...e, instructions })
    // A precompute installs nothing; a skip compacted nothing. The summary is a fleet notice (4b): only for a chat that
    // receives them (DESIGN §9), so an ordinary session gets no fleet turn and no ask count.
    if (e.trigger !== 'precompute' && r.messages !== undefined && receivesNotices()) {
      void summarizeAfterCompaction($, options)
    }
    return r
  })
}
