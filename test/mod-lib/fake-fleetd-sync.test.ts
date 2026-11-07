// The mod's fake fleetd (mod/hooks/client/fixtures/fake-fleetd.ts, used by 4b–4g's mod tests)
// answers on fleetd's wire. This keeps its copies of the wire's tables equal to fleetd's own: the
// error statuses and the calls still answered 501 (fleetd/src/socket/protocol.ts), the calls
// built now (server.ts's built-ins, then handlers/index.ts's buildCalls), and poll_wakes' strict
// body (fleetd/src/socket/handlers/wakes.ts pollWakesSchema, with store/wakes.ts FF_OUTCOMES),
// which the fake checks with a hand-written copy (the fake runs in the engine, where zod cannot
// load). The body check runs on the body without its `attachment` envelope, as server.ts step 8 does.
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Nothing here waits on an implementation: the fake's poll_wakes copy was written with 4e's tests
// (2026-10-20), so every test passes now. A failure means fleetd's wire moved and the fake must
// follow it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  BUILT_CALLS as FAKE_BUILT, LATER_CALLS as FAKE_LATER, STATUS as FAKE_STATUS,
  FF_OUTCOMES as FAKE_FF_OUTCOMES, pollWakesBodyError,
} from '../../mod/hooks/client/fixtures/fake-fleetd.ts'
import { LATER_CALLS, STATUS } from '../../fleetd/src/socket/protocol.ts'
import { buildCalls, type HandlerDeps } from '../../fleetd/src/socket/handlers/index.ts'
import { pollWakesCall } from '../../fleetd/src/socket/handlers/wakes.ts'
import { FF_OUTCOMES } from '../../fleetd/src/store/wakes.ts'

test("the fake's STATUS equals fleetd's", () => {
  assert.deepEqual({ ...FAKE_STATUS }, { ...STATUS })
})

test("the fake's LATER_CALLS equal fleetd's", () => {
  assert.deepEqual({ ...FAKE_LATER }, { ...LATER_CALLS })
})

// wire.ts registers more calls beside buildCalls (fleetd/src/daemon/wire.ts, the server's `calls`):
// project_add and F3's parcel calls, which the fake leaves unknown (its tests answer them
// explicitly), then 8c's result, guide and gc, which it lists last.
const MAIN_EXTRAS = ['result', 'guide', 'gc', 'pause', 'resume', 'stop']

test("the fake's built calls are fleetd's: the built-ins, then buildCalls, then wire.ts's 8c and 8b calls", () => {
  assert.deepEqual([...FAKE_BUILT], ['attach', 'detach', 'poll_wakes', ...buildCalls({} as HandlerDeps).map(c => c.name), ...MAIN_EXTRAS])
})

test("wire.ts registers the 8c and 8b calls the fake lists beside buildCalls", () => {
  const main = readFileSync(new URL('../../fleetd/src/daemon/wire.ts', import.meta.url), 'utf8')
  for (const f of ['resultCall', 'guideCall', 'gcCall', 'pauseCall', 'resumeCall', 'stopCall']) assert.match(main, new RegExp(`\\b${f}\\(`), f)
})

test("the fake's FF_OUTCOMES equal fleetd's", () => {
  assert.deepEqual([...FAKE_FF_OUTCOMES], [...FF_OUTCOMES])
})

/** Bodies (envelope aside) for poll_wakes: each is accepted or refused alike by fleetd and the fake. */
const BODIES: Record<string, unknown>[] = [
  {},
  { ack: [] },
  { ack: [1] },
  { ack: [3, 1, 2] },
  { ack: [1, 1] },
  { ack: [Number.MAX_SAFE_INTEGER] },
  { ack: [Number.MAX_SAFE_INTEGER + 1] },
  { ack: [0] },
  { ack: [-1] },
  { ack: [1.5] },
  { ack: ['1'] },
  { ack: [null] },
  { ack: [true] },
  { ack: [[1]] },
  { ack: 1 },
  { ack: '1' },
  { ack: null },
  { ack: {} },
  { ack: { 0: 1, length: 1 } },
  { ff_done: [] },
  ...FF_OUTCOMES.map(outcome => ({ ff_done: [{ id: 1, outcome }] })),
  { ff_done: [{ id: 2, outcome: 'ff', head: 'abc123' }] },
  { ff_done: [{ id: 2, outcome: 'ff', head: '' }] },
  { ff_done: [{ id: 2, outcome: 'ff', head: 7 }] },
  { ff_done: [{ id: 2, outcome: 'ff', head: null }] },
  { ff_done: [{ id: 2, outcome: 'merged' }] },
  { ff_done: [{ id: 2, outcome: 'FF' }] },
  { ff_done: [{ id: 2 }] },
  { ff_done: [{ outcome: 'ff' }] },
  { ff_done: [{ id: 0, outcome: 'ff' }] },
  { ff_done: [{ id: '2', outcome: 'ff' }] },
  { ff_done: [{ id: 2, outcome: 'ff', wake: 2 }] },                 // STEP-4-PLAN §2.2's stale name
  { ff_done: [{ wake: 2, outcome: 'ff' }] },
  { ff_done: [{ id: 2, outcome: 'ff', extra: true }] },
  { ff_done: [null] },
  { ff_done: [[2, 'ff']] },
  { ff_done: { id: 2, outcome: 'ff' } },
  { ff_done: null },
  { ack: [1], ff_done: [{ id: 2, outcome: 'dirty' }] },
  { ack: [0], ff_done: [{ id: 2, outcome: 'dirty' }] },
  { ack: [1], ff_done: [{ id: 2, outcome: 'nope' }] },
  { wakes: [] },
  { acks: [1] },
  { ack: [1], ff_requests: [] },
  { ack: [1], session_id: 's' },
  { notices: true },                                                  // 4b
  { notices: false, ack: [1] },
  { notices: 'on' },
  { notices: 1 },
  { notices: null },
]

test("the fake's poll_wakes body check accepts and refuses what fleetd's schema does", () => {
  const schema = pollWakesCall({} as never).schema!
  let accepted = 0
  let refused = 0
  for (const body of BODIES) {
    const fleetd = schema.safeParse(body).success
    const fake = pollWakesBodyError(body) === null
    assert.equal(fake, fleetd, `${JSON.stringify(body)}: fleetd ${fleetd ? 'accepts' : 'refuses'}, the fake ${fake ? 'accepts' : 'refuses'}`)
    if (fleetd) accepted++; else refused++
  }
  assert.ok(accepted >= 8 && refused >= 20, `the table has both kinds: ${accepted} accepted, ${refused} refused`)
})

test("the fake's refusals are one line of text", () => {
  for (const body of BODIES) {
    const why = pollWakesBodyError(body)
    if (why !== null) assert.match(why, /^[^\n]+$/, JSON.stringify(body))
  }
})
