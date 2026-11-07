// The fleet mod's $.state contract (STEP-4-PLAN §2.1). 4b and 4e write these
// values; step 6's band and pane read them.

export type FleetConnection = {
  state: 'ok' | 'down' | 'protocol' | 'unconfigured'
  message?: string
}

export type FleetAttachment = {
  id: string
  sessionId: string
  project: string | null
  target: string | null
  /** attach's poll_interval_ms: a reused attachment (after a hot reload) polls at it. */
  pollIntervalMs: number
} | null

/**
 * submitted: ids whose digest turn entered (the submit resolved) and whose ack fleetd has not yet
 * answered 200; a set, not a high-water mark (G114). deferred: always 0 since G142 (digests no
 * longer wait behind a draft); kept in the shape for step 6's readers (G149 proposes dropping it).
 */
export type FleetWakes = { submitted: number[]; deferred: number }

export type FleetStatus = { running: number; queued: number; asks: number; unseen: number } | null

declare module 'claude-code' {
  interface PluginState {
    fleet: {
      connection: FleetConnection
      attachment: FleetAttachment
      /** Orchestrator mode for this session's project. */
      mode: boolean
      /** 4b: `/fleet notify on` in this chat (never stored; kept here only across a hot reload). */
      notify: boolean
      wakes: FleetWakes
      status: FleetStatus
    }
  }
}
