// Spike gate: a sibling plugin whose hooks see what the fleet plugin's own
// hooks cannot (the engine skips a plugin's hooks on everything its own code
// raised, including the whole loop of a worker it spawned).
import type { Register, EngineInterface } from 'claude-code'

const LOG = '/home/afward/.cache/fleet/spike/gate.log'
const lines: string[] = []
const j = (v: unknown) => { try { return JSON.stringify(v) } catch { return String(v) } }

async function log($: EngineInterface, msg: string) {
  lines.push(`${new Date().toISOString()} ${msg}`)
  try { $.ui.log(`fleet-warden: ${msg}`, { to: 'debug' }) } catch {}
  await $.fs.write(LOG, lines.join('\n') + '\n').catch(() => {})
}

export const register: Register = on => {
  on('tool.call', async ($, e, next) => {
    await log($, `tool.call tool=${String(e.tool)} id=${e.tool_use_id ?? '-'} agentId=${e.agentId ?? '-'} origin=${j(next.origin)}`)
    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'fleet-warden: failed closed' }))

  on('tool.check', async ($, e, next) => {
    const beneath = await next(e)
    await log($, `tool.check tool=${e.tool} id=${e.tool_use_id ?? '-'} agentId=${e.agentId ?? '-'} origin=${j(next.origin)} beneath=${beneath.decision}${beneath.reason ? ' (' + beneath.reason.slice(0, 60) + ')' : ''}`)
    if (next.origin.plugin !== 'fleet') return beneath
    if (e.tool === 'Agent') {
      // $.agent.spawn is an Agent tool call: only fleet's own types may be spawned
      const type = String((e.input as any)?.subagent_type ?? '')
      return type.startsWith('fleet:')
        ? { decision: 'allow' as const, reason: 'fleet-warden: fleet agent type' }
        : { decision: 'deny' as const, reason: `fleet-warden: ${type || 'unnamed'} is not a fleet agent type` }
    }
    if (e.agentId !== undefined) {
      // a worker loop the fleet plugin spawned: read-only for this spike
      return e.tool === 'Read'
        ? { decision: 'allow' as const, reason: 'fleet-warden: read-only worker' }
        : { decision: 'deny' as const, reason: `fleet-warden: ${e.tool} is not in this worker type's allowlist` }
    }
    // the fleet plugin's own proxied call ($.session.send is a SendMessage call)
    return e.tool === 'Read' || e.tool === 'Bash' || e.tool === 'SendMessage'
      ? { decision: 'allow' as const, reason: 'fleet-warden: proxied call approved by policy' }
      : { decision: 'deny' as const, reason: 'fleet-warden: proxied tool not allowed' }
  }).catch(() => ({ decision: 'deny' as const, reason: 'fleet-warden: failed closed' }))
}
