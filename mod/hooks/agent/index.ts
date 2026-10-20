// Agent role: an Anthropic agent fleetd launched as `claude -p` (DESIGN §2,
// §10, §11a). The fleet_* stubs and the fleet_git_* tools land here with
// step 2's Anthropic half; until then it registers nothing. No guard either:
// fleetd's wire PreToolUse hook decides every tool call (DESIGN §6).
import type { EngineInterface, SessionStartInput } from 'claude-code'
import type { FleetOptions } from '../options.ts'

/** The agent's session-start work: for now one log line. */
export async function startAgent($: EngineInterface, _e: SessionStartInput, options: FleetOptions): Promise<void> {
  $.ui.log(
    `fleet: the agent role (task ${options.task || '-'}, attempt ${options.attempt}) is not built yet; it comes with step 2's Anthropic half`,
    { to: 'debug' },
  )
}
