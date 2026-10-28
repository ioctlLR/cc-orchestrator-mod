// 4c (STEP-4-PLAN §3 4c; DESIGN §10): the chat's fleet tools, fleet_assign, fleet_status,
// fleet_result, fleet_answer, fleet_cancel and fleet_retry. Each is registered at session start
// (`$.tool.register`, listed as `mcp__fleet__<name>`, isDeferred false) and served by a `tool.call`
// hook on that name, which checks its arguments with L1's validateToolInput and makes one fleetd call
// through ./socket.ts's call(). The rules are pinned in tools.test.ts's header.
//
// A success is `{ result: <text> }`; a failure is `{ deny: <text> }`, which the model reads as an
// error result (G106 as ruled 2026-10-23): fleetd's refusals, unreachable, unconfigured, a 426
// stop, an answer that is not fleetd's envelope, invalid arguments, a refused push, a refused
// attach before fleet_assign, and a mod-side error. A failure's text is the plain reason (call()'s
// message as it stands, or the mod's own) and then whether a retry would help (socket.ts
// retryStance), in words that share none of orchestrator mode's (mode.ts); no number appears in it
// but those in that message (no task id invented). "fleetd took the assignment but its answer
// carried no root id" is a success: the task was created, and an error would invite a duplicate.
// The body is the tool's arguments exactly, less the call's envelope (G108); the mod adds no
// `project` (fleetd defaults it from the attachment, G109). fleet_cancel and fleet_retry send `task`.
//
// fleet_assign (seam 2, amended): unconfigured, then unreachable as the poll last wrote the
// connection (a 426 stop too), each answered with no attach and no push; then, when nothing is
// attached for this session (liveAttachment null: the start attach failed and no retry has
// landed), one attach first (G147), whose failure is the answer with nothing pushed or created;
// then git.ts's pushBeforeAssign (which pushes only for a live attachment with a project and
// target) runs before create_task, and its refusal is the answer, with nothing sent.
// There is no approve, merge or token tool (DESIGN §10): those are a person's.
import type { EngineInterface, On } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { TOOL_SCHEMAS, validateToolInput } from '../lib/schemas.ts'
import {
  call, failureText, liveAttachment, readFleetState, UNCONFIGURED_MESSAGE, withStance, type CallResult,
} from './socket.ts'
import { attachForTool } from './attach.ts'
import { pushBeforeAssign } from './git.ts'

type Answer = { result: string } | { deny: string }
type Args = Record<string, unknown>

const TOOLS = ['fleet_assign', 'fleet_status', 'fleet_result', 'fleet_answer', 'fleet_cancel', 'fleet_retry'] as const
type FleetTool = (typeof TOOLS)[number]

/** fleet_result's failure on fleetd's 501 until STEP-2-PLAN 8c builds `result`. */
const RESULT_LATER = "fleet_result is available once fleetd's step 2 lands, so retrying will not help until then; meanwhile fleet_status gives the counts, and the digests in this chat say what finished."

const DESCRIPTIONS: Record<FleetTool, string> = {
  fleet_assign:
    'Assigns work to the fleet. Name a template (for example `spec` with the requirements as input, or `software` with a card) or, instead, a `task`: one agent type that does the work alone. ' +
    '`input` carries the goal and what done looks like (text or an object). `project` defaults to this chat\'s project; `deps`, `priority`, `judge`, `max_attempts`, `rounds` and `active_ms` are optional. ' +
    'Returns the root task id, which fleet_status, fleet_result, fleet_cancel and fleet_retry take.',
  fleet_status:
    'Shows the fleet for this person\'s account: tasks running and queued, questions waiting for an answer, the counts by state and the local endpoint\'s health.',
  fleet_result:
    'Shows what a task produced: its outcome, summary and artifacts. Takes the task id (a root id from fleet_assign, or a node\'s id from a digest).',
  fleet_answer:
    'Answers a question the fleet asked this person (a worker\'s or a judge\'s, named by its question id in a digest or in fleet_unseen). Send the person\'s answer as they gave it.',
  fleet_cancel:
    'Cancels a pipeline: takes its root task id. Call it only when the person asks to stop that work.',
  fleet_retry:
    'Retries a task that failed or was cancelled: takes its task id. Call it when the person asks to run it again.',
}

/** Adds the six tools' `tool.call` hooks, whatever the socket setting (they answer how to set it). */
export function registerTools(on: On, options: FleetOptions): void {
  on('tool.call', { tool: 'mcp__fleet__fleet_assign' }, ($, e) => runTool($, options, 'fleet_assign', e))
    .catch(() => failed('fleet_assign'))
  on('tool.call', { tool: 'mcp__fleet__fleet_status' }, ($, e) => runTool($, options, 'fleet_status', e))
    .catch(() => failed('fleet_status'))
  on('tool.call', { tool: 'mcp__fleet__fleet_result' }, ($, e) => runTool($, options, 'fleet_result', e))
    .catch(() => failed('fleet_result'))
  on('tool.call', { tool: 'mcp__fleet__fleet_answer' }, ($, e) => runTool($, options, 'fleet_answer', e))
    .catch(() => failed('fleet_answer'))
  on('tool.call', { tool: 'mcp__fleet__fleet_cancel' }, ($, e) => runTool($, options, 'fleet_cancel', e))
    .catch(() => failed('fleet_cancel'))
  on('tool.call', { tool: 'mcp__fleet__fleet_retry' }, ($, e) => runTool($, options, 'fleet_retry', e))
    .catch(() => failed('fleet_retry'))
}

/** Registers the six tools (session start, every reload; before the attach); never throws. */
export async function startTools($: EngineInterface, _options: FleetOptions): Promise<void> {
  for (const name of TOOLS) {
    try {
      await $.tool.register({ name, description: DESCRIPTIONS[name], inputSchema: TOOL_SCHEMAS[name]!, isDeferred: false })
    } catch {
      // one refused registration leaves the others
    }
  }
}

/** The tool's own arguments: the call's input less the envelope (G108). */
function argsOf(e: object): Args {
  const { tool: _t, tool_use_id: _u, agentId: _a, requestMeta: _r, consent: _c, ...args } = e as Args
  return args
}

const ok = (text: string): Answer => ({ result: text })

/** What a tool answers when its hook fails (the `.catch`): the call never falls through to core. */
const failed = (name: FleetTool): Answer => ({ deny: withStance(`fleet: ${name} could not complete in the mod`, 'retrying may help') })

/** A failed call: call()'s message (fleetd's own, or the mod's) and the retry stance (G106). */
const refused = (r: CallResult<unknown> & { ok: false }): Answer => ({ deny: failureText(r) })

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

async function runTool($: EngineInterface, options: FleetOptions, name: FleetTool, e: object): Promise<Answer> {
  try {
    const args = argsOf(e)
    const invalid = validateToolInput(name, args)
    if (invalid !== null) return { deny: withStance(`${name}: ${invalid}`, 'retrying with the same arguments will not help') }
    switch (name) {
      case 'fleet_assign': return await assign($, options, args)
      case 'fleet_status': return await status($, options)
      case 'fleet_result': return await result($, options, args)
      case 'fleet_answer': return await answer($, options, args)
      case 'fleet_cancel': return await cancel($, options, args)
      case 'fleet_retry': return await retry($, options, args)
    }
  } catch {
    return failed(name)
  }
}

// --- fleet_assign ---

async function assign($: EngineInterface, options: FleetOptions, args: Args): Promise<Answer> {
  if (options.socket === '') return refused({ ok: false, code: 'unconfigured', message: UNCONFIGURED_MESSAGE })   // before any push
  const { connection } = await readFleetState($)
  // fleetd down (as the poll last found it) or a 426 stop: answered before any attach or push (seam 2).
  if (connection?.state === 'down') {
    return refused({ ok: false, code: 'unreachable', message: connection.message ?? `fleet: fleetd is not reachable at ${options.socket}` })
  }
  if (connection?.state === 'protocol') {
    return refused({ ok: false, code: 'protocol', message: connection.message ?? 'fleetd refused this client: update the fleet mod or fleetd' })
  }
  // Nothing attached for this session, here or in the module (G139): attach first, so the push
  // below has a target and create_task goes out pushed (G147). attach.ts's own path: the new
  // attachment is the module's newest (the push and create_task's call() both read it), and it is
  // polled, with the retry timer cleared, as after a start or retry attach.
  if (await liveAttachment($) === null) {
    const a = await attachForTool($, options)
    if (!a.ok) return refused(a)
  }
  const pushed = await pushBeforeAssign($, options)
  if (!pushed.ok) return { deny: withStance(pushed.message, 'retrying will not help until what stopped the push is put right') }
  const r = await call<unknown>($, options, 'create_task', args)
  if (!r.ok) return refused(r)
  const root = isObject(r.data) ? r.data.root : undefined
  if (!isId(root)) {
    return ok("fleetd took the assignment but its answer carried no root id; fleet_status shows what is queued and running.")
  }
  const what = typeof args.template === 'string' ? `the ${args.template} template` : `the agent type ${String(args.task)}`
  return ok(`Assigned to the fleet with ${what}: the root task id is ${root}. fleet_status follows it; the fleet reports back in this chat.`)
}

// --- fleet_status ---

async function status($: EngineInterface, options: FleetOptions): Promise<Answer> {
  const r = await call<unknown>($, options, 'status', {})
  if (!r.ok) return refused(r)
  const d = isObject(r.data) ? r.data : {}
  const counts = isObject(d.counts) ? d.counts : {}
  const running = isCount(d.running) ? d.running : isCount(counts.running) ? counts.running : undefined
  const queued = isCount(d.queued) ? d.queued : isCount(counts.queued) ? counts.queued : undefined
  const asks = isCount(d.asks_pending) ? d.asks_pending : undefined

  const head: string[] = []
  if (running !== undefined) head.push(`${running} running`)
  if (queued !== undefined) head.push(`${queued} queued`)
  if (asks !== undefined) head.push(`${asks} ${asks === 1 ? 'question' : 'questions'} pending an answer (asks pending)`)
  const account = typeof d.account === 'string' ? ` for ${d.account}` : ''
  const lines = [head.length > 0 ? `Fleet status${account}: ${head.join(', ')}.` : `Fleet status${account}: fleetd's answer carried no counts.`]

  const byState = Object.entries(counts).filter(([, n]) => isCount(n) && n > 0).map(([s, n]) => `${s} ${n as number}`)
  if (byState.length > 0) lines.push(`Tasks by state (open pipelines, and the last day's finished): ${byState.join(', ')}.`)
  const endpoint = isObject(d.endpoint) && typeof d.endpoint.state === 'string' ? d.endpoint.state : undefined
  if (endpoint !== undefined) lines.push(`Local endpoint: ${endpoint}.`)
  if (d.dev === true) lines.push('This is a dev fleetd.')
  return ok(lines.join('\n'))
}

// --- fleet_result ---

async function result($: EngineInterface, options: FleetOptions, args: Args): Promise<Answer> {
  const r = await call<unknown>($, options, 'result', { task: args.task })
  if (!r.ok) return r.code === 'not_implemented' ? { deny: RESULT_LATER } : refused(r)
  const d = r.data
  if (!isObject(d)) return ok(`The result of task ${String(args.task)}: ${JSON.stringify(d)}`)
  const lines = [`The result of task ${String(args.task)}:`]
  if (typeof d.summary === 'string') lines.push(d.summary)
  const { summary: _s, ...rest } = d
  if (Object.keys(rest).length > 0) lines.push(JSON.stringify(rest, null, 2))
  return ok(lines.join('\n'))
}

// --- fleet_answer, fleet_cancel, fleet_retry ---

async function answer($: EngineInterface, options: FleetOptions, args: Args): Promise<Answer> {
  const r = await call<unknown>($, options, 'answer', { question: args.question, text: args.text })
  if (!r.ok) return refused(r)
  return ok(`Question ${String(args.question)} is answered; the fleet carries on with it.`)
}

async function cancel($: EngineInterface, options: FleetOptions, args: Args): Promise<Answer> {
  const r = await call<unknown>($, options, 'cancel', { task: args.id })
  if (!r.ok) return refused(r)
  return ok(`Pipeline ${String(args.id)} is cancelled.`)
}

async function retry($: EngineInterface, options: FleetOptions, args: Args): Promise<Answer> {
  const r = await call<unknown>($, options, 'retry', { task: args.id })
  if (!r.ok) return refused(r)
  return ok(`Task ${String(args.id)} is queued to run again.`)
}
