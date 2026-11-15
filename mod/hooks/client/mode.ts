// Orchestrator mode (DESIGN §9 "Orchestrator mode", §10 "Chat allowlist"; STEP-4-PLAN 4d; G70,
// G110–G113): `/fleet on|off`, remembered per project root in $.store under L1's modeKey; while on,
// the allowlist guard on tool.call, the tool.describe rewrites and one prompt.compose section; off,
// nothing at all.
//
// The mode is the last good read (G113): $.store is read at session start (every reload included)
// and written by each toggle, and the module keeps what it read or wrote. The guard, tool.describe
// and prompt.compose read only that, so a toggle takes effect on the next call with no reload, the
// answers are stable, and a store that stops answering mid-session leaves the guard as it was.
// $.state fleet.mode is a mirror for step 6's band, written at every start and toggle, never read
// as the source.
import type { EngineInterface, On, PromptComposeSection } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { modeKey } from '../lib/mode-key.ts'
import { TOOL_SCHEMAS } from '../lib/schemas.ts'
import { COMMANDS_USAGE, SUBCOMMANDS, runCommand } from './commands.ts'

export const FLEET_TOOL_PREFIX = 'mcp__fleet__'
/** The built-ins a chat keeps in orchestrator mode, besides the fleet's own tools (DESIGN §10). */
export const CHAT_ALLOWLIST: readonly string[] = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'SendMessage', 'ListAgents']
export const DELEGATED = 'delegated: assign it with fleet_assign'
export const MODE_SECTION_ID = 'fleet:orchestrator'

const MODE = { plugin: 'fleet', key: 'mode' } as const

/** How long the git-root lookup may take (well inside session.start's 10 s budget, shared with the attach). */
const GIT_TIMEOUT_MS = 2_000

const SECTION: PromptComposeSection = {
  id: MODE_SECTION_ID,
  scope: 'session',
  text: [
    '# Orchestrator mode',
    'This chat is in orchestrator mode for its project: it plans and delegates, and the fleet does the work.',
    'The fleet is a local daemon (fleetd) that runs work as templates (a spec, then cards, tests, review and QA, then a merge) on worker agents in sandboxes, and reports back here as `fleetd:` turns.',
    'To get something done, assign it with fleet_assign: name a template (or an agent type) and give it the input, the goal and what done looks like. Follow it with fleet_status, answer its questions with fleet_answer, and use fleet_cancel and fleet_retry as needed.',
    'Do not do the work yourself: editing files, running commands and other agents or subagents are denied here. Read, Grep, Glob, WebSearch and WebFetch are for understanding the request; SendMessage and ListAgents reach the person\'s own sessions.',
  ].join('\n'),
}

/** The mode for this session's project, as last read from or written to $.store. */
let modeOn = false
/**
 * 4b (DESIGN §9 Fleet notices): `/fleet notify on`, for this chat only and never stored, so it lasts until
 * `/fleet notify off` or the session ends; $.state fleet.notify keeps it across a hot reload of the mod.
 */
let notifyOn = false
const NOTIFY = { plugin: 'fleet', key: 'notify' } as const

/** Whether this chat receives fleet notices (digests, the compaction summary): orchestrator mode or /fleet notify on. */
export function receivesNotices(): boolean {
  return modeOn || notifyOn
}
/** This session's $.store key, once known. */
let key: string | undefined

/** The mod's own tools, exactly: an MCP server named `fleet` (or `fleet__x`) is not the fleet's. */
const FLEET_TOOLS: ReadonlySet<string> = new Set(Object.keys(TOOL_SCHEMAS).map(name => FLEET_TOOL_PREFIX + name))

const isFleetTool = (tool: string): boolean => FLEET_TOOLS.has(tool)

/**
 * The claude.ai connector's copy of one of these tools (it shows in Claude Code as `mcp__claude_ai_fleet__<name>`):
 * denied here in either mode, pointing at the mod's own (owner, 2026-11-06, STEP-5-PLAN item 11). A connector tool the
 * mod lacks (fleet_issue) is left alone.
 */
export const CONNECTOR_PREFIX = 'mcp__claude_ai_fleet__'
export function connectorTwin(tool: string): string | undefined {
  if (!tool.startsWith(CONNECTOR_PREFIX)) return undefined
  const name = tool.slice(CONNECTOR_PREFIX.length)
  return Object.hasOwn(TOOL_SCHEMAS, name) ? FLEET_TOOL_PREFIX + name : undefined
}
const twinDenial = (tool: string, twin: string): string =>
  `fleet: ${tool} is the claude.ai connector's copy of a fleet tool; in Claude Code call ${twin}, which reaches fleetd directly`

const isAllowed = (tool: string): boolean => isFleetTool(tool) || CHAT_ALLOWLIST.includes(tool)

const denial = (tool: string): string => `fleet: orchestrator mode is on, so this chat does not run ${tool}; ${DELEGATED}`

const delegatedDescription = (tool: string): string =>
  `Delegated in orchestrator mode: this chat does not run ${tool}, and a call is denied. Assign the work with fleet_assign instead.`

/**
 * The key: the git root of the session's cwd, else the cwd when git answers that it is in no
 * repository (G70). A git that could not run (spawn failure, timeout) rejects, and nothing is cached:
 * the caller takes G113's path.
 */
async function lookUpKey($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  const r = await $.process.run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: GIT_TIMEOUT_MS })
  return modeKey(r.exitCode === 0 ? r.stdout : null, cwd)
}

async function keyOf($: EngineInterface): Promise<string> {
  if (key === undefined) key = await lookUpKey($)
  return key
}

/** Holds `on` as the mode, mirrors it, and drops the cached tool descriptions. */
async function setMode($: EngineInterface, on: boolean): Promise<void> {
  modeOn = on
  try {
    $.ui.invalidate('tool.describe')
    await $.state.set(MODE, on)
  } catch { /* the mirror is the band's; the mode stands */ }
}

const USAGE = `Usage: /fleet on | /fleet off | /fleet notify on | /fleet notify off\n${COMMANDS_USAGE}`

/** `/fleet notify on|off` (4b): this chat's notices, whatever the mode; nothing is stored. */
async function runNotify($: EngineInterface, arg: string): Promise<{ text: string }> {
  if (arg !== 'on' && arg !== 'off') {
    return { text: `fleet: notices are ${notifyOn ? 'on' : 'off'} for this chat. ${USAGE}` }
  }
  notifyOn = arg === 'on'
  try { await $.state.set(NOTIFY, notifyOn) } catch { /* the switch stands for this module; a reload forgets it */ }
  if (notifyOn) return { text: 'fleet: this chat now receives fleet notices (digests) until /fleet notify off or the session ends. Older fleet notices no chat was receiving are skipped (fleet_status and fleet_unseen show what is open).' }
  return {
    text: modeOn
      ? 'fleet: notify is off, but orchestrator mode is on here, so this chat still receives fleet notices (/fleet off to stop them).'
      : 'fleet: this chat no longer receives fleet notices, except the digests of pipelines it assigned.',
  }
}

/** `/fleet on|off`, `/fleet notify on|off`, and step 6's subcommands (commands.ts); other arguments change nothing. */
async function runFleet($: EngineInterface, options: FleetOptions, args: string): Promise<{ text: string }> {
  const arg = args.trim()
  const words = arg.split(/\s+/)
  if (words[0] === 'notify') return runNotify($, words.slice(1).join(' '))
  if (SUBCOMMANDS.includes(words[0]!)) return runCommand($, options, words, arg)
  if (arg !== 'on' && arg !== 'off') {
    return { text: `fleet: orchestrator mode is ${modeOn ? 'on' : 'off'} here. ${USAGE}` }
  }
  let k: string
  try {
    k = await keyOf($)
  } catch {
    return { text: `fleet: could not find this project's root (git did not run); the mode stays ${modeOn ? 'on' : 'off'}.` }
  }
  const root = k.slice('mode:'.length)
  try {
    if (arg === 'on') await $.store.set(k, true)
    else await $.store.delete(k)
  } catch {
    return { text: `fleet: could not save the mode for ${root}; it stays ${modeOn ? 'on' : 'off'}.` }
  }
  await setMode($, arg === 'on')
  return {
    text: arg === 'on'
      ? `fleet: orchestrator mode is on for ${root}: this chat delegates with fleet_assign, here and in later sessions, until /fleet off. Older fleet notices no chat was receiving are skipped (fleet_status and fleet_unseen show what is open).`
      : `fleet: orchestrator mode is off for ${root}: this chat works as an ordinary session.`,
  }
}

/** Adds the command, the guard, the description rewrites and the prompt section, whatever the socket. */
export function registerMode(on: On, options: FleetOptions): void {
  on('command.run', { command: 'fleet' }, ($, e) => runFleet($, options, e.args))
    .catch(() => ({ text: 'fleet: /fleet failed; the mode is unchanged.' }))

  // The chat's own calls only: a subagent's loop (agentId set) is not the chat's (DESIGN §10).
  on('tool.call', ($, e, next) => {
    const twin = connectorTwin(e.tool)
    if (twin !== undefined) return { deny: twinDenial(e.tool, twin) }
    if (!modeOn || e.agentId !== undefined || isAllowed(e.tool)) return next(e)
    return { deny: denial(e.tool) }
  }).catch(($, e, next) =>
    next.called || isFleetTool(e.tool) ? next(e) : { deny: denial(e.tool) },
  )

  on('tool.describe', async ($, e, next) => {
    const twin = connectorTwin(e.tool)
    if (twin !== undefined) return { ...(await next(e)), description: `The claude.ai connector's copy of ${twin}: denied in Claude Code. Call ${twin} instead.` }
    if (!modeOn || isFleetTool(e.tool)) return next(e)
    // G112: the allowed built-ins in front, since ToolSearch is not on the allowlist.
    if (CHAT_ALLOWLIST.includes(e.tool)) return { ...(await next(e)), isDeferred: false }
    return { ...(await next(e)), description: delegatedDescription(e.tool) }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!modeOn) return composed
    return { sections: [...composed.sections.filter(s => s.id !== MODE_SECTION_ID), SECTION] }
  })
}

/**
 * Session start (and every hot reload): the key, the mode from $.store, the mirror. Never throws and
 * never waits on fleetd. A failed read means off, with a status line (G113).
 */
export async function startMode($: EngineInterface, options: FleetOptions): Promise<void> {
  key = undefined
  modeOn = false
  notifyOn = false
  try {
    // One registration for every subcommand (G111).
    await $.command.register({
      name: 'fleet',
      description: 'Orchestrator mode (/fleet on|off), notices for this chat (/fleet notify on|off), and the fleet\'s levers: status, approve, deny, grants, revoke, pause, resume, stop, gc, endpoints, token, parcels, answer, cancel, retry',
      argumentHint: 'on|off|notify|status|approve|deny|grants|revoke|pause|resume|stop|gc|endpoints|token|parcels|answer|cancel|retry',
    })
  } catch { /* the guard and the stored mode do not depend on it */ }
  try {
    // A hot reload keeps the chat's switch ($.state lives for the session); a fresh session starts with it off.
    notifyOn = (await $.state.get(NOTIFY)).value === true
  } catch { /* off */ }
  let wasOn = false
  try {
    wasOn = (await $.state.get(MODE)).value === true
  } catch { /* a failed read below then falls back to off */ }
  // While the reads below wait, a reload keeps the guard as the mirror says it was.
  modeOn = wasOn
  let on = false
  try {
    // No project was ever switched on: off whatever the root, so an ordinary session runs no git
    // at start (the key is looked up when /fleet first needs it).
    const stored = (await $.store.keys()).some(k => k.startsWith('mode:'))
    on = stored && (await $.store.get(await keyOf($))) === true
  } catch {
    // G113: a read that failed (the store, or git not running) decides nothing. A hot reload keeps
    // what the mirror says the mode was, so the guard stays closed; a fresh start is off.
    on = wasOn
    try {
      $.ui.toast(`fleet: could not read orchestrator mode for this project; it is ${on ? 'still on' : 'off'} for now (/fleet on or /fleet off to set it)`)
    } catch { /* nothing more to say */ }
  }
  modeOn = on
  // Descriptions cached under another mode (a reload) are dropped.
  try { $.ui.invalidate('tool.describe') } catch { /* the next session describes afresh */ }
  try {
    await $.state.set(MODE, on)
  } catch { /* the mirror is the band's */ }
}
