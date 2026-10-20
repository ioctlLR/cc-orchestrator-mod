// Client role: a terminal chat or an issue chat (DESIGN §2, §9).
// The parts land in 4b–4g: socket and attach (4b), tools (4c), mode and the
// guard (4d), wakes (4e), git (4f), parcels (4g). Each adds its hooks in
// registerClient and its session-start work in startClient; register.ts owns
// the module's only on('session.start') and calls startClient from it.
import type { EngineInterface, On, SessionStartInput } from 'claude-code'
import type { FleetOptions } from '../options.ts'

/** Adds the client parts' hooks (none yet). */
export function registerClient(_on: On, _options: FleetOptions): void {}

/** The client's session-start work, called after the engine's own start. */
export async function startClient(_$: EngineInterface, _e: SessionStartInput, _options: FleetOptions): Promise<void> {}
