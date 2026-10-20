// The mod's fake fleetd (mod/hooks/client/fixtures/fake-fleetd.ts, used by 4b–4g's mod tests)
// answers on fleetd's wire. This keeps its copies of the wire's tables equal to fleetd's own: the
// error statuses and the calls still answered 501 (fleetd/src/socket/protocol.ts), and the calls
// built now (server.ts's built-ins, then handlers/index.ts's buildCalls).
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BUILT_CALLS as FAKE_BUILT, LATER_CALLS as FAKE_LATER, STATUS as FAKE_STATUS,
} from '../../mod/hooks/client/fixtures/fake-fleetd.ts'
import { LATER_CALLS, STATUS } from '../../fleetd/src/socket/protocol.ts'
import { buildCalls, type HandlerDeps } from '../../fleetd/src/socket/handlers/index.ts'

test("the fake's STATUS equals fleetd's", () => {
  assert.deepEqual({ ...FAKE_STATUS }, { ...STATUS })
})

test("the fake's LATER_CALLS equal fleetd's", () => {
  assert.deepEqual({ ...FAKE_LATER }, { ...LATER_CALLS })
})

test("the fake's built calls are fleetd's: the built-ins, then buildCalls", () => {
  assert.deepEqual([...FAKE_BUILT], ['attach', 'detach', 'poll_wakes', ...buildCalls({} as HandlerDeps).map(c => c.name)])
})
