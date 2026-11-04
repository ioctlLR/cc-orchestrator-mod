// Agent role: an Anthropic agent fleetd launched as `claude -p` (DESIGN §2, §10, §11a; STEP-2-PLAN
// §3 4j). It registers the five fleet_* stubs and, with `git`, the four fleet_git_* tools, and hooks
// each with a `tool.check` and a `tool.call`. No guard: fleetd's wire PreToolUse hook decides every
// tool call (DESIGN §6), and every other tool reaches the engine untouched.
//
// The verdict pattern (SPIKE §14 items 5 and 6; G452): fleetd's wire hook fires only beneath a
// `tool.call` hook that awaits `next(e)`; the `tool.check` hook beneath it sees the verdict
// structured and records it by `tool_use_id`, with the tool it was for. The `tool.call` hook then
// takes the record (once: it is removed whatever follows) and acts only on `decision === 'allow'`
// for the same tool, recorded within the last 10 minutes. Anything else (a deny, an ask, no record,
// another tool's record, `next(e)` throwing) answers `{ deny }`: fleetd's reason when the record
// carries one (the text after `hook error: `), else FALLBACK. What `next(e)` resolved to is never
// read or returned: on an allow it is the engine's "no tool.call hook answered" error.
import type { EngineInterface, On, SessionStartInput, ToolCheckResult } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { AGENT_DESCRIPTIONS, AGENT_GIT_TOOLS, AGENT_SCHEMAS, AGENT_STUBS, type AgentTool } from '../lib/agent-schemas.ts'
import { isStub, stubAnswer } from './stubs.ts'
import { runGit, type FactsCell } from './git.ts'

type Answer = { result: string } | { deny: string }

const FALLBACK = 'fleetd did not allow this call'
const PREFIX = 'mcp__fleet__'
/** G452: a record unread this long is dropped. */
const RECORD_TTL_MS = 10 * 60_000
/** At most this many records are held; the oldest go first (a backstop for queries with ids). */
const RECORD_CAP = 256

type Verdict = { tool: string; decision: unknown; reason: unknown; at: number }
type AgentState = { verdicts: Map<string, Verdict>; facts: FactsCell }

/**
 * The agent role's hooks (4j): a `tool.check` and a `tool.call` hook per agent tool, all nine
 * whatever `git` says (a git call with `git` off is denied). register.ts calls it for role agent.
 */
export function registerAgent(on: On, options: FleetOptions): void {
  const state: AgentState = { verdicts: new Map(), facts: {} }
  for (const name of [...AGENT_STUBS, ...AGENT_GIT_TOOLS] as AgentTool[]) {
    const tool = PREFIX + name
    // the matchers' types know only the names laid when the types were (built-ins and the MCP tools then
    // connected); a mod tool registered at start is a plain string here
    on('tool.check', { tool: tool as never }, ($, e, next) => checkTool($, state, tool, e, next))
      .catch(() => ({ decision: 'deny', reason: FALLBACK }))
    on('tool.call', { tool: tool as never }, ($, e, next) => callTool($, state, options, name, tool, e, next))
      .catch(() => ({ deny: FALLBACK }))
  }
}

/** The agent's session-start work: registers the tools; never throws. */
export async function startAgent($: EngineInterface, _e: SessionStartInput, options: FleetOptions): Promise<void> {
  const names: AgentTool[] = [...AGENT_STUBS, ...(options.git ? AGENT_GIT_TOOLS : [])]
  for (const name of names) {
    try {
      await $.tool.register({ name, description: AGENT_DESCRIPTIONS[name], inputSchema: AGENT_SCHEMAS[name], isDeferred: false })
    } catch (err) {
      // --tools refuses a mod tool it does not name (G434): normal, logged at debug only
      await debug($, `fleet: ${name} is not registered in this session: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/** A debug log line; never throws. */
async function debug($: EngineInterface, text: string): Promise<void> {
  try {
    await $.ui.log(text, { to: 'debug' })
  } catch { /* nothing to do */ }
}

/** Now, or null when the clock cannot be read (a record is then never honoured). */
async function now($: EngineInterface): Promise<number | null> {
  try {
    const t = await $.clock.now()
    return typeof t === 'number' && Number.isFinite(t) ? t : null
  } catch {
    return null
  }
}

const isId = (v: unknown): v is string => typeof v === 'string' && v !== ''

/**
 * The `tool.check` hook: passes the verdict beneath through unchanged and, on a real call (one
 * with a `tool_use_id`), records it for this tool. A second check of the same id keeps the stricter
 * of the two: an allow stays only when both allowed the same tool.
 */
async function checkTool(
  $: EngineInterface, state: AgentState, tool: string,
  e: { tool: string; tool_use_id?: string }, next: (e: never) => Promise<ToolCheckResult>,
): Promise<ToolCheckResult> {
  const v = await next(e as never)
  const id = e.tool_use_id
  if (!isId(id)) return v
  const at = await now($)
  const mine: Verdict = { tool, decision: v?.decision, reason: v?.reason, at: at ?? -Infinity }
  const had = state.verdicts.get(id)
  state.verdicts.delete(id)
  if (had !== undefined && !(had.decision === 'allow' && had.tool === tool && mine.decision === 'allow')) {
    const denying = had.decision !== 'allow' ? had : mine.decision !== 'allow' ? mine : undefined
    mine.decision = 'deny'
    mine.reason = denying?.reason
  }
  state.verdicts.set(id, mine)
  if (at !== null) {
    for (const [k, r] of state.verdicts) if (at - r.at > RECORD_TTL_MS) state.verdicts.delete(k)
  }
  while (state.verdicts.size > RECORD_CAP) state.verdicts.delete(state.verdicts.keys().next().value!)
  return v
}

/** fleetd's reason in an engine-shaped deny ("PreToolUse:<tool> hook error: <reason>"), else FALLBACK. */
function denyText(reason: unknown): string {
  if (typeof reason !== 'string') return FALLBACK
  const mark = 'hook error: '
  const i = reason.indexOf(mark)
  const r = i >= 0 ? reason.slice(i + mark.length).trim() : ''
  return r === '' ? FALLBACK : r
}

/** The tool's own arguments: the call's input less the envelope (G108's rule, as client/tools.ts). */
function argsOf(e: object): Record<string, unknown> {
  const { tool: _t, tool_use_id: _u, agentId: _a, requestMeta: _r, consent: _c, ...args } = e as Record<string, unknown>
  return args
}

/** The `tool.call` hook: fleetd's verdict first (beneath `next(e)`), then the work on an allow only. */
async function callTool(
  $: EngineInterface, state: AgentState, options: FleetOptions, name: AgentTool, tool: string,
  e: { tool: string; tool_use_id?: string }, next: (e: never) => Promise<unknown>,
): Promise<Answer> {
  const id = e.tool_use_id
  try {
    await next(e as never)
  } catch {
    if (isId(id)) state.verdicts.delete(id)
    return { deny: FALLBACK }
  }
  if (!isId(id)) return { deny: FALLBACK }
  const v = state.verdicts.get(id)
  state.verdicts.delete(id)   // consumed once, whatever follows
  if (v === undefined || v.tool !== tool || e.tool !== tool) return { deny: FALLBACK }
  if (v.decision !== 'allow') return { deny: v.decision === 'deny' ? denyText(v.reason) : FALLBACK }
  const at = await now($)
  if (at === null || at - v.at > RECORD_TTL_MS || at < v.at) return { deny: FALLBACK }
  if (isStub(name)) return stubAnswer(name)
  return runGit($, state.facts, options, name, argsOf(e))
}
