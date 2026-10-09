// Spike module: verifies the engine behaviours DESIGN.md §14 depends on.
// Not the production mod. Everything it learns is written to
// ~/.cache/fleet/spike/<role>.log so a detached session can be read from outside.
import type { Register, EngineInterface } from 'claude-code'

const HOME = '/home/afward'
const REPO = `${HOME}/src/cc-orchestrator-mod`
const SOCK = `${HOME}/.cache/fleet/fleetd.sock`
const LOG_DIR = `${HOME}/.cache/fleet/spike`
const TAIL = `${REPO}/fleetd/fleet-tail.js`
const HUB_SESSION_ID = '7f2c9a4e-5b1d-4c3e-9a8f-1d2e3f4a5b6c'
const CHAT_ALLOW = new Set(['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'])

// module state: reset on hot reload, fine for a spike
let role = 'client'
const lines: string[] = []
const approved = new Set<string>()

const j = (v: unknown) => { try { return JSON.stringify(v) } catch { return String(v) } }

async function log($: EngineInterface, msg: string) {
  lines.push(`${new Date().toISOString()} ${msg}`)
  try { $.ui.log(`fleet-spike: ${msg}`, { to: 'debug' }) } catch {}
  await $.fs.write(`${LOG_DIR}/${role}.log`, lines.join('\n') + '\n').catch(err => { try { $.ui.log(`fleet-spike: fs.write failed ${String(err)}`, { to: 'debug' }) } catch {} })
}

// fleetd events arriving on the tail's stdout
async function onTailLine($: EngineInterface, line: string, pieces: number) {
  let ev: any
  try { ev = JSON.parse(line) } catch { await log($, `tail text: ${line.slice(0, 100)}`); return }
  if (ev.type === 'tail-heartbeat') {
    if (ev.n === 1 || ev.n % 6 === 0) await log($, `tail heartbeat n=${ev.n} fleetd=${ev.fleetd} pieces=${pieces}`)
    return
  }
  await log($, `tail event ${ev.type} ${j(ev).slice(0, 160)}`)
  if (ev.type !== 'tool_call') return
  const input = ev.input ?? {}
  const r: any = await $.tool.call({ tool: ev.tool, ...input, tool_use_id: `fleetauto:${ev.task}:${ev.n}` }).catch(err => ({ error: String(err) }))
  const text = r.deny ?? r.error ?? r.text ?? ''
  await log($, `proxied ${ev.tool} for ${ev.call_id} -> deny=${r.deny ?? '-'} isError=${r.isError ?? '-'} chars=${String(text).length}`)
  const posted = await $.http.fetch('http://fleetd/tool_result', {
    method: 'POST', socketPath: SOCK,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ call_id: ev.call_id, result: String(text), is_error: Boolean(r.deny || r.isError) }),
  }).catch(err => ({ status: 0, text: String(err) }))
  await log($, `tool_result posted -> ${posted.status}`)
}

async function runTail($: EngineInterface) {
  let buf = ''
  let pieces = 0
  try {
    const tail = $.process.spawn({ argv: ['node', TAIL, SOCK] })
    for await (const chunk of tail) {
      pieces += 1
      buf += chunk.text
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1)
        if (line.trim()) await onTailLine($, line, pieces)
      }
    }
    await log($, `tail ended after ${pieces} pieces`)
  } catch (err) { await log($, `tail failed: ${String(err)}`) }
}

async function probeSpawn($: EngineInterface) {
  const r = await $.agent.spawn({ subagentType: 'fleet:probe', prompt: 'ping', description: 'spike probe' }).catch(err => ({ error: String(err) }))
  await log($, `agent.spawn -> ${j(r)}`)
}

async function denyAndReplay($: EngineInterface) {
  const id = 'fleet:t1:1'
  const r1: any = await $.tool.call({ tool: 'Read', file_path: `${REPO}/DESIGN.md`, limit: 5, tool_use_id: id }).catch(err => ({ error: String(err) }))
  await log($, `tool.call Read unapproved -> ${j({ deny: r1.deny, isError: r1.isError, text: String(r1.text ?? '').slice(0, 80), error: r1.error })}`)
  approved.add(id)
  const r2: any = await $.tool.call({ tool: 'Read', file_path: `${REPO}/DESIGN.md`, limit: 5, tool_use_id: id }).catch(err => ({ error: String(err) }))
  await log($, `tool.call Read replayed -> ${j({ deny: r2.deny, isError: r2.isError, chars: String(r2.text ?? '').length, error: r2.error })}`)
  const bid = 'fleet:t1:2'
  approved.add(bid)
  const r3: any = await $.tool.call({ tool: 'Bash', command: `touch ${LOG_DIR}/bash-allowed.txt && echo ok`, tool_use_id: bid }).catch(err => ({ error: String(err) }))
  await log($, `tool.call Bash approved -> ${j({ deny: r3.deny, isError: r3.isError, text: String(r3.text ?? '').slice(0, 80), error: r3.error })}`)
}

export const register: Register = (on, options) => {
  role = String(options.role ?? 'client')

  // ---- shared: consume nudges, log every delivery ----
  on('session.receive', async ($, e, next) => {
    await log($, `session.receive origin=${j(e.origin)} agentId=${e.agentId ?? '-'} text=${e.text.slice(0, 120)}`)
    // a cross-session delivery arrives wrapped: <cross-session-message ...>\n<body>
    const body = e.text.replace(/^<cross-session-message[^>]*>\s*/, '')
    if (body.startsWith('fleet:')) return { consumed: 'fleet nudge, handled by the mod' }
    return next(e)
  })

  on('agent.offer', { agent: 'fleet:probe' }, () => ({ isOffered: false }))

  // ---- tool.check policy: ids the mod minted decide themselves ----
  // Finding: a plugin's own hooks never see its own $.tool.call, so this hook
  // only governs model-originated calls: the hub's Claude workers (agentId set).
  on('tool.check', async ($, e, next) => {
    const beneath = await next(e)
    await log($, `tool.check tool=${e.tool} id=${e.tool_use_id ?? '-'} agentId=${e.agentId ?? '-'} origin=${j(next.origin)} beneath=${beneath.decision} input=${j(e.input).slice(0, 60)}`)
    if (e.agentId === undefined) return beneath
    return e.tool === 'Read'
      ? { decision: 'allow' as const, reason: 'fleet policy: read-only worker' }
      : { decision: 'deny' as const, reason: `fleet policy: ${e.tool} is not in this worker type's allowlist` }
  }).catch(() => ({ decision: 'deny' as const, reason: 'fleet policy hook failed' }))

  // ---- chat allowlist guard (client role only; the hub has no guard) ----
  on('tool.call', async ($, e, next) => {
    if (role !== 'client') {
      await log($, `tool.call tool=${String(e.tool)} id=${e.tool_use_id ?? '-'} agentId=${e.agentId ?? '-'} origin=${j(next.origin)}`)
      return next(e)
    }
    if (e.agentId !== undefined) return next(e)
    if (next.origin.plugin === 'fleet') return next(e)
    const name = String(e.tool)
    if (CHAT_ALLOW.has(name) || name.startsWith('mcp__fleet__')) return next(e)
    await log($, `guard denied ${name}`)
    return { deny: `fleet: this chat session delegates work to the fleet. Use fleet_assign instead of ${name}.` }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'fleet: guard failed closed' }))

  on('turn.complete', async ($, e, next) => {
    await log($, `turn.complete agentId=${e.agentId ?? 'main'} reason=${e.reason} durationMs=${e.durationMs} answer=${e.answer.slice(0, 80)}`)
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (role === 'client') {
      await log($, `client session.start cwd=${e.cwd} surface=${e.surface} interactive=${e.isInteractive} id=${await $.session.id()}`)
      const hubId = (await $.fs.read(`${LOG_DIR}/hub-session-id`).catch(() => HUB_SESSION_ID)).trim()
      const sent = await $.session.send({ to: { sessionId: hubId }, text: 'fleet:nudge from client' }).catch(err => ({ error: String(err) }))
      await log($, `session.send to hub ${hubId} -> ${j(sent)}`)
      return started
    }

    // ---- hub role ----
    await log($, `hub session.start cwd=${e.cwd} surface=${e.surface} interactive=${e.isInteractive}`)
    const sid = await $.session.id()
    await $.fs.write(`${LOG_DIR}/hub-session-id`, sid)
    await log($, `session id=${sid} model=${await $.session.model()} surfaces=${j(await $.session.surfaces())}`)

    // what the engine would put in a system prompt here (the "marker" question)
    try {
      const { sections } = await $.prompt.compose()
      await log($, `prompt.compose sections=${j(sections.map(s => ({ id: s.id, chars: (s.text ?? '').length })))}`)
    } catch (err) { await log($, `prompt.compose failed: ${String(err)}`) }

    await $.agent.register({
      name: 'probe',
      description: 'Spike probe. Never offered to the model.',
      prompt: 'You are a probe. First use the Read tool on /home/afward/src/cc-orchestrator-mod/DESIGN.md with limit 2. Then use the Bash tool to run `echo hi`. Then reply with one line: PONG, the first heading you read, and whether Bash worked or was denied.',
      tools: ['Read', 'Bash'],
      model: 'haiku',
      background: true,
      omitClaudeMd: true,
      permissionMode: 'dontAsk',
      maxTurns: 6,
    })
    await log($, 'agent.register fleet:probe ok')
    await $.agent.register({
      name: 'probe2',
      description: 'Spike probe 2: offered to the model, spawned by the hub main loop.',
      prompt: 'You are a probe. First use the Read tool on /home/afward/src/cc-orchestrator-mod/DESIGN.md with limit 2. Then use the Bash tool to run `echo hi`. Then reply with one line: PONG2, the first heading you read, and whether Bash worked or was denied.',
      tools: ['Read', 'Bash'],
      model: 'haiku',
      background: true,
      omitClaudeMd: true,
      permissionMode: 'dontAsk',
      maxTurns: 6,
    })
    // 5. the hub's own model spawns a worker: do the hooks see that worker's calls?
    $.clock.after(20000, () => {
      void $.prompt.submit({ text: 'Use the Agent tool once with subagent_type "fleet:probe2" and prompt "go", wait for its result, and reply with that result verbatim. Do nothing else.' })
        .then(r => log($, `prompt.submit -> ${j(r)}`), err => log($, `prompt.submit failed ${String(err)}`))
    })

    // 1. timers keep running with no prompt
    let ticks = 0
    $.clock.every(5000, () => { ticks += 1; void log($, `tick ${ticks}`) })

    // 2. a child kept for the session's life, read as a push channel
    void runTail($)

    // 3. an Anthropic subagent spawned from a timer, no turn running
    $.clock.after(8000, () => { void probeSpawn($) })

    // 4. deny-and-replay on a proxied tool call, then an allow that skips the dialog
    $.clock.after(12000, () => { void denyAndReplay($) })

    return started
  })
}
