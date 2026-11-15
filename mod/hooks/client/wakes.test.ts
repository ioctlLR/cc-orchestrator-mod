// 4e (STEP-4-PLAN §3): wakes, digests and compaction, driven through the engine: the poll timer
// (4b's, attach.ts) carries this part's `ack` in poll_wakes' body; the digest wakes of a good reply
// become one $.prompt.submit turn (L1's formatDigestTurn); their ids are acked once the submit
// resolves; a draft in the prompt box changes nothing (G142: the turn starts at once and the draft
// stays as typed); session.compact keeps the fleet's facts and a fresh status summary follows the
// compaction. fleetd is the fake in ./fixtures/fake-fleetd.ts,
// whose poll_wakes is F1's (fleetd/src/socket/handlers/wakes.ts, src/wakes/queue.ts): a strict body
// (a copy of the schema, checked against fleetd's by test/mod-lib/fake-fleetd-sync.test.ts), acks
// applied first, every unacked wake resent poll after poll, `ff_requests` beside the wakes (G88).
//
// Sources: DESIGN §0 (a wake is one digest turn), §2 chat sessions (wakes are pulled), §7 ("Chat
// gets one batched digest turn via $.prompt.submit per wake"; "Chat compaction": instructions to
// keep open task ids, pending asks and the project list, and a fresh fleet summary after it), §9
// ($.prompt.submit "would put fleetd's words in
// the person's mouth"), §11 channel 1; STEP-4-PLAN §2.1, §3 4e; G66 (draft deferral, 30 min toast;
// overruled by the owner's G142 ruling, 2026-10-23: "Send digests at once, even over a draft (the
// draft is never touched)", resting on SPIKE §9: a submit over a draft starts its turn at once and
// leaves the draft in the box, unsent), G67 (at least once: ack after the submit resolves, no second delivery), G72 (summary turn after
// compaction), G87 (overflow waits, unacked, for the next turn), G88 (ff is not a wake), G100
// (a deferred wake is not kept for fleet_unseen), G103
// BUILD-STATUS "For 4e/4f (F1 review)";
// mod-seams.md seam 1 (poll parts, as amended) and seam 4 (L1's Wake retyped).
//
// THIS FILE FAILS TO LOAD until ./wakes.ts exists, and its delivery tests fail until attach.ts's
// poll calls wakesBody/wakesOnReply and registerClient calls registerWakes (the wiring). `tsc -p
// mod` also fails on WAKE_IS_DIGEST_ONLY below until mod/hooks/lib/digest.ts drops Wake's `ff` variant (G88), and the
// implementer must update mod/types/index.d.ts and register.test.ts:215 (which seeds `lastDelivered`)
// for the $.state change below.
//
// Seams. mod-seams.md seam 1 as amended by the orchestrator (2026-10-20): `claude plugin validate`
// refuses `$` passed to anything but a function declared at the top of a file or imported by name
// (also checked here on 2.1.304: "$ itself is passed as an argument" for `part.body($)`, "not a
// function declared at the top of this file" for `const f = part.body; f($)`), so there is no
// PollPart array and no addPollPart. attach.ts's poll calls each part's top-level functions by name:
// it merges `wakesBody($)` (and 4f's `ffBody($)`) into poll_wakes' body beside the envelope and, on a
// good reply only, awaits `wakesOnReply($, options, data)` (and 4f's `ffOnReply`) with the reply's
// data. Validated and run that way in a scratch copy of the mod (outside the repo).
//   ./wakes.ts:
//     export function wakesBody($: EngineInterface): Record<string, unknown>   // `{ ack }`, or {} (sync)
//     export async function wakesOnReply($: EngineInterface, options: FleetOptions, data: Record<string, unknown>): Promise<void>
//       // reads data.wakes; returns promptly: it starts the submit and never awaits it (Q3)
//     export function registerWakes(on: On, options: FleetOptions): void      // the session.compact hook
//     (DEFER_TOAST_MS, G66's 30 min, is no longer part of the seam since G142: nothing here imports
//     it, so the implementer may delete it.)
//     export const COMPACT_INSTRUCTIONS: string                               // what session.compact adds (§7)
//   $.state (mod/types/index.d.ts; amends STEP-4-PLAN §2.1, whose `lastDelivered` is a high-water mark
//   that loses a rerouted wake, see Q7; proposed G114):
//     fleet.wakes: { submitted: number[]; deferred: number }
//       submitted: ids whose turn entered (submit resolved) and whose ack fleetd has not yet answered
//       200; deferred: G66's count of wakes a draft held back. Since G142 nothing is held back, so
//       it is 0 in every write (D2). The field stays only so mod/types and register.test.ts need
//       no change in this round; it is dead, and G149 proposes dropping it (the band of step 6
//       has nothing to show from it).
//     fleet.status: { running, queued, asks, unseen } written from `status` after a compaction.
//
// Pins:
//  B1  every poll body passes F1's strict schema (answered 200) and holds only `attachment`, `ack`
//      (this part) and `ff_done` (4f's); `ack` is absent, not [], when there is nothing to ack. Acks
//      ride poll_wakes; no other call carries them.
//  Q1  the digest wakes of a good poll reply → exactly one $.prompt.submit, text = L1's
//      formatDigestTurn(wakes).text (so `fleetd:`-prefixed, ascending id), framed as the plugin's
//      (origin { kind: 'plugin', name: 'fleet' }, never asUser: DESIGN §9).
//  Q2  once the submit resolves, the next poll carries `ack` = exactly the delivered ids; once a
//      poll carrying them is answered 200 they are not carried again, and never submitted again.
//  Q3  while a submit is out (not yet resolved: a turn is running), polls keep their interval (the
//      liveness signal), carry no ack for it, and submit nothing more: resends of its wakes are not
//      submitted again, and a newer wake waits for a later turn. One submit in flight at a time.
//  Q4  a submit answered `{ drop }` delivered nothing: no ack; the wake is submitted again later
//      (G67's "acks after $.prompt.submit resolves" read as "after the turn entered"; G114).
//  Q5  an ack is resent until a poll carrying it is answered 200: a refused fetch, a 500, or a 410
//      (whose retry carries it) leaves it pending; a resend of the wake meanwhile is not submitted.
//  Q6  a hot reload ($.state kept, module variables lost): a wake in wakes.submitted is not
//      submitted again, and is acked within two polls; a new wake beside it is delivered.
//  Q7  a wake with a lower id than one already delivered (rerouted here from a chat that ended, F1
//      queue rule 2) is delivered: the memory of delivered ids is a set, not a high-water mark.
//  Q8  G87: wakes over L1's cap: the newest wait unacked and come in later turns, oldest first,
//      each wake in exactly one turn; at most one submit per good poll reply.
//  Q9  $.state wakes.submitted holds the delivered ids from the submit's resolve until the ack's 200.
//  Q10 `ff_requests` (4f's, G88) are never submitted nor acked by this part; a reply key this part
//      does not know (5a's, G103) changes nothing.
//  Q11 a poll that is not answered well (a refused fetch, an error) delivers nothing.
//  A draft in the box (G142, the owner's ruling of 2026-10-23, replacing G66's deferral; SPIKE §9):
//  D1  with a draft in the box ($.prompt.read().text non-empty) a good reply's digest wakes are
//      submitted at that reply's poll, exactly as with an empty box: one submit, L1's text of the
//      wakes alone (no draft text in it), acked at the next poll. The draft is never touched: no
//      $.prompt.fill (the one call that writes the box) reaches the engine, and the box still
//      holds the draft afterwards.
//  D2  nothing is held back: every fleet.wakes write has `deferred` 0 or none, and no toast is raised
//      however long the draft sits (a draft held 35 min with news arriving through it).
//  D3  the one-submit-in-flight rule (Q3) holds over a draft as without one: while a submit is
//      out, a newer wake waits; once it resolves, the newer wake goes at the next poll though the
//      draft is still there.
//  Compaction (DESIGN §7; G72):
//  K1  a compaction of the main conversation (no agentId) is told COMPACT_INSTRUCTIONS, after the
//      person's own `/compact` text when there is one (appended, never replacing it).
//  K2  a subagent's compaction (agentId set) is passed on untouched, and nothing follows it
//      (its transcript is not the chat's; proposed G117 with K4's precompute rule).
//  K3  after a main compaction resolves with messages, one `status` call (envelope only), then one
//      `fleetd:` turn with its running, queued and pending-ask counts; fleet.status written from it.
//      (fleetd's StatusRes has no open task ids, project list or unseen count, so the turn carries
//      what status has; proposed G116: status grows them, or G72 narrows to counts.)
//      The compaction's result passes through unchanged.
//  K4  a `{ skip }` result, or trigger `precompute` (it installs nothing), is followed by no status
//      call and no turn; precompute is still told COMPACT_INSTRUCTIONS (its summary is the one a
//      later compaction installs).
//  K5  session.compact resolves while the summary turn is still waiting to start (the submit starts
//      only once the session is idle, so a hook that awaited it would hang the compaction).
//
// Not pinned: the toast's wording; whether a quiet reply writes $.state; the summary turn's wording
// beyond its counts, and what it says when `status` fails; a summary over a typed draft (it is
// submitted at once like any plugin turn; nothing here reads the box for it); whether wakes.ts
// reads the box at all (it no longer needs to; reading is harmless); the poll at session start (P1 allows one); the order of acks.
import { test, expect, describe, mock, type Engine } from 'claude-code/testing'
import type { On, PromptSubmitInput, SessionCompactInput, SessionCompactResult, SessionMessage } from 'claude-code'
import {
  fakeFleetd, recordState, ok, down, err, raw, reattach, pollWakesBodyError,
  type FakeFleetd, type Request, type StateLog,
} from './fixtures/fake-fleetd.ts'
import { formatDigestTurn, type Wake } from '../lib/digest.ts'
import type { EngineInterface } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { wakesBody, wakesOnReply, registerWakes, COMPACT_INSTRUCTIONS } from './wakes.ts'

// Type-level pins (tsc -p mod): L1's Wake is the digest shape only (G88), and the part's two
// functions have the poll's signatures.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
const WAKE_IS_DIGEST_ONLY: Equal<Wake, { id: number; kind: 'digest'; text: string; roots: number[] }> = true
const BODY_SIGNATURE: ($: EngineInterface) => Record<string, unknown> = wakesBody
const REPLY_SIGNATURE: ($: EngineInterface, options: FleetOptions, data: Record<string, unknown>) => Promise<void> = wakesOnReply

const SOCK = '/home/fleet/.cache/fleet/fleetd.sock'
const CWD = '/home/owner/src/proj'
const START = { cwd: CWD, surface: 'terminal', isInteractive: true } as const
const CHAT = { role: 'client', socket: SOCK } as const
const INTERVAL = 7_000
const MSGS: readonly SessionMessage[] = [
  { role: 'user', text: 'assign the parser card', toolUses: [] },
  { role: 'assistant', text: 'assigned as task 41', toolUses: [] },
]
const SUMMARY_MSGS: readonly SessionMessage[] = [{ role: 'user', text: 'summary of the conversation so far', toolUses: [] }]

type World = {
  fleetd: FakeFleetd
  state: StateLog
  /** Every prompt.submit that reached the bottom, in order. */
  submits: PromptSubmitInput[]
  toasts: string[]
  /** Every prompt.fill that reached the bottom (a write to the person's box). */
  fills: unknown[]
  /** What the prompt box holds now (a fill would change it). */
  box: () => string
  /** What the prompt box holds from now on. */
  setDraft: (text: string) => void
  /** Holds every submit (the session is busy) until the returned release is called. */
  hold: () => () => void
  /** From now on the bottom answers submits with `{ drop }` (true) or lets them enter (false). */
  dropSubmits: (v: boolean) => void
  /** The compactions that reached the bottom, and what the bottom answers. */
  compacts: SessionCompactInput[]
  setCompactResult: (f: (e: SessionCompactInput) => SessionCompactResult) => void
  start: Engine['session']['start']
  compact: Engine['session']['compact']
  /** Runs `/fleet <args>` (4b: `notify on|off`). */
  fleet: (args: string) => Promise<unknown>
  advance: (ms: number) => Promise<void>
  settle: () => Promise<void>
}

type Reload = { seed?: Record<string, unknown>; live?: string[] }

function world($: Engine, on: On, reload: Reload = {}): World {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, {})
  const state = recordState(on, reload.seed)
  const submits: PromptSubmitInput[] = []
  const toasts: string[] = []
  let draft = ''
  const fills: unknown[] = []
  let held: Promise<void> | undefined
  let drop = false
  const compacts: SessionCompactInput[] = []
  let compactResult: (e: SessionCompactInput) => SessionCompactResult = () => ({ messages: SUMMARY_MSGS, tokensBefore: 90_000, tokensAfter: 4_000 })
  on('session.id', () => ({ value: 'sess-1' }) as never)
  on('session.cwd', () => ({ value: CWD }) as never)
  on('session.model', () => ({ value: 'test-model' }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.toast', ($, e) => { toasts.push(e.text); return { value: undefined } as never })
  on('ui.invalidate', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }) as never)
  on('prompt.fill', ($, e) => {
    fills.push(e)
    const f = e as { text: string; mode?: string }
    draft = f.mode === 'append' || f.mode === 'insert' ? draft + f.text : f.text
    return { value: { isFilled: true } } as never
  })
  on('prompt.submit', async ($, e) => {
    submits.push(e)
    if (held !== undefined) await held
    if (drop) return { drop: 'the session refused the prompt' }
    return { text: e.text }
  })
  on('session.compact', ($, e) => { compacts.push(e); return compactResult(e) })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  const fleetd = fakeFleetd(on, { poll_interval_ms: INTERVAL, project: 'proj', project_target: 'main' }, reload.live)
  return {
    fleetd, state, submits, toasts, fills,
    box: () => draft,
    setDraft: t => { draft = t },
    hold: () => {
      let release!: () => void
      held = new Promise<void>(resolve => { release = resolve })
      return () => { held = undefined; release() }
    },
    dropSubmits: v => { drop = v },
    compacts,
    setCompactResult: f => { compactResult = f },
    start: e => { state.commit(); return $.session.start(e) },
    compact: e => { state.commit(); return $.session.compact(e) },
    fleet: args => { state.commit(); return $.command.run({ command: 'fleet', args } as never) },
    advance: async ms => {
      for (let left = ms; left > 0; left -= 1_000) {
        state.commit()
        await clock.advance(Math.min(1_000, left))
      }
    },
    settle: async () => { state.commit(); await clock.settle() },
  }
}

const polls = (w: World) => w.fleetd.of('poll_wakes')
const ackOf = (r: Request): number[] | undefined => r.body?.ack as number[] | undefined
const sorted = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)
const wakeOf = (id: number, text: string): Wake => ({ id, kind: 'digest', text, roots: [id * 10] })
/** The turn L1 makes of these wakes (the mod must submit exactly this text). */
const turnOf = (wakes: Wake[]) => formatDigestTurn(wakes)!.text
/** Polls after index n that carry an ack. */
const acksAfter = (w: World, n: number) => polls(w).slice(n).filter(p => ackOf(p) !== undefined)
const wakesState = (w: World) => w.state.last('wakes') as { submitted?: number[]; deferred?: number } | undefined

const T1 = 'pipeline 12 (proj): implement → done'
const T2 = 'task 40 needs input: which parser?'
const T3 = 'pipeline 13 (proj): review → failed: tests did not build'

describe('the seam (wakes.ts; the poll parts)', () => {
  test('wakes.ts exports the poll part’s two functions, registerWakes and the constants', { options: CHAT }, async () => {
    expect(WAKE_IS_DIGEST_ONLY).toBe(true)
    expect(typeof BODY_SIGNATURE).toBe('function')
    expect(typeof REPLY_SIGNATURE).toBe('function')
    expect(typeof registerWakes).toBe('function')
    expect(COMPACT_INSTRUCTIONS).toMatch(/task ids?/i)
    expect(COMPACT_INSTRUCTIONS).toMatch(/asks?/i)
    expect(COMPACT_INSTRUCTIONS).toMatch(/projects?/i)
  })

  test('the strict schema the fake holds refuses what fleetd refuses (the control for B1)', { options: CHAT }, async () => {
    expect(pollWakesBodyError({})).toBeNull()
    expect(pollWakesBodyError({ ack: [1, 2] })).toBeNull()
    expect(pollWakesBodyError({ ack: [] })).toBeNull()
    expect(pollWakesBodyError({ ack: [0] })).not.toBeNull()
    expect(pollWakesBodyError({ ack: ['1'] })).not.toBeNull()
    expect(pollWakesBodyError({ acks: [1] })).not.toBeNull()
    expect(pollWakesBodyError({ ff_done: [{ wake: 1, outcome: 'ff' }] })).not.toBeNull()
  })

  test('B1: a quiet poll carries the envelope and notices alone; acks ride poll_wakes and every poll is answered 200', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.advance(INTERVAL * 2)
    const quiet = polls(w)
    expect(quiet.length).toBeGreaterThanOrEqual(2)
    for (const p of quiet) expect(Object.keys(p.body ?? {}).sort()).toEqual(['attachment', 'notices'])

    w.fleetd.pushWake(T1)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL * 4)
    expect(w.submits).toHaveLength(1)
    expect(sorted(w.fleetd.acked)).toEqual([1, 2])
    for (const p of polls(w)) {
      expect(p.status).toBe(200)
      for (const k of Object.keys(p.body ?? {})) expect(['attachment', 'ack', 'ff_done', 'notices']).toContain(k)
      if (ackOf(p) !== undefined) expect(ackOf(p)!.length).toBeGreaterThan(0)
    }
    for (const r of w.fleetd.requests) if (r.call !== 'poll_wakes') expect(Object.keys(r.body ?? {})).not.toContain('ack')
  })
})

// 4b (DESIGN §2, §9 Fleet notices): every poll carries `notices`, whether this chat receives fleet notices now
// (orchestrator mode on, or /fleet notify on); the attach carries it too. /fleet notify is this chat's alone: never
// written to $.store, and it counts from the next poll.
describe('notices (4b)', () => {
  test('N1: notices is false by default, true from the poll after /fleet notify on, false again after off', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    expect(w.fleetd.of('attach')[0]!.body?.notices).toBe(false)
    await w.advance(INTERVAL)
    expect(polls(w).at(-1)!.body?.notices).toBe(false)
    await w.fleet('notify on')
    expect(w.state.last('notify')).toBe(true)
    await w.advance(INTERVAL)
    expect(polls(w).at(-1)!.body?.notices).toBe(true)
    expect(polls(w).at(-1)!.status).toBe(200)
    await w.fleet('notify off')
    await w.advance(INTERVAL)
    expect(polls(w).at(-1)!.body?.notices).toBe(false)   // never stored: mode.test.ts '/fleet notify (4b)' pins it
  })

  test('N2: a hot reload keeps the chat\'s /fleet notify on', { options: CHAT }, async ($, on) => {
    const w = world($, on, { seed: { notify: true } })
    await w.start(START)
    expect(w.fleetd.of('attach')[0]!.body?.notices).toBe(true)
  })
})

describe('delivery: one turn per reply, acked once it entered (Q1, Q2, Q9)', () => {
  test('Q1: the digest wakes of a reply become one submit, L1’s text, framed as the fleet plugin’s', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T3, { id: 3 })
    w.fleetd.pushWake(T1, { id: 1 })
    w.fleetd.pushWake(T2, { id: 2 })
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    const s = w.submits[0]!
    expect(s.text).toBe(turnOf([wakeOf(1, T1), wakeOf(2, T2), wakeOf(3, T3)]))
    expect(s.text.startsWith('fleetd:')).toBe(true)
    expect(s.origin).toMatchObject({ kind: 'plugin', name: 'fleet' })
    expect((s.origin as { asUser?: unknown }).asUser).toBeUndefined()
  })

  test('Q2: the next poll acks exactly the delivered ids; after its 200 they are never carried or submitted again', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T1)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    expect(w.fleetd.acked).toEqual([])                     // not before the next poll
    const n = polls(w).length
    await w.advance(INTERVAL)
    const next = polls(w).slice(n)
    expect(next).toHaveLength(1)
    expect(sorted(ackOf(next[0]!) ?? [])).toEqual([1, 2])
    expect(w.fleetd.unacked()).toEqual([])
    const m = polls(w).length
    await w.advance(INTERVAL * 4)
    expect(acksAfter(w, m)).toEqual([])
    expect(w.submits).toHaveLength(1)
  })

  test('Q9: wakes.submitted holds the ids from the submit’s resolve until the ack’s 200', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T1)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    expect(sorted(wakesState(w)?.submitted ?? [])).toEqual([1, 2])
    await w.advance(INTERVAL)
    expect(w.fleetd.acked.length).toBe(2)
    expect(wakesState(w)?.submitted ?? []).toEqual([])
  })
})

describe('a submit not yet resolved (Q3), dropped (Q4), an ack lost (Q5)', () => {
  test('Q3: while the submit is out, polls keep the interval, carry no ack, and submit nothing more', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const release = w.hold()
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    const n = polls(w).length
    w.fleetd.pushWake(T2)                                  // newer news while the turn waits
    await w.advance(INTERVAL * 3 + INTERVAL / 2)
    expect(polls(w).length - n).toBe(3)                    // liveness: the timer is not blocked
    expect(acksAfter(w, n)).toEqual([])
    expect(w.submits).toHaveLength(1)                      // wake 1's resends and wake 2 wait
    expect(w.fleetd.acked).toEqual([])

    release()
    await w.settle()
    await w.advance(INTERVAL * 3)
    expect(w.submits).toHaveLength(2)
    expect(w.submits[0]!.text).toBe(turnOf([wakeOf(1, T1)]))
    expect(w.submits[1]!.text).toBe(turnOf([wakeOf(2, T2)]))
    expect(w.fleetd.acked).toEqual([1, 2])
  })

  test('Q4: a submit answered { drop } entered nothing: no ack, and the wake is submitted again later', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.dropSubmits(true)
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL * 3)
    expect(w.submits.length).toBeGreaterThanOrEqual(1)
    expect(w.fleetd.acked).toEqual([])
    for (const p of polls(w)) expect(ackOf(p)).toBeUndefined()
    const dropped = w.submits.length
    w.dropSubmits(false)
    await w.advance(INTERVAL * 3)
    expect(w.submits.length).toBeGreaterThan(dropped)
    for (const s of w.submits) expect(s.text).toBe(turnOf([wakeOf(1, T1)]))
    expect(w.fleetd.acked).toEqual([1])
    const settled = w.submits.length
    await w.advance(INTERVAL * 3)
    expect(w.submits).toHaveLength(settled)
  })

  for (const [what, lost] of [
    ['a refused fetch', down()],
    ['a 500', err('internal', 'store busy')],
    ['an answer that is not fleetd’s envelope', raw(502, 'Bad Gateway')],
  ] as const) {
    test(`Q5: an ack whose poll got ${what} is carried again, and the resend is not submitted`, { options: CHAT }, async ($, on) => {
      const w = world($, on)
      await w.start(START)
      w.fleetd.pushWake(T1)
      await w.advance(INTERVAL)
      expect(w.submits).toHaveLength(1)
      w.fleetd.queue('poll_wakes', lost)                   // the poll carrying the ack: fleetd never acks it
      const n = polls(w).length
      await w.advance(INTERVAL)
      expect(sorted(ackOf(polls(w)[n]!) ?? [])).toEqual([1])
      expect(w.fleetd.acked).toEqual([])
      await w.advance(INTERVAL * 2)
      expect(w.fleetd.acked).toEqual([1])
      expect(w.submits).toHaveLength(1)
    })
  }

  test('Q5: a 410 on the poll carrying the ack: the retry after the re-attach carries it too', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL)
    w.fleetd.queue('poll_wakes', reattach())
    const n = w.fleetd.requests.length
    await w.advance(INTERVAL)
    const later = w.fleetd.requests.slice(n)
    expect(later.map(r => r.call)).toEqual(['poll_wakes', 'attach', 'poll_wakes'])
    expect(sorted(ackOf(later[2]!) ?? [])).toEqual([1])
    expect(later[2]!.body?.attachment).toBe('att-2')
    expect(w.fleetd.acked).toEqual([1])
    expect(w.submits).toHaveLength(1)
  })
})

describe('what is remembered (Q6, Q7)', () => {
  const LIVE = { id: 'att-7', sessionId: 'sess-1', project: 'proj', target: 'main', pollIntervalMs: INTERVAL }

  test('Q6: after a hot reload, wakes in wakes.submitted are acked, not submitted again; a new one is delivered', { options: CHAT }, async ($, on) => {
    const w = world($, on, {
      seed: { attachment: LIVE, connection: { state: 'ok' }, wakes: { submitted: [5, 6], deferred: 0 } },
      live: ['att-7'],
    })
    w.fleetd.pushWake('five: delivered before the reload', { id: 5 })
    w.fleetd.pushWake('six: delivered before the reload', { id: 6 })
    w.fleetd.pushWake(T1, { id: 7 })
    await w.start(START)
    await w.advance(INTERVAL * 2)
    expect(w.fleetd.of('attach')).toHaveLength(0)
    expect(w.submits).toHaveLength(1)
    expect(w.submits[0]!.text).toBe(turnOf([wakeOf(7, T1)]))
    for (const s of w.submits) expect(s.text).not.toMatch(/delivered before the reload/)
    expect(sorted(w.fleetd.acked).filter(id => id !== 7)).toEqual([5, 6])
    await w.advance(INTERVAL * 2)
    expect(sorted(w.fleetd.acked)).toEqual([5, 6, 7])
    expect(w.submits).toHaveLength(1)
  })

  test('Q7: a rerouted wake with a lower id than one delivered is delivered and acked (a set, not a high-water mark)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T2, { id: 5 })
    await w.advance(INTERVAL * 2)
    expect(w.fleetd.acked).toEqual([5])
    // Wake 4 was cut for another project and routed to a chat there; that chat ended unacked, so
    // fleetd routes it here now (F1 queue rule 2). A mark at 5 would skip and ack it: lost.
    w.fleetd.pushWake(T1, { id: 4 })
    await w.advance(INTERVAL * 2)
    expect(w.submits).toHaveLength(2)
    expect(w.submits[1]!.text).toBe(turnOf([wakeOf(4, T1)]))
    expect(w.fleetd.acked).toEqual([5, 4])
  })
})

describe('over the cap, and what is not a digest (Q8, Q10, Q11)', () => {
  test('Q8: the newest wakes wait unacked for later turns; each wake in exactly one turn, at most one turn per reply', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    const texts = [1, 2, 3, 4, 5].map(i => `wake ${i} ` + 'x'.repeat(3_000))
    const wakes = texts.map((t, i) => wakeOf(i + 1, t))
    for (const t of texts) w.fleetd.pushWake(t)
    expect(formatDigestTurn(wakes)!.overflow.length).toBeGreaterThan(0)   // the cap does bite here
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    const first = formatDigestTurn(wakes)!
    expect(w.submits[0]!.text).toBe(first.text)
    const n = polls(w).length
    await w.advance(INTERVAL)
    expect(sorted(ackOf(polls(w)[n]!) ?? [])).toEqual(first.delivered)       // the overflow is not acked
    await w.advance(INTERVAL * 6)
    expect(sorted(w.fleetd.acked)).toEqual([1, 2, 3, 4, 5])
    const good = polls(w).filter(p => p.status === 200).length
    expect(w.submits.length).toBeLessThanOrEqual(good)
    for (let i = 0; i < 5; i++) {
      const carrying = w.submits.filter(s => s.text.includes(`wake ${i + 1} `))
      expect(carrying).toHaveLength(1)
    }
    // oldest first: each turn is L1's text of what was still unacked
    let left = wakes
    for (const s of w.submits) {
      const t = formatDigestTurn(left)!
      expect(s.text).toBe(t.text)
      left = left.filter(x => !t.delivered.includes(x.id))
    }
    expect(left).toEqual([])
  })

  test('Q10: ff_requests are never submitted nor acked by this part', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushFf({ project: 'proj', target: 'main', head: 'c0ffee1234', checkout: '/home/owner/src/proj' })
    await w.advance(INTERVAL * 3)
    expect(w.submits).toEqual([])
    for (const p of polls(w)) expect(ackOf(p)).toBeUndefined()
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL * 2)
    expect(w.submits).toHaveLength(1)
    expect(w.submits[0]!.text).toBe(turnOf([wakeOf(1, T1)]))
    expect(w.submits[0]!.text).not.toContain('c0ffee1234')
    expect(w.fleetd.acked).toEqual([1])
  })

  test('Q10: a reply key this part does not know (5a’s, G103) changes nothing', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.queue('poll_wakes', ok({ wakes: [wakeOf(1, T1)], issue_news: [{ id: 9, text: 'not a digest' }] }))
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    expect(w.submits[0]!.text).toBe(turnOf([wakeOf(1, T1)]))
    expect(w.submits[0]!.text).not.toContain('not a digest')
  })

  test('Q11: a poll not answered well delivers nothing', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T1)
    w.fleetd.queue('poll_wakes', down(), err('internal', 'store busy'), err('bad_request', 'ack.0: expected a positive integer'), raw(200, 'not json'))
    await w.advance(INTERVAL * 4)
    expect(w.submits).toEqual([])
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
  })
})

describe('a draft in the box changes nothing (D1–D3; G142, SPIKE §9)', () => {
  const DRAFT = 'half a sentence the person is still typ'
  /** Every fleet.wakes write so far: D2 holds over all of them, not only the last. */
  const wakesWrites = (w: World) => w.state.writes.filter(x => x.key === 'wakes').map(x => x.value as { submitted?: unknown; deferred?: unknown })

  test('D1: with a draft in the box the digest is submitted at the first poll, L1’s text alone, and acked at the next', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.setDraft(DRAFT)
    w.fleetd.pushWake(T1)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    expect(w.submits[0]!.text).toBe(turnOf([wakeOf(1, T1), wakeOf(2, T2)]))   // the draft is not folded in
    expect(w.submits[0]!.text).not.toContain(DRAFT)
    expect(w.submits[0]!.origin).toMatchObject({ kind: 'plugin', name: 'fleet' })
    await w.advance(INTERVAL)
    expect(sorted(w.fleetd.acked)).toEqual([1, 2])
    await w.advance(INTERVAL * 3)
    expect(w.submits).toHaveLength(1)                      // acked: never again
  })

  test('D1: the draft is never touched: no prompt.fill reaches the engine, and the box still holds it', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.setDraft(DRAFT)
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL * 3)
    expect(w.submits).toHaveLength(2)
    expect(w.fills).toEqual([])
    expect(w.box()).toBe(DRAFT)
  })

  test('D1 control: the same wakes with an empty box give the same one submit at the same poll', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.pushWake(T1)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    expect(w.submits[0]!.text).toBe(turnOf([wakeOf(1, T1), wakeOf(2, T2)]))
  })

  test('D2: nothing is held back: every fleet.wakes write has deferred 0, and a 35-minute draft raises no toast', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.setDraft('a long draft')
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    // News keeps arriving while the draft sits there, past G66's old 30 minutes.
    for (let i = 0; i < 7; i++) {
      w.fleetd.pushWake(`pipeline ${20 + i} (proj): test → done`)
      await w.advance(5 * 60_000)
    }
    expect(w.toasts).toEqual([])
    expect(w.submits).toHaveLength(8)
    expect(w.fleetd.unacked()).toEqual([])
    const writes = wakesWrites(w)
    expect(writes.length).toBeGreaterThan(0)
    for (const v of writes) expect(v.deferred ?? 0).toBe(0)   // absent too, so dropping the field (G149) passes
    expect(w.box()).toBe('a long draft')
  })

  test('D3: over a draft, one submit is out at a time; the newer wake goes once it resolves, the draft still there', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.setDraft(DRAFT)
    const release = w.hold()
    w.fleetd.pushWake(T1)
    await w.advance(INTERVAL)
    expect(w.submits).toHaveLength(1)
    w.fleetd.pushWake(T2)
    await w.advance(INTERVAL * 3)
    expect(w.submits).toHaveLength(1)                      // wake 2 waits behind the submit still out
    expect(w.fleetd.acked).toEqual([])

    release()
    await w.settle()
    await w.advance(INTERVAL * 3)
    expect(w.submits).toHaveLength(2)
    expect(w.submits[1]!.text).toBe(turnOf([wakeOf(2, T2)]))
    expect(w.fleetd.acked).toEqual([1, 2])
    expect(w.fills).toEqual([])
    expect(w.box()).toBe(DRAFT)
  })
})

describe('session.compact (K1–K5; DESIGN §7, G72)', () => {
  const STATUS_A = { account: 'owner', dev: false, counts: { running: 17, queued: 23 }, running: 17, queued: 23, asks_pending: 5, unseen: 6, endpoint: { state: 'ok' } }
  const STATUS_B = { account: 'owner', dev: false, counts: { running: 2, queued: 0 }, running: 2, queued: 0, asks_pending: 9, endpoint: { state: 'ok' } }

  test('K1: a /compact with the person’s text keeps it and adds COMPACT_INSTRUCTIONS after it', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.compact({ trigger: 'manual', instructions: 'keep the API naming notes', messages: MSGS })
    expect(w.compacts).toHaveLength(1)
    const told = w.compacts[0]!.instructions ?? ''
    expect(told).toContain('keep the API naming notes')
    expect(told).toContain(COMPACT_INSTRUCTIONS)
    expect(told.indexOf('keep the API naming notes')).toBeLessThan(told.indexOf(COMPACT_INSTRUCTIONS))
    expect(w.compacts[0]!.messages.map(m => m.text)).toEqual(MSGS.map(m => m.text))
  })

  test('K1: an automatic compaction with no text is told COMPACT_INSTRUCTIONS', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.compact({ trigger: 'auto', messages: MSGS })
    expect(w.compacts[0]!.instructions ?? '').toContain(COMPACT_INSTRUCTIONS)
  })

  test('K2: a subagent’s compaction is passed on untouched, and nothing follows it', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.answer('status', ok(STATUS_A))
    await w.compact({ trigger: 'auto', agentId: 'agent-3', messages: MSGS })
    await w.compact({ trigger: 'auto', agentId: 'agent-4', instructions: 'the subagent’s own', messages: MSGS })
    await w.settle()
    await w.advance(INTERVAL)
    expect(w.compacts[0]!.instructions).toBeUndefined()
    expect(w.compacts[1]!.instructions).toBe('the subagent’s own')
    expect(w.fleetd.of('status')).toEqual([])
    expect(w.submits).toEqual([])
  })

  test('K3: after the compaction, one status call, then one fleetd: turn with its counts; the result passes through', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.fleet('notify on')   // 4b: the summary is a fleet notice
    w.fleetd.queue('status', ok(STATUS_A), ok(STATUS_B))
    let statusAtBottom = -1
    w.setCompactResult(() => { statusAtBottom = w.fleetd.of('status').length; return { messages: SUMMARY_MSGS, tokensBefore: 90_000, tokensAfter: 4_000 } })
    const r = await w.compact({ trigger: 'manual', messages: MSGS })
    expect(r).toMatchObject({ tokensBefore: 90_000, tokensAfter: 4_000 })
    expect((r.messages ?? []).map(m => m.text)).toEqual(SUMMARY_MSGS.map(m => m.text))
    await w.settle()
    expect(statusAtBottom).toBe(0)                         // status is asked after the compaction ran
    const st = w.fleetd.of('status')
    expect(st).toHaveLength(1)
    expect(Object.keys(st[0]!.body ?? {})).toEqual(['attachment'])
    expect(st[0]!.body?.attachment).toBe('att-1')
    expect(w.submits).toHaveLength(1)
    const s = w.submits[0]!
    expect(s.text.startsWith('fleetd:')).toBe(true)
    expect(s.text).toMatch(/\b17\b/)
    expect(s.text).toMatch(/\b23\b/)
    expect(s.text).toMatch(/\b5\b/)
    expect(s.text).toMatch(/web app/)                       // 4b: where an ask is approved
    expect(s.origin).toMatchObject({ kind: 'plugin', name: 'fleet' })
    expect((s.origin as { asUser?: unknown }).asUser).toBeUndefined()
    expect(w.state.last('status')).toMatchObject({ running: 17, queued: 23, asks: 5, unseen: 6 })   // G101: the real count

    // A second compaction reads status afresh: other counts, another turn.
    await w.compact({ trigger: 'auto', messages: MSGS })
    await w.settle()
    expect(w.fleetd.of('status')).toHaveLength(2)
    expect(w.submits).toHaveLength(2)
    expect(w.submits[1]!.text).toMatch(/\b9\b/)
    expect(w.submits[1]!.text).not.toMatch(/\b17\b|\b23\b/)
    expect(w.state.last('status')).toMatchObject({ running: 2, queued: 0, asks: 9, unseen: 0 })
    expect(w.fleetd.acked).toEqual([])                     // a summary is not a wake
  })

  test('K4: a skipped compaction is followed by nothing', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.answer('status', ok(STATUS_A))
    w.setCompactResult(() => ({ skip: 'nothing to compact' }))
    await expect(w.compact({ trigger: 'manual', messages: MSGS })).resolves.toMatchObject({ skip: 'nothing to compact' })
    await w.settle()
    await w.advance(INTERVAL)
    expect(w.fleetd.of('status')).toEqual([])
    expect(w.submits).toEqual([])
  })

  test('K4: a precompute is told COMPACT_INSTRUCTIONS but installs nothing, so nothing follows it', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.answer('status', ok(STATUS_A))
    await w.compact({ trigger: 'precompute', messages: MSGS })
    await w.settle()
    await w.advance(INTERVAL)
    expect(w.compacts[0]!.instructions ?? '').toContain(COMPACT_INSTRUCTIONS)
    expect(w.fleetd.of('status')).toEqual([])
    expect(w.submits).toEqual([])
  })

  test('K6 (4b): a chat without fleet notices is told COMPACT_INSTRUCTIONS but gets no status call and no turn', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    w.fleetd.answer('status', ok(STATUS_A))
    await w.compact({ trigger: 'manual', messages: MSGS })
    await w.settle()
    expect(w.compacts[0]!.instructions ?? '').toContain(COMPACT_INSTRUCTIONS)
    expect(w.fleetd.of('status')).toEqual([])
    expect(w.submits).toEqual([])
    await w.fleet('notify on')
    await w.fleet('notify off')
    await w.compact({ trigger: 'manual', messages: MSGS })
    await w.settle()
    expect(w.submits).toEqual([])                           // off again
  })

  test('K5: the compaction resolves while the summary turn waits to start (no hook awaits it)', { options: CHAT }, async ($, on) => {
    const w = world($, on)
    await w.start(START)
    await w.fleet('notify on')
    w.fleetd.answer('status', ok(STATUS_A))
    const release = w.hold()                               // the session is not idle yet
    let resolved = false
    const p = w.compact({ trigger: 'auto', messages: MSGS }).then(r => { resolved = true; return r })
    await w.settle()
    expect(resolved).toBe(true)
    expect(w.submits).toHaveLength(1)                      // asked for, waiting to start
    release()
    await p
  })
})
