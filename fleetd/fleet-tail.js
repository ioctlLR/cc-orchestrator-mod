// Spike tail client: the hub mod spawns this and reads its stdout as a push
// channel. Long-polls fleetd's /events (no 30 s cap here) and prints each event
// as one JSON line; prints a heartbeat so the hub can tell it is alive.
import http from 'node:http'

const SOCK = process.argv[2]
let since = 0, n = 0, fleetd = false

const get = path => new Promise((resolve, reject) => {
  const req = http.request({ socketPath: SOCK, path, method: 'GET', timeout: 30000 }, res => {
    let s = ''; res.on('data', c => { s += c }); res.on('end', () => resolve({ status: res.statusCode, text: s }))
  })
  req.on('error', reject)
  req.on('timeout', () => req.destroy(new Error('timeout')))
  req.end()
})

setInterval(() => { n += 1; console.log(JSON.stringify({ type: 'tail-heartbeat', n, fleetd, since })) }, 2000)

;(async () => {
  for (;;) {
    try {
      const r = await get(`/events?since=${since}&wait=1`)
      fleetd = true
      for (const ev of JSON.parse(r.text)) { since = Math.max(since, ev.id); console.log(JSON.stringify(ev)) }
    } catch {
      fleetd = false
      await new Promise(r => setTimeout(r, 2000))
    }
  }
})()
