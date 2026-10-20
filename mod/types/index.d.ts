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

export type FleetWakes = { lastDelivered: number; deferred: number }

export type FleetStatus = { running: number; queued: number; asks: number; unseen: number } | null

declare module 'claude-code' {
  interface PluginState {
    fleet: {
      connection: FleetConnection
      attachment: FleetAttachment
      /** Orchestrator mode for this session's project. */
      mode: boolean
      wakes: FleetWakes
      status: FleetStatus
    }
  }
}
