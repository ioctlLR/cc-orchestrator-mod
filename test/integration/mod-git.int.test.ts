// 4f end to end (STEP-4-PLAN 4f, 4h; DESIGN §2b "The owner pushes" and "Git through fleetd", §4
// Merge; G63, G68, G119–G121, G139, G147, G153): the client mod's push before create_task and its
// fast-forward after a `build` merge, against real git, a bare clone made by fleetd's own
// `project_add`, the real helper (`fleetd/bin/git-remote-fleet`) and fleetd's own SocketServer
// answering attach, poll_wakes (with ff requests queued by fleetd's WakeQueue) and git_stream.
// Run from the repo root:  PATH=/usr/bin:$PATH node --import tsx --test test/integration/mod-git.int.test.ts
//
// Why here and not a `claude plugin test` file: fleetd's server needs Node (net, http, child
// processes), zod and node:sqlite, and the kit's environment has none of them (fake-fleetd.ts's
// header: zod cannot load there); the kit also runs no host command (its `process.run` is whatever
// the test answers). The mod's modules are plain TypeScript importing only types from
// 'claude-code', so node:test can host both halves: the mod's tools.ts, attach.ts, socket.ts and
// git.ts run unchanged on a hand-made `$` (below) and a fake `on` that keeps the hooks they add.
// The ruling that node:test files never live under mod/ puts this file at the root's test/.
//
// The `$` (what the engine's API says, in the parts these modules use):
//   process.run(argv, { cwd, env, stdin, timeoutMs })  a real child; `env` is set over the host's
//     environment (HOST below), exactly as ProcessRunInit's doc says; rejects when it cannot start
//     or outlives timeoutMs (30 s by default). Every call is recorded with its init.
//   http.fetch(url, { method, headers, body, socketPath })  node:http on the socket, one connection
//     per request (fleetd reads peer credentials once per connection); rejects on a refused connect.
//   state.get/set  one map per session; a dispatch may read a stale view of it (G139's case).
//   session.id/cwd, env.get (from HOST), clock.every (fired by the test), ui.toast/status, prompt.submit.
// HOST is the person's environment: test git config, a PATH holding node, git and a fake `getent`
// that knows no `fleet` user (so the helper never finds a real fleetd on this host), and no
// FLEET_SOCKET. Only the production row (P1) has the helper's dir on HOST's PATH.
//
// The seam (G153; git.test.ts N1–N3): every push and `fetch fleet` runs with init.env exactly
// { FLEET_SOCKET: <socket option> } plus, with G160's `helper` option (ruled; validated as git.test.ts N4 says), PATH =
// `<helper>:<HOST PATH>`. Rows E1–E8 run as a dev checkout would: the helper is NOT on HOST's PATH
// and the option names `fleetd/bin`. P1 runs as production: the helper on PATH, no option.
//
// Rows:
//  E1  fleet_assign from a folder inside the checkout (G120): one push of the full refspec lands
//      the target in fleetd's clone before create_task reaches fleetd (the clone's ref, read when
//      fleetd's create_task runs, is the checkout's head); the tool answers with the root id.
//  E2  fleetd down when the session starts: fleet_assign answers "not reachable" and no host
//      command runs; the clone is untouched (seam 2, "unreachable before any push").
//  E3  E2 then fleetd back: the retry attaches, and the next fleet_assign pushes before create_task.
//  E4  the start attach refused, nothing attached: fleet_assign attaches first, then pushes, then
//      create_task (G147).
//  E5  the tool's dispatch shows no attachment in $.state while the module holds one (a retry in
//      another dispatch attached): the push still runs before create_task (G139).
//  E6  behind (fleet's clone has a `build` merge the checkout lacks): the push is rejected, the
//      fast-forward runs first (fetch, merge --ff-only refs/remotes/fleet/main), then create_task;
//      at create_task the checkout's main is fleet's.
//  E7  an ff request from fleetd's WakeQueue after a `build` merge: the checkout fast-forwards
//      from refs/remotes/fleet/main, and ff_done reaches fleetd's store (outcome ff, head fleet's).
//  E8  the same with the target's tree dirty: nothing moves, outcome dirty, the person is told
//      naming the target (G121).
//  E9  the clone unreachable at the fetch (fleetd refuses the stream): nothing moves and nothing is
//      reported, the request stays open; on fleetd's resend once the clone is back: ff (G119).
//  P1  production shape: the helper on HOST's PATH, no `helper` option: E1's push lands.
//  Every row: each push and fetch carries the env of the seam, nothing else; no command forces.
//
// What fails today: every row that reaches git (all but E2): git.ts passes no env, so the helper
// (when git finds it at all: not on HOST's PATH in E1–E9) has no FLEET_SOCKET and no fleet user,
// and exits 128; the push is refused and nothing is created, and fetches fail.

import { describe, it, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { SocketServer, type ServerDeps } from '../../fleetd/src/socket/server.ts'
import { projectAddCall } from '../../fleetd/src/socket/handlers/project-add.ts'
import { ensureGitconfig } from '../../fleetd/src/git/env.ts'
import { paths, type Paths } from '../../fleetd/src/daemon/paths.ts'
import type { PeerCred } from '../../fleetd/src/socket/protocol.ts'
import { realClock } from '../../fleetd/src/util/clock.ts'
import { WakeQueue } from '../../fleetd/src/wakes/queue.ts'
import type { FleetConfig } from '../../fleetd/src/config/types.ts'
import type { Store } from '../../fleetd/src/store/store.ts'
import { tmpDir } from '../../fleetd/test/helpers/tmp.ts'
import { memoryStore } from '../../fleetd/test/helpers/store.ts'
import { FLEET_UID, PEERS, call, loadHarnessConfig, stubCalls } from '../../fleetd/test/helpers/socket-client.ts'
import { assertGitThroughFleetd, commit, gitTry, helperPath, hooksDir, scaf, sh, testGitEnv, until } from '../../fleetd/test/helpers/git-repo.ts'

import { registerTools } from '../../mod/hooks/client/tools.ts'
import { registerAttach, startAttachment } from '../../mod/hooks/client/attach.ts'
import { ffBody } from '../../mod/hooks/client/git.ts'
import type { FleetOptions } from '../../mod/hooks/options.ts'

const HELPER_DIR = path.dirname(helperPath())
const MERGE_FIXTURE = path.resolve(import.meta.dirname, '../../fleetd/test/fixtures/config/basic/projects/local/afward/scratch.merge.json')
const ASSIGN = 'mcp__fleet__fleet_assign'
const REFSPEC = 'refs/heads/main:refs/heads/main'

before(() => { assertGitThroughFleetd() })

// ---- the host -----------------------------------------------------------------------------------

/** A dir with a fake `getent` that knows no `fleet` user (exit 2, as getent does for a missing key). */
function fakeBin(root: string): string {
  const bin = path.join(root, 'host-bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'getent'), '#!/bin/sh\nexit 2\n', { mode: 0o755 })
  return bin
}

/** The person's environment: test git config, no FLEET_SOCKET, and a PATH with or without the helper. */
function hostEnv(root: string, helperOnPath: boolean): Record<string, string> {
  const dirs = [fakeBin(root), ...(helperOnPath ? [HELPER_DIR] : []), path.dirname(process.execPath), '/usr/bin', '/bin']
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...testGitEnv(), HOME: path.join(root, 'home'), PATH: dirs.join(':') })) if (v !== undefined) env[k] = v
  fs.mkdirSync(env.HOME!, { recursive: true })
  if (!helperOnPath) {
    for (const d of dirs) assert.ok(!fs.existsSync(path.join(d, 'git-remote-fleet')), `git-remote-fleet is on the host PATH at ${d}`)
  }
  return env
}

// ---- fleetd -------------------------------------------------------------------------------------

type Arrival = { cloneMain: string | null; checkoutMain: string | null; account: string | undefined; body: unknown }

interface World {
  root: string; p: Paths; socket: string; store: Store; queue: WakeQueue
  key: string; clone: string; checkout: string; cwd: string
  /** The peer the next connection reports; null makes peerCred throw. */
  peer: PeerCred | null
  /** create_task as fleetd's handler saw it, with the clone's and checkout's main at that moment. */
  arrivals: Arrival[]
  /** `fleetd:<call>` as each request is sent, `git:<sub>` as each command starts, `fleetd-ran:create_task`. */
  log: string[]
  stop: () => Promise<void>
  restart: () => Promise<void>
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c().catch(() => undefined) })

const refOf = (dir: string, ref: string): string | null => gitTry(dir, ['rev-parse', '--verify', '-q', ref]).stdout.trim() || null

let seq = 0

/** fleetd's server with the project added by its own project_add, a merge file naming main, and the checkout's `fleet::<key>` remote. */
async function world(o: { seedClone?: boolean } = {}): Promise<World> {
  const root = fs.realpathSync(tmpDir('mod-git-e2e-'))
  let cfg: FleetConfig = loadHarnessConfig(root)
  const configDir = path.join(root, 'config')
  const state = path.join(root, 'state')
  fs.mkdirSync(state)
  const socket = path.join(root, 'run', 'fleetd.sock')
  const p = paths({ stateDir: state, configDir, socket, projects: path.join(state, 'projects') })
  await ensureGitconfig(p)
  const store = memoryStore(realClock)
  const repo = `widget${++seq}`
  const key = `local/o/${repo}`
  const co = scaf(path.join(root, 'src', repo), { files: { 'a.txt': 'a\n', 'web/app.txt': 'app\n' } })
  const w = {
    root, p, socket, store, queue: new WakeQueue(store), key, clone: path.join(p.projects, 'local', 'o', repo),
    checkout: co.dir, cwd: path.join(co.dir, 'web'), peer: PEERS.owner, arrivals: [], log: [],
  } as unknown as World

  const createTask = stubCalls([]).find(c => c.name === 'create_task')!
  const deps: ServerDeps = {
    store, config: { current: () => cfg, on: () => {}, close: () => {} } as ServerDeps['config'], clock: realClock, fleetUid: FLEET_UID, dev: false,
    peerCred: (): PeerCred => { if (w.peer === null) throw new Error('no creds'); return w.peer },
    calls: [
      projectAddCall({ paths: p, configDir, config: () => cfg }),
      {
        ...createTask,
        handler: (req: unknown, ctx: { actingAccount?: string }) => {
          w.log.push('fleetd-ran:create_task')
          w.arrivals.push({ cloneMain: refOf(w.clone, 'refs/heads/main'), checkoutMain: refOf(w.checkout, 'refs/heads/main'), account: ctx.actingAccount, body: req })
          return { root: 42 }
        },
      },
    ],
    gitStream: { paths: p, hooksDir: hooksDir() },
  } as ServerDeps
  let server = new SocketServer(deps)
  await server.listen(socket)
  w.stop = async () => { await server.close() }
  w.restart = async () => { server = new SocketServer(deps); await server.listen(socket) }
  cleanups.push(async () => { await server.close().catch(() => undefined); store.close() })

  const r = await call(socket, 'project_add', { source: 'local', org: 'o', repo, account: 'owner', checkout: co.dir, object_format: 'sha1', branch: 'main' })
  assert.equal(r.status, 200, `project_add: ${r.text}`)
  const remote = (r.json as { data?: { remote?: unknown } } | undefined)?.data?.remote
  assert.equal(typeof remote, 'string', `project_add answered no remote: ${r.text}`)
  // The owner's merge file: attach answers its target as project_target. project_add writes none,
  // so until the owner writes one a fleet_assign pushes nothing (G161, proposed: the mod says so,
  // or project add seeds `target`); this fixture stands for the owner's file.
  fs.copyFileSync(MERGE_FIXTURE, path.join(configDir, 'projects', 'local', 'o', `${repo}.merge.json`))
  cfg = loadHarnessConfig(root)
  const proj = cfg.projects.get(key as never) as { checkout?: string; merge?: { target?: string } } | undefined
  assert.equal(proj?.checkout, co.dir, 'the config does not list the project at the checkout')
  assert.equal(proj?.merge?.target, 'main', 'the merge file was not loaded')
  if (o.seedClone) sh(co.dir, ['push', '-q', w.clone, 'main'])   // by path, off the server's path
  sh(co.dir, ['remote', 'add', 'fleet', remote as string])   // what `fleet project add` sets: fleet::<key>
  return w
}

/** A `build` merge landing in fleet's clone, as fleetd's merge would: a commit on main, made with plain git as `fleet`. */
function fleetMerge(w: World, files: Record<string, string>): string {
  const work = path.join(w.root, `fleet-work-${Math.random().toString(36).slice(2)}`)
  sh(w.root, ['clone', '-q', w.clone, work])
  const head = commit(work, files, 'fleet: build merge')
  sh(work, ['push', '-q', w.clone, 'main'])
  assert.equal(refOf(w.clone, 'refs/heads/main'), head)
  return head
}

// ---- the mod on a hand-made engine --------------------------------------------------------------

type Run = { argv: string[]; init: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number } | undefined; exitCode: number | null; stderr: string }
type Hook = (...a: any[]) => any
type Session = {
  options: FleetOptions
  host: Record<string, string>
  runs: Run[]
  told: string[]
  hooks: Map<string, Hook>
  /** poll_wakes answers received. */
  polls: () => number
  start: () => Promise<void>
  /** fleet_assign as the model calls it; `stale` reads $.state as it was at that snapshot. */
  assign: (stale?: Map<string, unknown>) => Promise<{ result?: string; deny?: string }>
  snapshot: () => Map<string, unknown>
  attachment: () => unknown
  /** Fires every live timer once (the poll, or the retry while not attached). */
  fire: () => void
  end: () => Promise<void>
}

function session(w: World, o: { helperOption: boolean; helperOnPath?: boolean }): Session {
  const host = hostEnv(w.root, o.helperOnPath === true)
  const options = {
    role: 'client', socket: w.socket, account: '', issue: '', task: '', attempt: 0, git: false,
    ...(o.helperOption ? { helper: HELPER_DIR } : {}),
  } as FleetOptions
  const sessionId = `e2e-${Math.random().toString(36).slice(2)}`
  const live = new Map<string, unknown>()
  const runs: Run[] = []
  const told: string[] = []
  const hooks = new Map<string, Hook>()
  const timers = new Set<{ fn: () => void; live: boolean }>()
  let polls = 0
  const k = (n: { plugin: string; key: string }) => `${n.plugin}.${n.key}`

  const run = (argv: readonly string[], init?: Run['init']): Promise<unknown> => new Promise((resolve, reject) => {
    w.log.push(`git:${argv[0] === 'git' && argv[1] === '-C' ? argv[3] : argv[0]}`)
    const rec: Run = { argv: [...argv], init: init === undefined ? undefined : { ...init, ...(init.env ? { env: { ...init.env } } : {}) }, exitCode: null, stderr: '' }
    runs.push(rec)
    const c = spawn(argv[0]!, argv.slice(1), { cwd: init?.cwd ?? w.cwd, env: { ...host, ...(init?.env ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    c.stdout.on('data', (d) => (stdout += d))
    c.stderr.on('data', (d) => (stderr += d))
    const killer = setTimeout(() => { c.kill('SIGKILL'); reject(new Error(`$.process.run: ${argv[0]} timed out`)) }, init?.timeoutMs ?? 30_000)
    c.on('error', (e) => { clearTimeout(killer); reject(new Error(`$.process.run: spawn ${argv[0]} ${(e as NodeJS.ErrnoException).code ?? e.message}`)) })
    c.on('close', (code) => {
      clearTimeout(killer)
      rec.exitCode = code ?? 1
      rec.stderr = stderr
      resolve({ exitCode: code ?? 1, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false })
    })
    c.stdin.end(init?.stdin ?? '')
  })

  const fetch = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; socketPath?: string }): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const name = /\/v1\/([^/?#]+)$/.exec(url)?.[1] ?? '?'
      w.log.push(`fleetd:${name}`)
      const body = init.body ?? ''
      const req = http.request({
        socketPath: init.socketPath, path: new URL(url).pathname, method: init.method ?? 'GET', agent: false,
        headers: { ...(init.headers ?? {}), 'content-length': String(Buffer.byteLength(body)) },
      }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (d) => (text += d))
        res.on('end', () => { if (name === 'poll_wakes') polls++; resolve({ status: res.statusCode ?? 0, text, headers: res.headers }) })
      })
      req.on('error', (e: NodeJS.ErrnoException) => reject(new Error(`$.http.fetch: connect ${e.code ?? e.message} ${init.socketPath}`)))
      req.end(body)
    })

  const dollar = (view?: Map<string, unknown>): any => ({
    session: { id: async () => sessionId, cwd: async () => w.cwd },
    state: {
      get: async (n: { plugin: string; key: string }) => ({ value: (view ?? live).get(k(n)) }),
      set: async (n: { plugin: string; key: string }, v: unknown) => { live.set(k(n), v); view?.set(k(n), v); return {} },
    },
    http: { fetch },
    process: { run },
    env: { get: async (name: string) => host[name] },
    clock: { every: (_ms: number, fn: () => void) => { const t = { fn, live: true }; timers.add(t); return { cancel: () => { t.live = false; timers.delete(t) } } } },
    ui: { toast: (text: string) => { told.push(text) }, status: () => undefined, log: () => undefined },
    prompt: { submit: async () => ({}) },
    tool: { register: async () => ({}) },
  })

  const on = (pattern: string, a: unknown, b?: Hook) => {
    const hook = (b ?? a) as Hook
    const tool = b !== undefined ? (a as { tool?: string }).tool : undefined
    hooks.set(tool !== undefined ? `${pattern}:${tool}` : pattern, hook)
    const reg = { catch: (_f: unknown) => reg }
    return reg
  }
  registerTools(on as never, options)
  registerAttach(on as never, options)

  // git.ts's module state outlives a session in this process: a row that failed mid-report must
  // not hand its ff_done to the next row's fleetd.
  assert.deepEqual(ffBody(dollar()), {}, "git.ts still holds an ff_done from an earlier row")

  let n = 0
  const s: Session = {
    options, host, runs, told, hooks,
    polls: () => polls,
    start: () => startAttachment(dollar(), options),
    assign: async (stale) => hooks.get(`tool.call:${ASSIGN}`)!(dollar(stale), { tool: ASSIGN, tool_use_id: `tu-${++n}`, template: 'software', input: 'add a /health route' }),
    snapshot: () => new Map(live),
    attachment: () => live.get('fleet.attachment') ?? null,
    fire: () => { for (const t of [...timers]) if (t.live) t.fn() },
    end: async () => { await hooks.get('session.end')!(dollar(), { sessionId }, async () => ({})) },
  }
  cleanups.push(() => s.end())
  return s
}

/** Fires the timers until `pred` holds (each firing then up to 300 ms), for up to `ms`. */
async function fireUntil(s: Session, pred: () => boolean, ms = 20_000): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (pred()) return true
    s.fire()
    if (await until(pred, 300)) return true
  }
  return pred()
}

/** Two more poll answers: the poll that carried an ff_done has had its reply, so the mod has nothing left to report. */
async function drain(s: Session): Promise<void> {
  const n = s.polls()
  assert.ok(await fireUntil(s, () => s.polls() >= n + 2), 'the polls stopped')
}

// ---- checks every row makes ---------------------------------------------------------------------

const throughHelper = (s: Session) => s.runs.filter(r => r.argv[0] === 'git' && (r.argv[3] === 'push' || (r.argv[3] === 'fetch' && r.argv[4] === 'fleet')))

/** G153's seam on every push and fetch: FLEET_SOCKET the socket option; PATH the helper's dir first only with the option. */
function expectSeam(s: Session, w: World): void {
  const want: Record<string, string> = { FLEET_SOCKET: w.socket }
  if ((s.options as { helper?: string }).helper !== undefined) want.PATH = `${HELPER_DIR}:${s.host.PATH}`
  for (const r of throughHelper(s)) assert.deepEqual(r.init?.env, want, `the env of ${r.argv.join(' ')}`)
}

/** Nothing forces, switches, resets or deletes (4f's H1, on real git). */
function expectHygiene(s: Session, w: World): void {
  for (const r of s.runs) {
    assert.equal(r.argv[0], 'git')
    assert.equal(r.argv[1], '-C')
    assert.ok([w.cwd, w.checkout].includes(r.argv[2]!), `git -C ${r.argv[2]}`)
    for (const a of r.argv.slice(3)) {
      assert.ok(!/^(--force|-f|--force-with-lease(=.*)?|--hard|-d|-D|--delete|--mirror|--all)$/.test(a) && !a.startsWith('+'), `a forcing argument: ${r.argv.join(' ')}`)
    }
    assert.ok(!['checkout', 'switch', 'reset', 'rebase', 'pull', 'stash', 'commit', 'branch'].includes(r.argv[3] ?? ''), `a forbidden subcommand: ${r.argv.join(' ')}`)
  }
  expectSeam(s, w)
}

const pushes = (s: Session) => s.runs.filter(r => r.argv[3] === 'push')
const why = (s: Session) => s.runs.map(r => `${r.argv.slice(3).join(' ')} → ${r.exitCode}: ${r.stderr.trim().split('\n').slice(-2).join(' | ')}`).join('\n')

function expectPushedFirst(s: Session, w: World, answer: { result?: string; deny?: string }, head: string): void {
  assert.equal(answer.deny, undefined, `fleet_assign was refused: ${answer.deny}\n${why(s)}`)
  assert.match(answer.result ?? '', /\b42\b/)
  assert.equal(w.arrivals.length, 1, 'create_task did not reach fleetd once')
  assert.equal(w.arrivals[0]!.cloneMain, head, "the clone's main, when create_task ran, is not the checkout's head")
  assert.equal(w.arrivals[0]!.account, 'owner')
  const p = pushes(s)
  assert.ok(p.length >= 1, 'no push')
  for (const r of p) assert.deepEqual(r.argv.slice(3), ['push', '--porcelain', 'fleet', REFSPEC])
  const l = w.log
  assert.ok(l.indexOf('git:push') < l.indexOf('fleetd:create_task'), `the push did not run before create_task was sent: ${l.join(' ')}`)
}

// ---- rows ---------------------------------------------------------------------------------------

describe('the push before create_task (E1–E5; DESIGN §2b, G63, G120, G139, G147, G153)', { timeout: 300_000 }, () => {
  it('E1: fleet_assign from a folder in the checkout lands main in the clone before create_task runs', async () => {
    const w = await world()
    assert.equal(refOf(w.clone, 'refs/heads/main'), null, 'the clone already has main')
    const s = session(w, { helperOption: true })
    await s.start()
    assert.ok(s.attachment() !== null, 'the session did not attach')
    const head = refOf(w.checkout, 'refs/heads/main')!
    const a = await s.assign()
    expectPushedFirst(s, w, a, head)
    assert.equal(pushes(s).length, 1)
    assert.equal(refOf(w.clone, 'refs/heads/main'), head)
    expectHygiene(s, w)
  })

  it('E2: fleetd down at session start: fleet_assign answers not reachable, and no git runs', async () => {
    const w = await world()
    await w.stop()
    const s = session(w, { helperOption: true })
    await s.start()
    const a = await s.assign()
    assert.match(a.deny ?? '', /not reachable/)
    assert.deepEqual(s.runs, [])
    assert.equal(w.arrivals.length, 0)
    assert.equal(refOf(w.clone, 'refs/heads/main'), null)
  })

  it('E3: fleetd back after E2: the retry attaches, and the next fleet_assign pushes before create_task', async () => {
    const w = await world()
    await w.stop()
    const s = session(w, { helperOption: true })
    await s.start()
    await w.restart()
    assert.ok(await fireUntil(s, () => s.attachment() !== null), 'the retry never attached')
    const a = await s.assign()
    expectPushedFirst(s, w, a, refOf(w.checkout, 'refs/heads/main')!)
    expectHygiene(s, w)
  })

  it('E4: the start attach refused and nothing attached: fleet_assign attaches first, then pushes, then create_task (G147)', async () => {
    const w = await world()
    w.peer = PEERS.other
    const s = session(w, { helperOption: true })
    await s.start()
    assert.equal(s.attachment(), null)
    w.peer = PEERS.owner
    const before = w.log.length
    const a = await s.assign()
    expectPushedFirst(s, w, a, refOf(w.checkout, 'refs/heads/main')!)
    const l = w.log.slice(before)
    assert.ok(l.indexOf('fleetd:attach') >= 0 && l.indexOf('fleetd:attach') < l.indexOf('git:push'), `not attached before the push: ${l.join(' ')}`)
    expectHygiene(s, w)
  })

  it('E5: the tool’s $.state shows no attachment while the module holds one: the push still runs first (G139)', async () => {
    const w = await world()
    w.peer = PEERS.other
    const s = session(w, { helperOption: true })
    await s.start()
    const stale = s.snapshot()                       // the tool's moment: refused, nothing attached
    w.peer = PEERS.owner
    assert.ok(await fireUntil(s, () => s.attachment() !== null), 'the retry never attached')
    const before = w.log.length
    const a = await s.assign(stale)
    expectPushedFirst(s, w, a, refOf(w.checkout, 'refs/heads/main')!)
    assert.ok(!w.log.slice(before).includes('fleetd:attach'), 'the tool attached again although the module held an attachment')
    expectHygiene(s, w)
  })
})

describe('behind: the fast-forward before create_task (E6; G63)', { timeout: 300_000 }, () => {
  it('E6: a build merge the checkout lacks: the push is rejected, main fast-forwards from refs/remotes/fleet/main, then create_task', async () => {
    const w = await world({ seedClone: true })
    const mine = refOf(w.checkout, 'refs/heads/main')!
    sh(w.checkout, ['branch', 'fleet/main', mine])   // a local branch that would shadow the short name fleet/main (L1 ruling)
    const fleets = fleetMerge(w, { 'b.txt': 'merged by fleet\n' })
    const s = session(w, { helperOption: true })
    await s.start()
    const a = await s.assign()
    assert.equal(a.deny, undefined, `fleet_assign was refused: ${a.deny}\n${why(s)}`)
    const p = pushes(s)
    assert.ok(p.length >= 1)
    assert.notEqual(p[0]!.exitCode, 0, 'the first push was not rejected')
    const merges = s.runs.filter(r => r.argv[3] === 'merge')
    assert.deepEqual(merges.map(r => r.argv), [['git', '-C', w.checkout, 'merge', '--ff-only', 'refs/remotes/fleet/main']])
    const l = w.log
    assert.ok(l.indexOf('git:fetch') > l.indexOf('git:push') && l.indexOf('git:merge') > l.indexOf('git:fetch'))
    assert.ok(l.lastIndexOf('git:merge') < l.indexOf('fleetd:create_task'), `create_task before the fast-forward: ${l.join(' ')}`)
    assert.equal(w.arrivals.length, 1)
    assert.equal(w.arrivals[0]!.checkoutMain, fleets, "the checkout's main, when create_task ran, is not fleet's")
    assert.equal(w.arrivals[0]!.cloneMain, fleets)
    assert.equal(refOf(w.checkout, 'refs/heads/main'), fleets)
    assert.notEqual(mine, fleets)
    assert.equal(refOf(w.checkout, 'refs/remotes/fleet/main'), fleets)
    assert.equal(refOf(w.checkout, 'refs/heads/fleet/main'), mine, 'the local fleet/main moved')
    expectHygiene(s, w)
  })
})

/** An open ff request's row in fleetd's store. */
const ffRow = (w: World, id: number) => w.store.db.prepare('SELECT done_at, outcome, done_head FROM ff_requests WHERE id = ?').get(id) as
  { done_at: number | null; outcome: string | null; done_head: string | null }

describe('the fast-forward after a build merge (E7–E9; DESIGN §4 Merge, G68, G119, G121)', { timeout: 300_000 }, () => {
  it('E7: an ff request: the checkout fast-forwards from refs/remotes/fleet/main, and ff_done reaches fleetd', async () => {
    const w = await world({ seedClone: true })
    const mine = refOf(w.checkout, 'refs/heads/main')!
    sh(w.checkout, ['branch', 'fleet/main', mine])   // a local branch that would shadow the short name fleet/main (L1 ruling)
    const s = session(w, { helperOption: true })
    await s.start()
    const fleets = fleetMerge(w, { 'b.txt': 'merged by fleet\n' })
    const id = w.queue.requestFf({ account: 'owner' as never, project: w.key as never, root: 1 as never, target: 'main', head: fleets, checkout: w.checkout })
    const done = await fireUntil(s, () => ffRow(w, id).done_at !== null)
    assert.ok(done, `ff_done never reached fleetd\n${why(s)}`)
    assert.equal(ffRow(w, id).outcome, 'ff')
    assert.equal(ffRow(w, id).done_head, fleets)
    assert.equal(refOf(w.checkout, 'refs/heads/main'), fleets)
    assert.deepEqual(s.runs.filter(r => r.argv[3] === 'merge').map(r => r.argv), [['git', '-C', w.checkout, 'merge', '--ff-only', 'refs/remotes/fleet/main']])
    assert.deepEqual(pushes(s), [], 'the ff path pushed')
    assert.equal(refOf(w.checkout, 'refs/heads/fleet/main'), mine, 'the local fleet/main moved')
    await drain(s)
    expectHygiene(s, w)
  })

  it('E8: the target’s tree dirty: nothing moves, outcome dirty, and the person is told naming main', async () => {
    const w = await world({ seedClone: true })
    const mine = refOf(w.checkout, 'refs/heads/main')!
    fs.writeFileSync(path.join(w.checkout, 'a.txt'), 'edited, not committed\n')
    const s = session(w, { helperOption: true })
    await s.start()
    const fleets = fleetMerge(w, { 'b.txt': 'merged by fleet\n' })
    const id = w.queue.requestFf({ account: 'owner' as never, project: w.key as never, root: 1 as never, target: 'main', head: fleets, checkout: w.checkout })
    assert.ok(await fireUntil(s, () => ffRow(w, id).done_at !== null), `ff_done never reached fleetd\n${why(s)}`)
    assert.equal(ffRow(w, id).outcome, 'dirty')
    assert.equal(refOf(w.checkout, 'refs/heads/main'), mine)
    assert.equal(fs.readFileSync(path.join(w.checkout, 'a.txt'), 'utf8'), 'edited, not committed\n')
    assert.deepEqual(s.runs.filter(r => r.argv[3] === 'merge' || r.argv[3] === 'update-ref'), [])
    assert.ok(s.told.some(t => t.includes('main')), `the person was not told: ${JSON.stringify(s.told)}`)
    await drain(s)
    expectHygiene(s, w)
  })

  it('E9: the clone unreachable at the fetch: nothing moves or is reported; fleetd’s resend once it is back fast-forwards (G119)', async () => {
    const w = await world({ seedClone: true })
    const mine = refOf(w.checkout, 'refs/heads/main')!
    const s = session(w, { helperOption: true })
    await s.start()
    const fleets = fleetMerge(w, { 'b.txt': 'merged by fleet\n' })
    const away = `${w.clone}.away`
    fs.renameSync(w.clone, away)                      // fleetd refuses the stream: the project's clone is missing
    cleanups.push(async () => { if (fs.existsSync(away)) fs.renameSync(away, w.clone) })   // restored even when the row fails
    const id = w.queue.requestFf({ account: 'owner' as never, project: w.key as never, root: 1 as never, target: 'main', head: fleets, checkout: w.checkout })
    const fetches = () => s.runs.filter(r => r.argv[3] === 'fetch')
    assert.ok(await fireUntil(s, () => fetches().length >= 2), `the request was not run on fleetd's resend\n${why(s)}`)
    assert.ok(fetches().every(r => r.exitCode !== 0), 'a fetch worked with the clone away')
    await drain(s)
    assert.equal(ffRow(w, id).done_at, null, 'an outcome was reported for a fetch that failed')
    assert.equal(refOf(w.checkout, 'refs/heads/main'), mine)
    assert.deepEqual(s.runs.filter(r => r.argv[3] === 'merge' || r.argv[3] === 'update-ref'), [])
    fs.renameSync(away, w.clone)
    assert.ok(await fireUntil(s, () => ffRow(w, id).done_at !== null), `ff_done never reached fleetd once the clone was back\n${why(s)}`)
    assert.equal(ffRow(w, id).outcome, 'ff')
    assert.equal(refOf(w.checkout, 'refs/heads/main'), fleets)
    await drain(s)
    expectHygiene(s, w)
  })
})

describe('production shape (P1; G153)', { timeout: 300_000 }, () => {
  it('P1: the helper on the host PATH and no helper option: the push lands before create_task with only FLEET_SOCKET set', async () => {
    const w = await world()
    const s = session(w, { helperOption: false, helperOnPath: true })
    await s.start()
    const a = await s.assign()
    expectPushedFirst(s, w, a, refOf(w.checkout, 'refs/heads/main')!)
    for (const r of throughHelper(s)) assert.deepEqual(r.init?.env, { FLEET_SOCKET: w.socket })
    expectHygiene(s, w)
  })
})

