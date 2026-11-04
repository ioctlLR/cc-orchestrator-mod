// The agent role's five stubs (STEP-2-PLAN §3 4j; DESIGN §6 Anthropic agents, Questions; §10):
// fleet_handoff, fleet_ask, fleet_escalate, fleet_verdict and fleet_answer. fleetd records each
// call from its wire PreToolUse hook, never from the mod, so a stub does nothing but answer its
// fixed text once fleetd allowed the call (index.ts holds the verdict).
import { AGENT_STUBS, STUB_ANSWERS, type AgentStub } from '../lib/agent-schemas.ts'

const STUBS: ReadonlySet<string> = new Set(AGENT_STUBS)

export const isStub = (name: string): name is AgentStub => STUBS.has(name)

/** The stub's answer after fleetd's allow: its fixed text, and nothing run. */
export function stubAnswer(name: AgentStub): { result: string } {
  return { result: STUB_ANSWERS[name] }
}
