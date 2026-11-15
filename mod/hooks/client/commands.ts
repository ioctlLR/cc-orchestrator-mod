// Step 6's /fleet subcommands (DESIGN §9 Commands; 2026-11-15, from the uncallable-calls audit): the person's own
// levers, typed at the terminal. Each makes one fleetd call through ./socket.ts's call() and answers plain text.
// status, answer, cancel and retry run the chat's fleet tools (tools.ts) and parcels runs fleet_parcel_list
// (parcels.ts), so their checks and wording stay in one place; the rest are the calls no tool makes (approve, deny,
// grants, revoke, gc, endpoints, token, pause, resume, stop: a person's, never the model's, DESIGN §10). No
// `/fleet guide` yet: fleetd stores the note, but nothing reads it (G56 open), so it would change nothing.
// Every failure is call()'s message with its retry stance (failureText). Ids are positive integers; anything
// else is usage, with no call made. `approve <ask>` takes a scope; a spec or a check is named with a word
// (`approve spec <id>`, `approve check <id>`), since the ids share one space and fleetd cannot tell them apart.
import type { EngineInterface } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { call, failureText } from './socket.ts'
import { runChatTool } from './tools.ts'
import { runParcelTool } from './parcels.ts'

type Out = { text: string }
type Data = Record<string, unknown>

export const COMMANDS_USAGE = [
  '/fleet status | answer <question> <text> | cancel <id> | retry <id> | parcels [in|out]',
  '/fleet approve <ask> [once|task|type] | approve spec <id> | approve check <id> | deny <ask> | deny check <id> [notes]',
  '/fleet grants [<agent type>] | revoke <grant>',
  '/fleet pause | resume | stop | gc | endpoints | token',
].join('\n')

export const SUBCOMMANDS: readonly string[] = [
  'status', 'answer', 'cancel', 'retry', 'parcels', 'approve', 'deny', 'grants', 'revoke',
  'pause', 'resume', 'stop', 'gc', 'endpoints', 'token',
]

const usage = (what: string): Out => ({ text: `fleet: ${what}\nUsage:\n${COMMANDS_USAGE}` })
const id = (s: string | undefined): number | undefined => (s !== undefined && /^[1-9]\d{0,14}$/.test(s) ? Number(s) : undefined)
const isObject = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v)
const when = (ms: unknown): string => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : '?')
// G385 (owner, 2026-11-15): a pause lives in fleetd's memory, so a restart (a deploy) ends it; a stop is stored and lasts.
const LASTS = 'until /fleet resume or a fleetd restart'

/** A tool's answer as command text: its result, or its refusal as written. */
const fromTool = (a: { result: string } | { deny: string }): Out => ({ text: 'result' in a ? a.result : a.deny })

async function send(
  $: EngineInterface, options: FleetOptions, name: string, body: Data, done: (d: Data) => string,
): Promise<Out> {
  const r = await call<unknown>($, options, name, body)
  if (!r.ok) return { text: failureText(r) }
  return { text: done(isObject(r.data) ? r.data : {}) }
}

/** `/fleet <sub> ...`: `words[0]` is one of SUBCOMMANDS. Never throws. */
export async function runCommand($: EngineInterface, options: FleetOptions, words: string[], rest: string): Promise<Out> {
  try {
    return await dispatch($, options, words, rest)
  } catch {
    return { text: `fleet: /fleet ${words[0]} could not complete in the mod; retrying may help` }
  }
}

async function dispatch($: EngineInterface, options: FleetOptions, words: string[], rest: string): Promise<Out> {
  const [sub, a, b] = words
  const n = words.length
  switch (sub) {
    case 'status':
      return n === 1 ? fromTool(await runChatTool($, options, 'fleet_status', {})) : usage('status takes nothing')
    case 'answer': {
      const q = id(a)
      // The text is everything after the id, as typed.
      const text = rest.replace(/^\s*answer\s+\S+\s*/, '')
      if (q === undefined || text === '') return usage('answer takes a question id and the answer')
      return fromTool(await runChatTool($, options, 'fleet_answer', { question: q, text }))
    }
    case 'cancel':
    case 'retry': {
      const t = id(a)
      if (t === undefined || n !== 2) return usage(`${sub} takes one task id`)
      return fromTool(await runChatTool($, options, sub === 'cancel' ? 'fleet_cancel' : 'fleet_retry', { id: t }))
    }
    case 'parcels':
      if (n > 2 || (a !== undefined && a !== 'in' && a !== 'out')) return usage('parcels takes in or out')
      return fromTool(await runParcelTool($, options, 'fleet_parcel_list', { box: a ?? 'in' }))
    case 'approve': {
      if ((a === 'spec' || a === 'check') && id(b) !== undefined && n === 3) {
        return send($, options, 'approve', { [a]: id(b) }, () => `${a === 'spec' ? 'Spec' : 'Check'} ${b} approved.`)
      }
      const ask = id(a)
      const scope = b ?? 'once'
      if (ask === undefined || n > 3 || !['once', 'task', 'type'].includes(scope)) {
        return usage('approve takes an ask id and a scope (once, task or type), or spec <id>, or check <id>')
      }
      return send($, options, 'approve', { ask, scope }, () => `Ask ${ask} approved (${scope === 'once' ? 'this call only'
        : scope === 'task' ? 'for the rest of its task' : 'for every task of its agent type, until /fleet revoke'}).`)
    }
    case 'deny': {
      if (a === 'check') {
        const c = id(b)
        const notes = rest.replace(/^\s*deny\s+check\s+\S+\s*/, '')
        if (c === undefined) return usage('deny check takes a check id, then optional notes')
        return send($, options, 'deny', { check: c, ...(notes !== '' ? { notes } : {}) }, () => `Check ${c} denied.`)
      }
      const ask = id(a)
      if (ask === undefined || n !== 2) return usage('deny takes an ask id, or check <id> [notes]')
      return send($, options, 'deny', { ask }, () => `Ask ${ask} denied.`)
    }
    case 'grants':
      if (n > 2) return usage('grants takes at most an agent type')
      return send($, options, 'grants', a !== undefined ? { type: a } : {}, (d) => {
        const rows = Array.isArray(d.grants) ? d.grants.filter(isObject) : []
        if (rows.length === 0) return a !== undefined ? `No standing grants for ${a}.` : 'No standing grants.'
        return ['Standing grants (/fleet revoke <id> ends one):', ...rows.map((g) =>
          `- ${String(g.id)}: ${String(g.agent_type)} may ${String(g.tool)} ${String(g.scope_key)} (by ${String(g.created_by)}, ${when(g.created_at)})`)].join('\n')
      })
    case 'revoke': {
      const g = id(a)
      if (g === undefined || n !== 2) return usage('revoke takes one grant id')
      return send($, options, 'revoke', { grant: g }, () => `Grant ${g} revoked.`)
    }
    case 'pause':
    case 'resume':
    case 'stop':
    case 'gc':
    case 'endpoints':
    case 'token':
      if (n !== 1) return usage(`${sub} takes nothing`)
      return send($, options, sub, {}, (d) => TEXT[sub]!(d))
  }
  return usage(`unknown subcommand ${String(sub)}`)
}

const TEXT: Record<string, (d: Data) => string> = {
  pause: (d) => (d.state === 'stopped' ? 'The fleet is stopped; pause changes nothing (/fleet resume to run again).'
    : `The fleet is paused: no new launches, and local jobs hold at their next tool boundary, ${LASTS}.`),
  resume: (d) => `The fleet is ${d.state === 'running' ? 'running' : String(d.state)}.`,
  stop: (d) => `The fleet is stopped: no new launches; ${Number(d.stopping)} local job(s) stopping with a handoff, until /fleet resume (a fleetd restart keeps it).`,
  gc: (d) => {
    const s = isObject(d.stale) ? d.stale : {}
    return `gc: ${Number(d.retention)} artifact dir(s) past retention removed; ${Number(s.marked)} pipeline(s) marked stale, `
      + `${Number(s.cancelled)} cancelled; ${Number(d.incoming)} push quarantine dir(s) pruned.`
  },
  endpoints: (d) => {
    const models = isObject(d.models) ? Object.entries(d.models).map(([m, v]) => `${m}${isObject(v) && typeof v.state === 'string' ? ` (${v.state})` : ''}`) : []
    const key = isObject(d.key) ? (d.key.ok === true ? '; router key ok' : `; router key: ${String(d.key.message)}`) : ''
    const h = isObject(d.health) ? d.health : {}
    const health = `${String(h.state)}${typeof h.message === 'string' ? ` (${h.message})` : ''}`
    return `llama-router: ${health} since ${when(d.since)}${key}.${models.length > 0 ? `\nModels: ${models.join(', ')}.` : ''}`
  },
  token: (d) => {
    const rows = Array.isArray(d.accounts) ? d.accounts.filter(isObject) : []
    if (rows.length === 0) return 'No Anthropic accounts.'
    return rows.map((t) => {
      const parts = [t.present === true ? 'token present' : `no usable token${typeof t.refused === 'string' ? ` (${t.refused})` : ''}`]
      if (typeof t.expiresAt === 'number') parts.push(`expires ${when(t.expiresAt)}${t.expiring === true ? ' (soon: fleet token set at the fleet host)' : ''}`)
      if (typeof t.down === 'string') parts.push(`down: ${t.down}`)
      return `${String(t.account)}: ${parts.join(', ')}`
    }).join('\n')
  },
}
