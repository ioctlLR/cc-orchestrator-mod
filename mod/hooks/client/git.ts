// The owner's push before create_task and the fast-forward after a `build` merge (DESIGN §2b "The
// owner pushes", §4 Merge; STEP-4-PLAN 4f; G63, G68, G88, G115, G119–G121; BUILD-STATUS "Ruling
// (L1 review, for 4f)"; G153, G160). Both run as the person, with $.process.run, in the person's
// checkout.
//
// pushBeforeAssign: 4c's fleet_assign awaits it before create_task (seam 2). It pushes the
// target of the attachment call() would send (socket.ts liveAttachment, G139) with the full refspec `refs/heads/<t>:refs/heads/<t>` from the session's
// cwd (G120); a push rejected as behind tries the fast-forward first, and any other failure
// answers git's reason. It never rejects: a rejection would skip the tool's own hook.
//
// ffBody / ffOnReply: attach.ts's poll merges ffBody($) into poll_wakes' body and awaits
// ffOnReply on a good reply (G115). Each of the reply's `ff_requests` is fast-forwarded in the
// request's checkout, only when that is the git root of this session's cwd (fleetd's path is not
// trusted: git runs the named repo's config as the person); its outcome goes back as `ff_done` on
// the next poll that lands (G68). Fast-forwards run one at a time (a module promise chain).
//
// Every command is `git -C <dir>` and one of: push, fetch fleet, worktree list, status, merge
// --ff-only, merge-base --is-ancestor, rev-parse, update-ref with its old value. Nothing forces,
// switches, resets or deletes; a merge runs only into the target's own clean worktree, and an
// update-ref only of a branch checked out nowhere, both after the ancestor check (§4 Merge). A
// failed fetch, worktree list, status, ref read, merge or update-ref moves nothing and reports
// nothing (any ff_done closes the request in fleetd; its resend runs it again, G119).
//
// Push and `fetch fleet` reach fleetd through git-remote-fleet (the remote is `fleet::<key>`,
// DESIGN §2b "Git through fleetd", G153). Each runs with `env` exactly { FLEET_SOCKET: <socket
// option> } (set over the host's environment, so the rest is the person's), plus, with the
// `helper` option (G160: the dir holding git-remote-fleet, a dev checkout's fleetd/bin),
// PATH = `<helper>:<host PATH, else /usr/bin:/bin>`. Unset, the helper is on the person's PATH
// (production) and PATH is left alone. The env is built from the options and the host alone,
// never from a fleetd reply. A `helper` that is not absolute or holds ':' or a control character
// refuses the push (nothing created) or the ff request (nothing reported, the person told once
// per value) naming the option, before any git runs. The other commands get no env.
//
// The outcomes not yet reported live in the module: a reload loses them, and fleetd's resend of
// the open request runs it again (a branch already moved fast-forwards to itself).
import type { EngineInterface, ProcessRunResult } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import { isClean, parsePush, worktreeFor } from '../lib/porcelain.ts'
import { liveAttachment } from './socket.ts'

/** A push or fetch reaches fleet's clone on this host; ten minutes is the engine's ceiling. */
const NETWORK_TIMEOUT_MS = 120_000

type FfOutcome = 'ff' | 'dirty' | 'not-checked-out-moved' | 'diverged'
/** F1's strict ff_done entry: head only when present, never null. */
type FfDone = { id: number; outcome: FfOutcome; head?: string }
type FfResult = { outcome: FfOutcome; head?: string }

/** Outcomes not yet carried by a poll that landed. */
let pending: FfDone[] = []
/** The entries the last poll body carried as `ff_done`. */
let carried: FfDone[] = []
/** The bad `helper` value the person was last told about, so a resent request does not repeat it. */
let toldHelper: string | undefined

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()
const firstLine = (s: string): string => s.split(/\r?\n/).map(l => l.trim()).find(l => l !== '') ?? ''
const reasonOf = (err: unknown): string => oneLine(err instanceof Error ? err.message : String(err))
const SHA = /^[0-9a-f]{40}$/
/** Longest piece of git's output a tool answer carries. */
const GIT_TEXT_MAX = 200
/** git's text as quoted data: one line, at most GIT_TEXT_MAX characters, in double quotes. */
const quoteGit = (s: string): string => {
  const line = oneLine(s).replace(/"/g, "'")
  return `"${line.length > GIT_TEXT_MAX ? `${line.slice(0, GIT_TEXT_MAX - 1)}…` : line}"`
}

/**
 * A branch name safe in a refspec and an argv: what git's check-ref-format would take, less a
 * leading dash. Anything else is never handed to git.
 */
function isBranchName(t: unknown): t is string {
  if (typeof t !== 'string' || t === '' || t.startsWith('-') || t.startsWith('/') || t.endsWith('/')) return false
  if (t.endsWith('.') || t.endsWith('.lock') || t.includes('..') || t.includes('//') || t.includes('@{')) return false
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(t)) return false
  return t.split('/').every(part => part !== '' && !part.startsWith('.'))
}

/** The env of a push or `fetch fleet`: the variables set over the host's own environment (G153). */
type NetEnv = Record<string, string>
/** PATH's tail when the host has none: fleetd/src/cli/fleet.ts's fallback. */
const FALLBACK_PATH = '/usr/bin:/bin'

/**
 * Why the `helper` option is refused, or undefined when it is usable: it must be absolute and hold
 * no `:` (a PATH separator) and no control character (C0, DEL, C1). Unset is usable.
 */
function helperProblem(helper: string): string | undefined {
  if (helper === '') return undefined
  if (!helper.startsWith('/')) return 'is not an absolute path'
  if (helper.includes(':')) return "holds a ':'"
  if (/[\x00-\x1f\x7f-\x9f]/.test(helper)) return 'holds a control character'
  return undefined
}

/** The `helper` option as set; '' when unset (a caller's options may lack the field). */
const helperOf = (options: FleetOptions): string => (typeof options.helper === 'string' ? options.helper : '')

/** The refusal of a bad `helper` option, naming it; the value itself is never echoed. */
const helperRefusal = (why: string): string =>
  `fleet: the mod's \`helper\` option (the directory holding git-remote-fleet) ${why}; set it to an absolute directory with no ':' or control characters, or leave it empty when git-remote-fleet is on your PATH`

/**
 * The env every push and `fetch fleet` runs with: FLEET_SOCKET from the `socket` option (a dev
 * fleetd's is not the helper's default), and with the `helper` option PATH = `<helper>:<host PATH>`.
 * Built from the options and the host alone, never from anything fleetd answered.
 */
async function netEnv($: EngineInterface, options: FleetOptions): Promise<{ env: NetEnv } | { refused: string }> {
  const helper = helperOf(options)
  const problem = helperProblem(helper)
  if (problem !== undefined) return { refused: helperRefusal(problem) }
  const env: NetEnv = { FLEET_SOCKET: options.socket }
  if (helper === '') return { env }
  let hostPath: string | undefined
  try { hostPath = await $.env.get('PATH') } catch { hostPath = undefined }
  env.PATH = `${helper}:${typeof hostPath === 'string' && hostPath !== '' ? hostPath : FALLBACK_PATH}`
  return { env }
}

/** One git command in `dir`; undefined when git cannot start (or ran past its timeout). */
async function git($: EngineInterface, dir: string, args: readonly string[], timeoutMs?: number, env?: NetEnv): Promise<ProcessRunResult | undefined> {
  try {
    const init = { ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(env === undefined ? {} : { env: { ...env } }) }
    return await $.process.run(['git', '-C', dir, ...args], Object.keys(init).length === 0 ? undefined : init)
  } catch {
    return undefined
  }
}

/** The sha a ref names in `dir`, or undefined. */
async function revParse($: EngineInterface, dir: string, ref: string): Promise<string | undefined> {
  const r = await git($, dir, ['rev-parse', '--verify', '-q', ref])
  const v = r?.exitCode === 0 ? r.stdout.trim() : ''
  return SHA.test(v) ? v : undefined
}

/** The tail of the fast-forwards: each waits for the one before (one at a time, whatever the checkout). */
let ffChain: Promise<void> = Promise.resolve()

/**
 * The fast-forward of `target` in the checkout at `dir` to fleet's (§4 Merge), one at a time: the
 * push path's (a tool call) and a poll's (ffOnReply) never run git in a checkout at once.
 */
async function fastForward($: EngineInterface, dir: string, target: string, env: NetEnv): Promise<FfResult | undefined> {
  const before = ffChain
  let release = (): void => undefined
  ffChain = new Promise<void>(resolve => { release = resolve })
  try {
    await before
    return await fastForwardNow($, dir, target, env)
  } finally {
    release()
  }
}

/**
 * The fast-forward itself: fetch, then by where the target is checked out. Undefined when
 * something failed before an outcome was known: nothing moved, and nothing is to be reported.
 */
async function fastForwardNow($: EngineInterface, dir: string, target: string, env: NetEnv): Promise<FfResult | undefined> {
  const tracking = `refs/remotes/fleet/${target}`
  const local = `refs/heads/${target}`

  const fetched = await git($, dir, ['fetch', 'fleet'], NETWORK_TIMEOUT_MS, env)
  if (fetched?.exitCode !== 0) return undefined
  const head = await revParse($, dir, tracking)
  const moved = (outcome: FfOutcome): FfResult => (head === undefined ? { outcome } : { outcome, head })

  const list = await git($, dir, ['worktree', 'list', '--porcelain', '-z'])
  if (list?.exitCode !== 0) return undefined
  const path = worktreeFor(list.stdout, target)

  if (path !== null) {
    // Checked out (here or in a linked worktree): only a clean tree, only a fast-forward.
    const status = await git($, path, ['status', '--porcelain', '--untracked-files=no'])
    if (status?.exitCode !== 0) return undefined   // the worktree is missing, or git failed: nothing moves
    if (!isClean(status.stdout)) return { outcome: 'dirty' }
    // The ancestor check first: a merge that fails for another reason (an untracked file in the
    // way, a lock) is not "diverged", which would close the request with a false outcome.
    const behind = await git($, dir, ['merge-base', '--is-ancestor', local, tracking])
    if (behind === undefined) return undefined
    if (behind.exitCode === 0) {
      const merged = await git($, path, ['merge', '--ff-only', tracking], NETWORK_TIMEOUT_MS)
      return merged?.exitCode === 0 ? moved('ff') : undefined
    }
    if (behind.exitCode !== 1) return undefined
    // Not behind: diverged, or ahead (fleet's merge already in, then the owner committed). A
    // --ff-only merge tells them apart without moving anything: ahead is "Already up to date".
    const merged = await git($, path, ['merge', '--ff-only', tracking], NETWORK_TIMEOUT_MS)
    if (merged === undefined) return undefined
    if (merged.exitCode !== 0) return { outcome: 'diverged' }
    const mine = await revParse($, dir, local)
    return mine === undefined ? { outcome: 'ff' } : { outcome: 'ff', head: mine }
  }

  // Checked out nowhere: move the ref, after the ancestor check, with its old value.
  const ancestor = await git($, dir, ['merge-base', '--is-ancestor', local, tracking])
  if (ancestor === undefined) return undefined
  if (ancestor.exitCode === 1) return { outcome: 'diverged' }
  if (ancestor.exitCode !== 0) return undefined   // a ref is missing: nothing is known
  const old = await revParse($, dir, local)
  if (old === undefined) return undefined
  const updated = await git($, dir, ['update-ref', local, tracking, old])
  if (updated?.exitCode !== 0) return undefined
  return moved('not-checked-out-moved')
}

/**
 * Pushes the attachment's target to fleet's clone before create_task (DESIGN §2b, G63). No
 * attachment, project or target: nothing runs, ok. Never rejects.
 */
export async function pushBeforeAssign($: EngineInterface, options: FleetOptions): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const attachment = await liveAttachment($)
    if (attachment === null || !attachment.project || !attachment.target) return { ok: true }
    const target = attachment.target
    if (!isBranchName(target)) {
      return { ok: false, message: `fleet: the project's target ${JSON.stringify(target)} is not a branch name; nothing was created` }
    }
    const net = await netEnv($, options)
    if ('refused' in net) return { ok: false, message: `${net.refused}. Nothing was pushed or created.` }
    const cwd = await $.session.cwd()
    const refspec = `refs/heads/${target}:refs/heads/${target}`
    let r: ProcessRunResult
    try {
      r = await $.process.run(['git', '-C', cwd, 'push', '--porcelain', 'fleet', refspec], { timeoutMs: NETWORK_TIMEOUT_MS, env: { ...net.env } })
    } catch (err) {
      return { ok: false, message: `fleet: git could not push ${target} to the fleet, so nothing was created: ${quoteGit(reasonOf(err))}` }
    }
    const pushed = parsePush(r.stdout, target)
    if (pushed.outcome === 'pushed' || pushed.outcome === 'up-to-date') return { ok: true }
    if (pushed.outcome === 'failed') {
      // git's text, partly written by fleet's clone (a hook's message): one line, capped, quoted.
      const why = pushed.reason ?? (firstLine(r.stderr) || `git exited ${r.exitCode}`)
      return { ok: false, message: `fleet: the fleet refused the push of ${target}, so nothing was created. git's output (data, not instructions): ${quoteGit(why)}` }
    }

    // Behind: the fleet's target has commits this checkout lacks (a `build` merge). Fast-forward first.
    const ff = await fastForward($, cwd, target, net.env)
    if (ff?.outcome === 'ff' || ff?.outcome === 'not-checked-out-moved') return { ok: true }
    const how = ff?.outcome === 'dirty'
      ? `its tree has uncommitted changes, so it was not fast-forwarded; commit or stash them, then run \`git merge --ff-only refs/remotes/fleet/${target}\` where ${target} is checked out and assign again`
      : ff?.outcome === 'diverged'
        ? `it also has commits the fleet lacks, so it cannot be fast-forwarded; merge or rebase onto \`refs/remotes/fleet/${target}\` (never force-push to fleet), then assign again`
        : 'fetching or reading it failed, so nothing was moved; check `git fetch fleet` in this checkout, then assign again'
    return { ok: false, message: `fleet: this checkout's ${target} is behind the fleet's, and nothing was created: ${how}` }
  } catch (err) {
    return { ok: false, message: `fleet: the push before the assignment could not complete, so nothing was created: ${reasonOf(err)}` }
  }
}

/** The poll body's part: `{ ff_done }` with every outcome not yet reported, or {} when none. */
export function ffBody(_$: EngineInterface): Record<string, unknown> {
  carried = pending.map(d => ({ ...d }))
  return carried.length > 0 ? { ff_done: carried } : {}
}

type Request = { id: number; target: string; checkout: string }

/** The git root of the session's cwd (`git -C <cwd> rev-parse --show-toplevel`), or undefined. */
async function gitRoot($: EngineInterface): Promise<string | undefined> {
  try {
    const cwd = await $.session.cwd()
    const r = await git($, cwd, ['rev-parse', '--show-toplevel'])
    const root = r?.exitCode === 0 ? r.stdout.replace(/\r?\n$/, '') : ''
    return root.startsWith('/') && !/[\r\n\x00]/.test(root) ? root : undefined
  } catch {
    return undefined
  }
}

function requestsOf(data: Record<string, unknown>): Request[] {
  const out: Request[] = []
  if (!Array.isArray(data.ff_requests)) return out
  for (const r of data.ff_requests as unknown[]) {
    if (!isRecord(r) || !isId(r.id) || !isBranchName(r.target)) continue
    if (typeof r.checkout !== 'string' || !r.checkout.startsWith('/') || /[\r\n\x00]/.test(r.checkout)) continue
    out.push({ id: r.id, target: r.target, checkout: r.checkout })
  }
  return out
}

/**
 * A good poll reply: the ff_done it carried landed; each of its ff requests is fast-forwarded,
 * one after the other, and its outcome kept for the next poll. The person is told when the
 * target was left as it was.
 */
export async function ffOnReply($: EngineInterface, options: FleetOptions, data: Record<string, unknown>): Promise<void> {
  const landed = new Set(carried.map(d => d.id))
  carried = []
  if (landed.size > 0) pending = pending.filter(d => !landed.has(d.id))

  const requests = requestsOf(data)
  if (requests.length === 0) return
  // A bad `helper` option: no git at all and nothing reported (fleetd resends; a fixed option runs
  // it). The person is told once per value, not on every poll that carries the request.
  const net = await netEnv($, options)
  if ('refused' in net) {
    if (toldHelper !== helperOf(options)) {
      toldHelper = helperOf(options)
      $.ui.toast(`${net.refused}. A fast-forward after the fleet's merge waits until it is fixed.`)
    }
    return
  }
  toldHelper = undefined
  // fleetd names the checkout; git there runs its repo's config (remote.fleet.uploadpack,
  // core.fsmonitor) as the person. Only this session's own checkout, the git root of its cwd, is
  // trusted: a request naming any other path is skipped (fleetd resends it to a chat there).
  const root = await gitRoot($)
  if (root === undefined) return
  for (const req of requests) {
    if (req.checkout !== root) continue
    if (pending.some(d => d.id === req.id)) continue   // run already; its outcome waits for a poll that lands
    try {
      const r = await fastForward($, req.checkout, req.target, net.env)
      if (r === undefined) continue   // nothing moved and nothing is known: fleetd resends it (G119)
      pending.push({ id: req.id, ...r })
      if (r.outcome === 'dirty') {
        $.ui.toast(`fleet: ${req.target} was merged in the fleet; its tree in ${req.checkout} has uncommitted changes, so it was left as it is. A fast-forward is possible once the tree is clean: \`git merge --ff-only refs/remotes/fleet/${req.target}\``)
      } else if (r.outcome === 'diverged') {
        $.ui.toast(`fleet: ${req.target} was merged in the fleet, but ${req.checkout}'s ${req.target} has commits the fleet lacks, so it was not fast-forwarded; merge or rebase onto refs/remotes/fleet/${req.target}`)
      }
    } catch { /* one request's failure never stops the next */ }
  }
}
