// The mod's userConfig (plugin.json), typed. The engine fills defaults and
// checks each field's type before register runs; a stored role outside the
// field's options reads as unset, so the default, client (DESIGN §11a).
import type { PluginOptions } from 'claude-code'

export const ROLES = ['client', 'agent'] as const
export type Role = (typeof ROLES)[number]

export type FleetOptions = {
  role: Role
  /** fleetd's socket path; '' is unconfigured. */
  socket: string
  /** '' lets fleetd resolve the account. */
  account: string
  /** Set only by the issue-chat launch line. */
  issue: string
  /** Agent role: the task. */
  task: string
  /** Agent role: the attempt; 0 is not an attempt (Haiku calls, judgements). */
  attempt: number
  /** Agent role: whether the fleet_git_* tools are offered. */
  git: boolean
  /**
   * The absolute dir holding `git-remote-fleet`, put first on the PATH of the client's `git push
   * fleet` and `git fetch fleet` (G160; a dev checkout's `fleetd/bin`). '' is unset: the helper is
   * on the person's PATH (production). git.ts validates it before any git runs. Optional in the
   * type, as absent reads as unset: readOptions always sets it.
   */
  helper?: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** An attempt is a non-negative integer; 0 means the launch is not an attempt (G86). */
function attemptOf(v: unknown): number {
  if (v === undefined) return 0
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`fleet: attempt ${JSON.stringify(v)} is not a non-negative integer`)
  return v
}

/**
 * Reads the options; throws on a role that is neither client nor agent. The engine reads a stored
 * role outside the field's options as the default (client), so in a real session this throw is a
 * backstop for direct calls only (G89).
 */
export function readOptions(options: PluginOptions): FleetOptions {
  const role = options.role ?? 'client'
  if (role !== 'client' && role !== 'agent') {
    throw new Error(`fleet: unknown role ${JSON.stringify(role)}; userConfig.role is "client" or "agent"`)
  }
  return {
    role,
    socket: str(options.socket),
    account: str(options.account),
    issue: str(options.issue),
    task: str(options.task),
    attempt: attemptOf(options.attempt),
    git: options.git === true,
    helper: str(options.helper),
  }
}
