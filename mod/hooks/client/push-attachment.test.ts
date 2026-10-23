// G139 (4c impl review, fixed in 4h): pushBeforeAssign reads the attachment as call() does. A
// dispatch reads $.state at one moment, so a re-attach another dispatch made (the poll's retry
// after a failed start attach) is invisible to it; call() falls back to the attachment the module
// made for this session id, and the push must too, or create_task goes out unpushed.
// The hand-made `$` follows socket.test.ts's: each dispatch answers $.state from its first get.
import { test, expect, describe } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { call } from './socket.ts'
import { pushBeforeAssign } from './git.ts'

const SOCK = '/run/fleet-test/fleetd.sock'
const CWD = '/home/owner/src/proj'
const OPTS: FleetOptions = { role: 'client', socket: SOCK, account: '', issue: '', task: '', attempt: 0, git: false }

const envelope = (data: unknown) => ({ status: 200, ok: true, headers: {}, text: JSON.stringify({ ok: true, data }) })

let testNo = 0

function fakeHost(initial: Record<string, unknown>, sessionId: string) {
  const state = new Map<string, unknown>(Object.entries(initial))
  const runs: string[][] = []
  const fetched: string[] = []
  const fetch = async (url: string) => {
    const name = new URL(url).pathname
    fetched.push(name)
    if (name === '/v1/attach') return envelope({ attachment: `${sessionId}-att`, project: 'proj', project_target: 'main', protocol: 1, poll_interval_ms: 5000 })
    return envelope({})
  }
  const run = async (argv: string[]) => {
    runs.push(argv)
    if (argv.includes('push')) return { exitCode: 0, stdout: 'To fleet\n=\trefs/heads/main:refs/heads/main\t[up to date]\nDone\n', stderr: '' }
    if (argv.includes('--show-toplevel')) return { exitCode: 0, stdout: `${CWD}\n`, stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const dispatch = (): EngineInterface => {
    let moment: Map<string, unknown> | undefined
    const nouns: Record<string, Record<string, (...args: any[]) => unknown>> = {
      http: { fetch },
      process: { run },
      state: {
        get: async (ref: { plugin: string; key: string }) => {
          moment ??= new Map(state)
          return { value: ref.plugin === 'fleet' ? moment.get(ref.key) : undefined, version: 0 }
        },
        set: async (ref: { plugin: string; key: string }, value: unknown) => {
          if (ref.plugin === 'fleet') state.set(ref.key, value)
          return { isSet: true, version: 0 }
        },
      },
      session: { id: async () => sessionId, cwd: async () => CWD },
      clock: { now: async () => 1_000_000 },
    }
    return new Proxy({}, {
      get: (_t, noun: string) => new Proxy({}, {
        get: (_u, method: string) => (...args: unknown[]) => {
          const f = nouns[noun]?.[method]
          return f ? f(...args) : Promise.resolve(undefined)
        },
      }),
    }) as unknown as EngineInterface
  }
  return { dispatch, runs, fetched }
}

const pushes = (runs: string[][]) => runs.filter(a => a.includes('push'))

describe('the push reads the attachment as call() does (G139)', () => {
  test('a re-attach made by another dispatch is pushed to, though this dispatch\'s $.state shows none', async () => {
    const sess = `g139-${++testNo}`
    const h = fakeHost({ attachment: null, connection: { state: 'down', message: 'down' } }, sess)
    const tool = h.dispatch()
    await tool.state.get({ plugin: 'fleet', key: 'attachment' } as never)   // the tool's moment: no attachment
    const r = await call(h.dispatch(), OPTS, 'poll_wakes', {})               // the poll attaches (another dispatch)
    expect(r.ok).toBe(true)
    expect(h.fetched).toContain('/v1/attach')
    const pushed = await pushBeforeAssign(tool, OPTS)
    expect(pushed).toEqual({ ok: true })
    expect(pushes(h.runs)).toHaveLength(1)
    expect(pushes(h.runs)[0]).toContain('refs/heads/main:refs/heads/main')
  })

  test('an attachment in $.state made under another session id is not pushed for', async () => {
    const sess = `g139-${++testNo}`
    const stale = { id: 'old-att', sessionId: `${sess}-before-clear`, project: 'proj', target: 'main', pollIntervalMs: 5000 }
    const h = fakeHost({ attachment: stale, connection: { state: 'ok' } }, sess)
    const pushed = await pushBeforeAssign(h.dispatch(), OPTS)
    expect(pushed).toEqual({ ok: true })
    expect(pushes(h.runs)).toHaveLength(0)
  })

  test('this session\'s $.state attachment alone is still pushed for (the control)', async () => {
    const sess = `g139-${++testNo}`
    const mine = { id: 'mine-att', sessionId: sess, project: 'proj', target: 'main', pollIntervalMs: 5000 }
    const h = fakeHost({ attachment: mine, connection: { state: 'ok' } }, sess)
    expect(await pushBeforeAssign(h.dispatch(), OPTS)).toEqual({ ok: true })
    expect(pushes(h.runs)).toHaveLength(1)
  })
})
