// Spike fleetd: Unix-socket HTTP + SQLite + one streaming local-model loop whose
// tool calls are proxied to the hub mod. Node 22, no dependencies.
import http from 'node:http'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const HOME = process.env.HOME
const SOCK = process.argv[2] ?? `${HOME}/.cache/fleet/fleetd.sock`
const DB_PATH = `${HOME}/.cache/fleet/fleetd.sqlite`
const ENDPOINT = process.env.FLEET_ENDPOINT ?? 'http://localhost:11434/v1'

fs.mkdirSync(`${HOME}/.cache/fleet`, { recursive: true })
if (process.env.FLEET_FRESH) fs.rmSync(DB_PATH, { force: true })
const db = new DatabaseSync(DB_PATH)
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, prompt TEXT, model TEXT, state TEXT, result TEXT, stats TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, type TEXT, payload TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS tool_calls(id TEXT PRIMARY KEY, task INTEGER, n INTEGER, tool TEXT, input TEXT, result TEXT, state TEXT);
`)

const log = (...a) => console.log(new Date().toISOString(), ...a)
const waiters = new Map()      // call_id -> resolve(result)
const eventWaiters = new Set() // long-poll resolvers

function emit(type, payload) {
  db.prepare('INSERT INTO events(type,payload,created_at) VALUES(?,?,?)').run(type, JSON.stringify(payload), new Date().toISOString())
  for (const w of eventWaiters) w()
  eventWaiters.clear()
}
const eventsSince = since => db.prepare('SELECT id,type,payload FROM events WHERE id>? ORDER BY id').all(since)
  .map(r => ({ id: r.id, type: r.type, ...JSON.parse(r.payload) }))

const TOOLS = [{
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a text file by absolute path. Returns its contents with line numbers.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer', description: 'max lines' } }, required: ['path'] },
  },
}]

async function runTask(task) {
  const stats = { started: Date.now(), ttft_ms: null, chunks: 0, output_chars: 0, reasoning_chars: 0, tool_calls: 0, turns: 0, turn_ms: [] }
  const messages = [
    { role: 'system', content: 'You are a worker. Use read_file when you need a file. Answer briefly.' },
    { role: 'user', content: task.prompt },
  ]
  let n = 0
  for (let turn = 0; turn < 6; turn++) {
    stats.turns++
    const t0 = Date.now()
    let res
    try {
      res = await fetch(`${ENDPOINT}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: task.model, messages, tools: TOOLS, stream: true, max_tokens: 1024, reasoning_effort: 'low', stream_options: { include_usage: true } }),
      })
    } catch (err) { return finish(task, 'failed', `fetch: ${err}`, stats) }
    if (!res.ok) return finish(task, 'failed', `HTTP ${res.status} ${await res.text()}`, stats)
    let content = '', reasoning = '', finish_reason = null, buf = ''
    const toolCalls = []
    const reader = res.body.getReader(); const dec = new TextDecoder()
    while (true) {
      const { value, done } = await reader.read(); if (done) break
      buf += dec.decode(value, { stream: true })
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim(); if (data === '[DONE]') continue
        let obj; try { obj = JSON.parse(data) } catch { continue }
        stats.chunks++
        if (stats.ttft_ms === null) stats.ttft_ms = Date.now() - t0
        if (obj.usage) stats.usage = obj.usage
        const ch = obj.choices?.[0]; if (!ch) continue
        const d = ch.delta ?? {}
        if (d.content) { content += d.content; stats.output_chars += d.content.length }
        const r = d.reasoning_content ?? d.reasoning
        if (r) { reasoning += r; stats.reasoning_chars += r.length }
        if (d.tool_calls) for (const tc of d.tool_calls) {
          const i = tc.index ?? 0
          toolCalls[i] ??= { id: tc.id ?? `call_${i}`, type: 'function', function: { name: '', arguments: '' } }
          if (tc.id) toolCalls[i].id = tc.id
          if (tc.function?.name) toolCalls[i].function.name += tc.function.name
          if (tc.function?.arguments) toolCalls[i].function.arguments += tc.function.arguments
        }
        if (ch.finish_reason) finish_reason = ch.finish_reason
      }
    }
    stats.turn_ms.push(Date.now() - t0)
    log(`task ${task.id} turn ${turn} finish=${finish_reason} tool_calls=${toolCalls.length} content=${content.length}c reasoning=${reasoning.length}c`)
    if (toolCalls.length === 0) return finish(task, 'done', content, stats)
    messages.push({ role: 'assistant', content: content || null, tool_calls: toolCalls })
    for (const tc of toolCalls) {
      n++; stats.tool_calls++
      let args = {}; try { args = JSON.parse(tc.function.arguments || '{}') } catch {}
      const call_id = `${task.id}:${n}`
      const input = tc.function.name === 'read_file'
        ? { file_path: args.path, ...(args.limit ? { limit: args.limit } : {}) }
        : args
      db.prepare('INSERT INTO tool_calls(id,task,n,tool,input,state) VALUES(?,?,?,?,?,?)').run(call_id, task.id, n, 'Read', JSON.stringify(input), 'pending')
      const t1 = Date.now()
      const result = await new Promise(resolve => { waiters.set(call_id, resolve); emit('tool_call', { call_id, task: task.id, n, tool: 'Read', input }) })
      log(`task ${task.id} tool ${call_id} answered in ${Date.now() - t1}ms error=${result.is_error}`)
      db.prepare('UPDATE tool_calls SET result=?, state=? WHERE id=?').run(result.result, result.is_error ? 'error' : 'done', call_id)
      messages.push({ role: 'tool', tool_call_id: tc.id, content: result.result })
    }
  }
  finish(task, 'failed', 'turn limit', stats)
}

function finish(task, state, result, stats) {
  stats.total_ms = Date.now() - stats.started
  db.prepare('UPDATE tasks SET state=?, result=?, stats=? WHERE id=?').run(state, String(result), JSON.stringify(stats), task.id)
  log(`task ${task.id} ${state} in ${stats.total_ms}ms ttft=${stats.ttft_ms}ms`)
  emit('task_event', { task: task.id, state, result: String(result).slice(0, 400), stats })
}

const readBody = async req => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {} }
const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fleetd')
  try {
    if (req.method === 'POST' && url.pathname === '/attach') { const b = await readBody(req); log('attach', JSON.stringify(b)); return send(res, 200, { ok: true }) }
    if (req.method === 'POST' && url.pathname === '/task') {
      const b = await readBody(req)
      const r = db.prepare('INSERT INTO tasks(prompt,model,state,created_at) VALUES(?,?,?,?)').run(b.prompt, b.model ?? 'Qwen3.8-Flash-Next', 'running', new Date().toISOString())
      const task = { id: Number(r.lastInsertRowid), prompt: b.prompt, model: b.model ?? 'Qwen3.8-Flash-Next' }
      void runTask(task)
      return send(res, 200, { id: task.id })
    }
    if (req.method === 'POST' && url.pathname === '/tool_result') {
      const b = await readBody(req)
      const w = waiters.get(b.call_id); waiters.delete(b.call_id)
      if (!w) return send(res, 404, { error: 'no such pending call' })
      w(b); return send(res, 200, { ok: true })
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const since = Number(url.searchParams.get('since') ?? 0)
      let evs = eventsSince(since)
      if (evs.length === 0 && url.searchParams.get('wait')) {
        await new Promise(resolve => { const t = setTimeout(resolve, 25000); eventWaiters.add(() => { clearTimeout(t); resolve() }) })
        evs = eventsSince(since)
      }
      return send(res, 200, evs)
    }
    if (req.method === 'GET' && url.pathname === '/poll_work') {
      return send(res, 200, eventsSince(Number(url.searchParams.get('since') ?? 0)).filter(e => e.type === 'tool_call' && waiters.has(e.call_id)))
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      return send(res, 200, { tasks: db.prepare('SELECT id,state,model,result,stats FROM tasks ORDER BY id').all(), pending: [...waiters.keys()] })
    }
    send(res, 404, { error: 'no route' })
  } catch (err) { send(res, 500, { error: String(err) }) }
})

fs.rmSync(SOCK, { force: true })
server.listen(SOCK, () => log(`fleetd listening on ${SOCK}, endpoint ${ENDPOINT}`))
process.on('SIGTERM', () => { server.close(); fs.rmSync(SOCK, { force: true }); process.exit(0) })
