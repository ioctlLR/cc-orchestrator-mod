// Client role: a terminal chat or an issue chat (DESIGN §2, §9).
// The parts land in 4b–4g: socket and attach (4b), tools (4c), mode and the
// guard (4d), wakes (4e), git (4f), parcels (4g). Each adds its hooks in
// registerClient and its session-start work in startClient; register.ts owns
// the module's only on('session.start') and calls startClient from it (G85).
// Every part reaches fleetd through ./socket.ts's call().
import type { EngineInterface, On, SessionStartInput } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { registerAttach, startAttachment } from './attach.ts'
import { registerWakes } from './wakes.ts'
import { registerParcels, startParcels } from './parcels.ts'
import { registerMode, startMode } from './mode.ts'
import { registerTools, startTools } from './tools.ts'

/** Adds the client parts' hooks. */
export function registerClient(on: On, options: FleetOptions): void {
  registerMode(on, options)   // first: the guard sits above every other part's tool.call hook
  registerAttach(on, options)
  registerTools(on, options)
  registerWakes(on, options)
  registerParcels(on, options)
}

/** The client's session-start work, called after the engine's own start; never throws. */
export async function startClient($: EngineInterface, _e: SessionStartInput, options: FleetOptions): Promise<void> {
  try {
    await startMode($, options)   // first: needs no fleetd, and closes the guard before anything waits on it
  } catch { /* startMode never throws; a backstop */ }
  await startTools($, options)   // before the attach (4b review); never throws
  await startParcels($, options)   // before the attach; never throws
  try {
    await startAttachment($, options)
  } catch {
    // session.start resolves whatever fleetd does; the connection state says what went wrong
  }
}
