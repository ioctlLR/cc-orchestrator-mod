// 4f (STEP-4-PLAN §3 4f): the owner's push before create_task and the fast-forward after a `build`
// merge, both run as the person with `$.process.run` in the person's checkout, driven through the
// plugin: fleet_assign is a model tool call (4c's tools.ts awaits pushBeforeAssign before
// create_task), and a fast-forward request arrives in a poll_wakes reply (4b's poll timer calling
// ffBody and ffOnReply, seam 1 as amended by G115). fleetd is the fake in ./fixtures/fake-fleetd.ts (4e's to edit; here only queue()
// and answer() are used, with F1's reply shape from fleetd/src/wakes/queue.ts and its strict body
// from fleetd/src/socket/handlers/wakes.ts). git is the fake below: a small stateful repo answering
// `$.process.run` beneath the plugin, which records every argv and fails the test on any command
// outside the table in H1. The end-to-end test against real git, a fleetd-made clone, the real
// `git-remote-fleet` and fleetd's own socket server is test/integration/mod-git.int.test.ts (a
// node:test file at the repo root: fleetd's server needs Node, zod and node:sqlite, which this
// kit's environment has not).
//
// Sources: DESIGN §2b "The owner pushes; `fleet` never reads the owner's tree" (on create_task the
// client mod runs `git push fleet <base>` from the checkout) and the 2026-10-20 ruling there
// (nobody force-pushes to `fleet`); DESIGN §4 Merge (for `build`: `git fetch fleet`; only if the
// target is checked out and `git status --porcelain --untracked-files=no` is empty, `merge
// --ff-only`; otherwise nothing changes and the person is told a fast-forward is possible once the
// tree is clean; checked out nowhere, `update-ref` after the ancestor check; "never touches a
// dirty tree, never makes a non-fast-forward merge and never switches a branch"); STEP-4-PLAN §3
// 4f; G63 (the pushed branch is attach's project_target; nothing is pushed without a project and
// a target; a rejected push tries the fast-forward first, else the tool explains and creates
// nothing); G68 (the outcome goes back as ff_done on the next poll); G88 (ff requests ride beside
// the wakes as `ff_requests`, not as wakes); F1's strict `ff_done: {id, outcome, head?}[]` with
// outcome ∈ ff | dirty | not-checked-out-moved | diverged (STEP-4-PLAN §2.2's `{wake, …}` is
// stale); BUILD-STATUS "Ruling (L1 review, for 4f)": the full refspec
// `refs/heads/<t>:refs/heads/<t>`, `refs/remotes/fleet/<t>` in merge --ff-only, update-ref and
// merge-base, status and merge run with `-C <worktreeFor path>`; L1's porcelain header
// (test/mod-lib/porcelain.test.ts: parse push stdout before the exit code; a missing worktree path
// means nothing changes); the orchestrator's seams 1 and 2 (mod-seams.md).
//
// Seam (mod/hooks/client/git.ts; the orchestrator wires both into the plugin):
//   export async function pushBeforeAssign($: EngineInterface, options: FleetOptions)
//     : Promise<{ ok: true } | { ok: false; message: string }>
//     4c's fleet_assign awaits it before create_task; on `ok: false` the tool answers `message`
//     and sends nothing. It reads the attachment as call() does (socket.ts liveAttachment, G139:
//     the module's newest for this session id, else $.state's fleet.attachment when it is this
//     session's) and the cwd from $.session.cwd(); it never rejects. No attachment, or one with no
//     project, runs nothing and answers ok; fleet_assign answers unconfigured/unreachable itself
//     before ever calling it, learning "unreachable" from the connection state the poll writes
//     ($.state fleet.connection, socket.ts settleConnection) (seam 2 as amended 2026-10-20).
//   export function ffBody($: EngineInterface): Record<string, unknown>
//     merged into each poll_wakes body: `{ ff_done: [...] }` with the outcomes not yet reported on
//     a poll that landed (no key, or [], when there are none)
//   export async function ffOnReply($: EngineInterface, options: FleetOptions, data: Record<string, unknown>): Promise<void>
//     awaited after each good poll_wakes reply: runs the fast-forward for each of
//     data.ff_requests: { id, project, target, head, checkout }[] (absent = none); a good reply
//     also means the ff_done the poll carried landed
//   ffBody and ffOnReply are top-level functions because the engine refuses `$` passed to anything
//   else: a hooks module calling `part.body($)` through seam 1's array of parts does not load
//   ("$ itself is passed as an argument ...; $ is always spelled $.noun.event(...)", seen on
//   2.1.304 with a stub of seam 1 on 2026-10-20). The poll calls them by name (G115).
//   Uses L1 (mod/hooks/lib/porcelain.ts): parsePush, isClean, worktreeFor.
//
// The commands (H1 is the whole table; T is the target, D the -C dir; argv[0] is always `git`):
//   push        git -C <cwd or its git root> push --porcelain fleet refs/heads/T:refs/heads/T
//   fetch       git -C D fetch fleet
//   worktrees   git -C D worktree list --porcelain -z
//   status      git -C <worktreeFor(T)> status --porcelain --untracked-files=no
//   merge       git -C <worktreeFor(T)> merge --ff-only refs/remotes/fleet/T
//   ancestor    git -C D merge-base --is-ancestor refs/heads/T refs/remotes/fleet/T
//   rev-parse   git -C D rev-parse [--verify] [-q|--quiet] <ref>   (as needed, e.g. update-ref's old)
//   update-ref  git -C D update-ref refs/heads/T refs/remotes/fleet/T <old sha, 40 hex>
//   On the push path D is $.session.cwd() or the git root `git rev-parse --show-toplevel` gives
//   for it: STEP-4-PLAN 4f says `-C <checkout>`, but the attachment carries no checkout path, only
//   the project (fleetd matches the cwd lexically), so either is accepted (G120). On an ff request
//   D is the request's `checkout`.
//
// Pins:
//  X1  git.ts exports pushBeforeAssign, ffBody and ffOnReply (functions); with nothing to report,
//      ffBody has no ff_done entry. (A null attachment is not reachable through the plugin, since
//      fleet_assign answers first, and the test's own `$` has no $.state; A2 pins the no-project
//      case.)
//  A1  fleet_assign with an attachment that has a project and a target: one push of exactly
//      `refs/heads/T:refs/heads/T` from the session's cwd (or its git root), before create_task; pushed or
//      up-to-date → create_task is sent once, with the push done first (T from project_target,
//      not a constant: shown with two targets).
//  A2  no project, or a project with no target: no host command at all, create_task sent (the
//      control: the same repo with a project and target is pushed, A1). fleetd down: fleet_assign
//      answers the unreachable message and runs no push (seam 2, amended).
//  A3  a push the fleet refuses (`[remote rejected]`, or git failing with no ref line, or git not
//      starting): no create_task; the tool itself answers (pushBeforeAssign never rejects: a
//      rejection would skip tools.ts's hook and reach the engine's fallback), and the answer
//      carries git's reason (the parenthesised reason, the stderr line, or the spawn error's text
//      when git cannot start); no fetch or merge (a refusal is not "behind", a spawn failure
//      neither).
//  A4  a push rejected as behind (`fetch first` or `non-fast-forward`): the fast-forward path runs
//      before anything is created (fetch, worktrees, then by F1–F4), from the cwd; when it moves the
//      target to fleet's, create_task is sent; a second push, if any, is the same exact argv.
//  A5  behind and the target's tree dirty, or diverged (checked out or not): nothing moves, no
//      create_task, and the answer names the target and says the checkout is behind.
//  F1  an ff request whose target is checked out and clean: fetch, then worktrees, then status,
//      then merge --ff-only refs/remotes/fleet/T, status and merge run with -C the target's
//      worktree (a linked worktree when that is where T is checked out: the control is a checkout
//      on another branch that `merge` there would also fast-forward); outcome `ff`, head the
//      fetched tip of fleet/T (a request whose `head` is older shows it is not the request's).
//  F2  checked out and dirty: no merge and no update-ref (the control: this fake's merge goes
//      through in a dirty tree, as git's does when the changes do not overlap); outcome `dirty`;
//      the person is told, naming the target (a $.ui.toast or a $.ui.log line not sent to debug,
//      G121).
//  F3  checked out and not a fast-forward: nothing moves; outcome `diverged`; the person is told.
//  F4  checked out nowhere: merge-base --is-ancestor, then update-ref with the old sha; outcome
//      `not-checked-out-moved`, head fleet's; not an ancestor → no update-ref, outcome `diverged`.
//      The branch the checkout has is never touched.
//  F5  the request's target and checkout are the ones used (not the attachment's target, nor the
//      cwd); two requests in one reply are both run and both reported.
//  F6  ff_done goes on the next poll, strict: keys ⊆ {id, outcome, head}, outcome one of F1's four,
//      head a string when present (never null); sent once (later polls do not repeat it); kept
//      through a poll that did not land (fleetd down), sent on the next one that does.
//  F7  a reply with no ff_requests runs no host command; the ff path never pushes.
//  F8  a failed fetch moves nothing and reports nothing (any ff_done closes the request in fleetd,
//      so a false `diverged` would lose the fast-forward); fleetd's resend is run again and, once
//      the fetch works, reported `ff`. A status that fails (the target's worktree path is missing,
//      L1) moves nothing and reports no outcome that claims a move (G119).
//  H1  every host command, in every test: `git -C <dir>` with <dir> the cwd, the checkout or a
//      worktree of it; one of the table above, exactly; nothing that forces (`--force`, `-f`,
//      `--force-with-lease`, a `+` refspec), switches (checkout, switch), resets, rebases, pulls,
//      stashes, commits or deletes a ref; a merge never into a dirty tree nor into a branch other
//      than the target; an update-ref never of a checked-out branch, never without its old value,
//      never other than a fast-forward; timeoutMs, when given, at most ten minutes. Exempt: the
//      git-root probe `git [-C <dir>] rev-parse --show-toplevel` (4d's startMode, K1, at every
//      session start), answered with the checkout and recorded nowhere. Also in every test: no
//      fleet tool call reaches the world's fallback tool.call hook (the plugin's own hook answered
//      every one; a rejecting pushBeforeAssign would skip it, seam 2). And in every test: an `env`
//      given to any host command names only FLEET_SOCKET and PATH, FLEET_SOCKET the socket option
//      (N1–N3 say when each is required).
//
// G153 (2a rework f4ec19f, DESIGN §2b "Git through fleetd"): the checkout's `fleet` remote is
// `fleet::<key>`, so `git push fleet` and `git fetch fleet` run `git-remote-fleet`, which finds
// fleetd by FLEET_SOCKET, else the fleet user's default socket (fleetd/src/cli/socket-client.ts).
// A dev fleetd's socket is not the default, so the mod sets it from its own `socket` option.
// `$.process.run`'s `env` is "set over the host process's own environment", so naming only these
// variables leaves the rest of the person's environment as it is.
//  N1  every push and every `fetch fleet` (the push path's, A4, and an ff request's, F1) is run
//      with `init.env.FLEET_SOCKET` exactly the `socket` option (not a constant: two sockets).
//  N2  with the `helper` option unset or empty (the default; production, where
//      REMOTE-HELPER-2026-10-20.md "The helper" has `git-remote-fleet` "installed beside `fleet` in
//      the release (DESIGN §2b Deploy) and on the owner's PATH"), `init.env` is exactly
//      `{ FLEET_SOCKET }`: PATH is the host's, untouched. fleetd's answers never change that: an
//      attach reply carrying a helper or path field leaves the env exactly `{ FLEET_SOCKET }` (the
//      mod never takes a program's location from fleetd, G133's class).
//  N3  G160 (ruled; not yet in plugin.json): a userConfig option `helper`, the absolute directory
//      holding `git-remote-fleet` (a dev checkout's `<repo>/fleetd/bin`), is put first on git's
//      PATH for push and fetch: `init.env` is exactly `{ FLEET_SOCKET, PATH: <helper>:<host PATH> }`,
//      the host PATH read with `$.env.get('PATH')`; with no host PATH, `<helper>:/usr/bin:/bin`
//      (fleetd/src/cli/fleet.ts's fallback), never `<helper>:` nor `undefined`. The option mirrors
//      `fleet project add`'s own push (fleet.ts: the shim's dir first on PATH, FLEET_SOCKET set).
//      The other commands' env is not pinned.
//  N4  G160's validation: a `helper` that is not absolute, or holds a `:` or a control character
//      (a newline included), refuses the push before create_task (no create_task; the answer names
//      the `helper` option) and the ff request's fast-forward (nothing reported, and the person is
//      told naming the option); in both no git command runs at all (git's root probe aside, H1).
//
// Not pinned: the answer's wording beyond A3/A5 and N4; whether the mod re-pushes after A4's
// fast-forward; head on dirty and diverged; timeouts; the env of commands other than push and fetch;
// how often N4's toast repeats; a fleet_assign naming another project than the attachment's, and an
// ff request for one (G120).
import { test, expect, describe, mock, type Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { fakeFleetd, recordState, ok, type FakeFleetd, type StateLog } from './fixtures/fake-fleetd.ts'
import { ffBody, ffOnReply, pushBeforeAssign } from './git.ts'

const SOCK = '/home/fleet/run/fleetd.sock'
const PROJECT = 'local/owner/proj'
const CHECKOUT = '/home/owner/src/proj'
/** The session's cwd: a folder inside the checkout, so `-C <cwd>` and `-C <checkout>` differ. */
const CWD = `${CHECKOUT}/web`
/** A linked worktree of the checkout. */
const LINKED = '/home/owner/src/proj-main'
const FLEET_URL = '/home/fleet/projects/local/owner/proj'
const START = { cwd: CWD, surface: 'terminal', isInteractive: true } as const
const CHAT = { role: 'client', socket: SOCK } as const
/** A dev fleetd's socket: not the fleet user's default, which the helper would find by itself. */
const DEV_SOCK = '/home/owner/.cache/fleet/dev/run/fleetd.sock'
/** The host's PATH, as `$.env.get('PATH')` answers it. */
const HOST_PATH = '/home/owner/.local/bin:/usr/local/bin:/usr/bin:/bin'
/** N3's `helper` option (G160): a dev checkout's shim dir. */
const HELPER_DIR = '/home/owner/src/cc-orchestrator-mod/fleetd/bin'
const SOCKETS = [SOCK, DEV_SOCK]
const INTERVAL = 5_000
const TEN_MINUTES = 600_000

// Commits: A the base; B the owner's own commit on A; F fleet's merge on A; G a later fleet commit.
const sha = (c: string) => c.repeat(40)
const A = sha('a'), B = sha('b'), F = sha('f'), G = sha('9')
const PARENT: Readonly<Record<string, string>> = { [B]: A, [F]: A, [G]: F }
const isAncestor = (x: string, y: string): boolean => {
  for (let c: string | undefined = y; c !== undefined; c = PARENT[c]) if (c === x) return true
  return false
}
const FF_OUTCOMES = ['ff', 'dirty', 'not-checked-out-moved', 'diverged']
/** A request head older than fleet's tip: ff_done's head is the fetched tip, not the request's. */
const STALE = sha('0')

// ---- the fake git -------------------------------------------------------------------------------

type Wt = { path: string; branch: string | null; dirty?: boolean; missing?: boolean }
type RepoSpec = {
  /** refs/heads/* in the owner's checkout. */
  heads: Record<string, string>
  /** refs/heads/* in fleet's clone (the remote `fleet`). */
  fleet: Record<string, string>
  /** refs/remotes/fleet/* in the checkout (what the last fetch saw). */
  tracking?: Record<string, string>
  /** The checkout first, then its linked worktrees. */
  worktrees: Wt[]
  /** fetch fails (fleet's clone unreachable). */
  failFetch?: boolean
  /** The fleet refuses every push with a pre-receive hook. */
  hookDeclines?: boolean
  /** git itself fails before any ref line (no remote `fleet`). */
  noRemote?: boolean
  /** $.process.run rejects (git cannot start). */
  noGit?: boolean
}
type Run = { argv: readonly string[]; init: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } | undefined; exitCode: number; stdout: string }
type Git = {
  heads: Record<string, string>
  fleet: Record<string, string>
  tracking: Record<string, string>
  worktrees: Wt[]
  runs: Run[]
  violations: string[]
  /** Runs whose subcommand (argv[3]) is `sub`. */
  of: (sub: string) => Run[]
  set: (patch: Partial<Pick<RepoSpec, 'failFetch' | 'hookDeclines' | 'noRemote' | 'noGit'>>) => void
}

const STDERR_REJECTED = (t: string, why: string) =>
  ` ! [rejected]        ${t} -> ${t} (${why})\nerror: failed to push some refs to '${FLEET_URL}'\n`
const NO_REMOTE = "fatal: 'fleet' does not appear to be a git repository\nfatal: Could not read from remote repository.\n"

function fakeGit(on: On, spec: RepoSpec, log: string[]): Git {
  const heads = { ...spec.heads }
  const fleet = { ...spec.fleet }
  const tracking = { ...(spec.tracking ?? {}) }
  const worktrees = spec.worktrees.map(w => ({ ...w }))
  const flags = { failFetch: spec.failFetch, hookDeclines: spec.hookDeclines, noRemote: spec.noRemote, noGit: spec.noGit }
  const runs: Run[] = []
  const violations: string[] = []
  const dirs = () => [CHECKOUT, CWD, ...worktrees.map(w => w.path)]
  /** The worktree a dir is in: the longest worktree path that is the dir or holds it. */
  const wtOf = (dir: string) => worktrees
    .filter(w => dir === w.path || dir.startsWith(`${w.path}/`))
    .sort((x, y) => y.path.length - x.path.length)[0]
  const resolve = (ref: string, dir: string): string | undefined => {
    const r = ref.replace(/\^\{commit\}$/, '')
    if (/^[0-9a-f]{40}$/.test(r)) return r
    if (r.startsWith('refs/heads/')) return heads[r.slice('refs/heads/'.length)]
    if (r.startsWith('refs/remotes/fleet/')) return tracking[r.slice('refs/remotes/fleet/'.length)]
    if (r === 'HEAD') { const b = wtOf(dir)?.branch; return b ? heads[b] : undefined }
    return undefined
  }

  const answer = (exitCode: number, stdout = '', stderr = '') =>
    ({ exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false })

  function run(argv: readonly string[]): ReturnType<typeof answer> {
    const bad = (why: string) => { violations.push(`${why}: ${argv.join(' ')}`); return answer(1, '', `fake git: ${why}`) }
    if (argv[0] !== 'git') return bad('not git')
    if (argv[1] !== '-C' || typeof argv[2] !== 'string') return bad('git without -C <dir>')
    const dir = argv[2]
    const args = argv.slice(3)
    for (const a of args) {
      if (/^(--force|-f|--force-with-lease(=.*)?|--force-if-includes|--hard|-d|-D|--delete|--mirror|--all)$/.test(a)) return bad(`forbidden flag ${a}`)
      if (a.startsWith('+')) return bad('a forced refspec')
    }
    if (['checkout', 'switch', 'reset', 'rebase', 'pull', 'stash', 'commit', 'branch', 'clean', 'restore', 'symbolic-ref', 'cherry-pick', 'revert', 'tag', 'gc'].includes(args[0] ?? '')) {
      return bad(`forbidden subcommand ${args[0]}`)
    }
    if (!dirs().includes(dir)) return bad('git outside the project checkout')
    const wt = wtOf(dir)
    if (wt?.missing) return answer(128, '', `fatal: cannot change to '${dir}': No such file or directory\n`)

    const shape = args.join(' ')
    const sub = args[0]
    if (sub === 'push') {
      const m = args.length === 4 && args[1] === '--porcelain' && args[2] === 'fleet' ? /^refs\/heads\/([^:]+):refs\/heads\/\1$/.exec(args[3]!) : null
      if (!m) return bad('push not of the form push --porcelain fleet refs/heads/T:refs/heads/T')
      const t = m[1]!
      if (flags.noRemote) return answer(128, '', NO_REMOTE)
      const local = heads[t]
      if (local === undefined) return answer(1, '', `error: src refspec refs/heads/${t} does not match any\n`)
      const line = (flag: string, summary: string) => `To ${FLEET_URL}\n${flag}\trefs/heads/${t}:refs/heads/${t}\t${summary}\nDone\n`
      const remote = fleet[t]
      if (flags.hookDeclines) return answer(1, line('!', '[remote rejected] (pre-receive hook declined)'), ` ! [remote rejected] ${t} -> ${t} (pre-receive hook declined)\n`)
      if (remote === undefined) { fleet[t] = local; return answer(0, line('*', '[new branch]')) }
      if (remote === local) return answer(0, line('=', '[up to date]'))
      if (isAncestor(remote, local)) { fleet[t] = local; return answer(0, line(' ', `${remote.slice(0, 7)}..${local.slice(0, 7)}`)) }
      const why = tracking[t] === remote ? 'non-fast-forward' : 'fetch first'
      return answer(1, line('!', `[rejected] (${why})`), STDERR_REJECTED(t, why))
    }
    if (shape === 'fetch fleet') {
      if (flags.failFetch || flags.noRemote) return answer(128, '', NO_REMOTE)
      for (const k of Object.keys(tracking)) delete tracking[k]
      Object.assign(tracking, fleet)
      return answer(0)
    }
    if (shape === 'worktree list --porcelain -z') {
      let out = ''
      for (const w of worktrees) {
        out += `worktree ${w.path}\u0000HEAD ${(w.branch && heads[w.branch]) ?? A}\u0000`
        out += w.branch ? `branch refs/heads/${w.branch}\u0000` : 'detached\u0000'
        if (w.missing) out += 'prunable gitdir file points to non-existent location\u0000'
        out += '\u0000'
      }
      return answer(0, out)
    }
    if (shape === 'status --porcelain --untracked-files=no') {
      if (wt === undefined) return answer(128, '', 'fatal: not a git repository\n')
      return answer(0, wt.dirty ? ' M web/app.ts\n' : '')
    }
    if (sub === 'merge') {
      if (args.length !== 3 || args[1] !== '--ff-only') return bad('merge other than merge --ff-only <ref>')
      const m = /^refs\/remotes\/fleet\/(.+)$/.exec(args[2]!)
      if (!m) return bad('merge of a ref other than refs/remotes/fleet/<target>')
      if (wt === undefined || wt.branch === null) return bad('merge with no branch checked out')
      if (wt.dirty) violations.push(`merge in a dirty tree: ${argv.join(' ')}`)
      if (wt.branch !== m[1]) violations.push(`merge into ${wt.branch}, not the target ${m[1]}: ${argv.join(' ')}`)
      const target = tracking[m[1]!]
      if (target === undefined) return answer(1, '', `merge: ${args[2]} - not something we can merge\n`)
      const cur = heads[wt.branch]!
      if (cur === target) return answer(0, 'Already up to date.\n')
      if (!isAncestor(cur, target)) return answer(128, '', 'fatal: Not possible to fast-forward, aborting.\n')
      heads[wt.branch] = target
      return answer(0, `Updating ${cur.slice(0, 7)}..${target.slice(0, 7)}\nFast-forward\n web/app.ts | 2 +-\n`)
    }
    if (sub === 'merge-base') {
      const m = args.length === 4 && args[1] === '--is-ancestor' ? /^refs\/heads\/(.+)$/.exec(args[2]!) : null
      if (!m || args[3] !== `refs/remotes/fleet/${m[1]}`) return bad('merge-base other than --is-ancestor refs/heads/T refs/remotes/fleet/T')
      const x = resolve(args[2]!, dir), y = resolve(args[3]!, dir)
      if (x === undefined || y === undefined) return answer(128, '', 'fatal: Not a valid object name\n')
      return answer(isAncestor(x, y) ? 0 : 1)
    }
    if (sub === 'rev-parse') {
      const rest = args.slice(1)
      const refs = rest.filter(a => !['--verify', '-q', '--quiet'].includes(a))
      if (refs.length !== 1 || refs[0]!.startsWith('-')) return bad('rev-parse other than rev-parse [--verify] [-q] <ref>')
      const v = resolve(refs[0]!, dir)
      if (v === undefined) return rest.includes('-q') || rest.includes('--quiet') ? answer(1) : answer(128, '', `fatal: Needed a single revision\n`)
      return answer(0, `${v}\n`)
    }
    if (sub === 'update-ref') {
      const m = /^refs\/heads\/(.+)$/.exec(args[1] ?? '')
      if (!m || args.length !== 4 || args[2] !== `refs/remotes/fleet/${m[1]}`) {
        return bad('update-ref other than update-ref refs/heads/T refs/remotes/fleet/T <old>')
      }
      const t = m[1]!
      const old = args[3]!
      if (!/^[0-9a-f]{40}$/.test(old)) return bad('update-ref whose old value is not a sha')
      if (worktrees.some(w => w.branch === t)) violations.push(`update-ref of the checked-out branch ${t}: ${argv.join(' ')}`)
      if (heads[t] !== old) return answer(128, '', `fatal: update_ref failed for ref 'refs/heads/${t}': cannot lock ref\n`)
      const next = tracking[t]
      if (next === undefined) return answer(128, '', 'fatal: refs/remotes/fleet: not a valid SHA1\n')
      if (!isAncestor(old, next)) violations.push(`update-ref not a fast-forward: ${argv.join(' ')}`)
      heads[t] = next
      return answer(0)
    }
    return bad('a git command outside 4f\'s table')
  }

  on('process.run', ($, e) => {
    const init = e.init as Run['init']
    // 4d's startMode (mode.test.ts K1) and perhaps this part's push (G120) ask for the git root at
    // session start: answered with the checkout, in either spelling, and recorded nowhere (H1).
    const probe = e.argv[0] === 'git' && (
      (e.argv.length === 5 && e.argv[1] === '-C' && dirs().includes(e.argv[2]!) && e.argv[3] === 'rev-parse' && e.argv[4] === '--show-toplevel')
      || (e.argv.length === 3 && e.argv[1] === 'rev-parse' && e.argv[2] === '--show-toplevel'))
    if (probe) return { value: answer(0, `${CHECKOUT}\n`) } as never
    if (init?.timeoutMs !== undefined && init.timeoutMs > TEN_MINUTES) violations.push(`timeoutMs ${init.timeoutMs}`)
    log.push(`git:${e.argv[3] ?? e.argv[0]}`)
    if (flags.noGit) {
      runs.push({ argv: e.argv, init, exitCode: -1, stdout: '' })
      return { deny: 'spawn git ENOENT' } as never
    }
    const r = run(e.argv)
    runs.push({ argv: e.argv, init, exitCode: r.exitCode, stdout: r.stdout })
    return { value: r } as never
  })

  return {
    heads, fleet, tracking, worktrees, runs, violations,
    of: sub => runs.filter(r => r.argv[3] === sub),
    set: patch => { Object.assign(flags, patch) },
  }
}

// ---- the world ----------------------------------------------------------------------------------

type World = {
  fleetd: FakeFleetd
  git: Git
  state: StateLog
  /** `git:<sub>` and `fleetd:<call>`, in the order they ran. */
  log: string[]
  /** What the person was shown: toasts, and $.ui.log lines not sent to debug. */
  told: string[]
  /** Tool calls no plugin hook answered (they fell through to the world's fallback): always []. */
  reached: string[]
  start: () => Promise<unknown>
  /** A model call of fleet_assign: a dispatch of its own. */
  assign: (args?: Record<string, unknown>) => Promise<{ r: unknown; text: string }>
  /** Moves the mocked clock in steps of at most a second, each step a fresh $.state moment. */
  advance: (ms: number) => Promise<void>
}

type Reply = { project?: string | null; project_target?: string | null }

function world($: Engine, on: On, spec: RepoSpec, reply: Reply = { project: PROJECT, project_target: 'main' },
  host: Record<string, string> = { PATH: HOST_PATH }): World {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  mock.env(on, host)
  const state = recordState(on)
  const log: string[] = []
  const told: string[] = []
  const reached: string[] = []
  on('session.id', () => ({ value: 'sess-1' }) as never)
  on('session.cwd', () => ({ value: CWD }) as never)
  on('session.model', () => ({ value: 'test-model' }) as never)
  on('session.surfaces', () => ({ value: ['terminal'] }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.toast', ($, e) => { told.push(e.text); return { value: undefined } as never })
  on('ui.log', ($, e) => {
    const l = e as unknown as { text?: unknown; to?: unknown }
    if (l.to !== 'debug') told.push(String(l.text))
    return { value: undefined } as never
  })
  on('command.register', ($, e) => ({ value: { command: String((e as { name?: unknown }).name) } }) as never)
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }) as never)
  // Answered here, as tools.test.ts does: the kit's own registration loses this world's $.state
  // moment and timers (seen with a stub, 2026-10-20).
  on('tool.register', ($, e) => ({ value: { tool: `mcp__fleet__${(e as unknown as { name: string }).name}` } }) as never)
  // A tool call the plugin did not answer (its hook rejected, or none matched) lands here; a
  // fleet_assign whose pushBeforeAssign rejects does (seam 2: it never rejects). hygiene() checks.
  on('tool.call', ($, e) => { reached.push(String(e.tool)); return { result: `reached the engine: ${String(e.tool)}` } as never })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  // Above the fake fleetd: logs each call in the shared order, then lets the fake answer.
  on('http.fetch', { url: /\/v1\// }, ($, e, next) => {
    const m = /\/v1\/([^/?#]+)$/.exec(e.url)
    log.push(`fleetd:${m?.[1] ?? '?'}`)
    return next(e)
  })
  const fleetd = fakeFleetd(on, { poll_interval_ms: INTERVAL, ...reply })
  fleetd.answer('create_task', ok({ root: 42 }))
  const git = fakeGit(on, spec, log)
  let n = 0
  return {
    fleetd, git, state, log, told, reached,
    start: () => { state.commit(); return $.session.start(START) },
    assign: async (args = { template: 'software', input: 'add a /health route' }) => {
      state.commit()
      const r = await $.tool.call({ tool: 'mcp__fleet__fleet_assign', tool_use_id: `tu-${++n}`, ...args } as never)
      return { r, text: textOf(r) }
    },
    advance: async ms => {
      for (let left = ms; left > 0; left -= 1_000) {
        state.commit()
        await clock.advance(Math.min(1_000, left))
      }
    },
  }
}

/** The tool's answer as the model reads it, whatever its form. */
function textOf(r: unknown): string {
  const a = r as { deny?: unknown; text?: unknown; result?: unknown }
  if (typeof a.deny === 'string') return a.deny
  if (typeof a.text === 'string') return a.text
  return typeof a.result === 'string' ? a.result : JSON.stringify(a.result ?? '')
}

/** H1, checked at the end of every test. */
function hygiene(w: World): void {
  expect(w.git.violations).toEqual([])
  expect(w.reached).toEqual([])
  for (const r of w.git.runs) {
    expect(r.argv[0]).toBe('git')
    expect(r.argv[1]).toBe('-C')
    // N1–N3: an env names only FLEET_SOCKET and PATH, and FLEET_SOCKET is a socket option.
    const env = r.init?.env
    if (env !== undefined) {
      for (const k of Object.keys(env)) expect(['FLEET_SOCKET', 'PATH']).toContain(k)
      if ('FLEET_SOCKET' in env) expect(SOCKETS).toContain(env.FLEET_SOCKET)
    }
  }
}

/** The push and `fetch fleet` runs: the commands that reach fleetd through the helper (G153). */
const throughHelper = (w: World) => w.git.runs.filter(r => r.argv[3] === 'push' || (r.argv[3] === 'fetch' && r.argv[4] === 'fleet'))

/** The push path's -C: the cwd, or the git root show-toplevel answers (G120). */
const PUSH_DIRS = [CWD, CHECKOUT]
/** One push of `t`, exactly, from the cwd or its git root. */
function expectPush(r: Run | undefined, t: string): void {
  expect(r).toBeDefined()
  expect(r!.argv[0]).toBe('git')
  expect(r!.argv[1]).toBe('-C')
  expect(PUSH_DIRS).toContain(r!.argv[2])
  expect(r!.argv.slice(3)).toEqual(['push', '--porcelain', 'fleet', `refs/heads/${t}:refs/heads/${t}`])
}
/** A push-path command: -C the cwd or its git root, then exactly `rest`. */
function expectPushPath(r: Run | undefined, rest: string[]): void {
  expect(r).toBeDefined()
  expect(r!.argv.slice(0, 2)).toEqual(['git', '-C'])
  expect(PUSH_DIRS).toContain(r!.argv[2])
  expect(r!.argv.slice(3)).toEqual(rest)
}
/** The host commands but rev-parse (run as needed) and create_task, in order (other fleetd calls, such as 4c's own, left out). */
const work = (w: World) => w.log.filter(l => (l.startsWith('git:') && l !== 'git:rev-parse') || l === 'fleetd:create_task')
/** The runs but rev-parse (H1's table allows it as needed). */
const acting = (w: World) => w.git.runs.filter(r => r.argv[3] !== 'rev-parse')
const dirOf = (r: Run) => r.argv[2]

type FfRequest = { id: number; project: string; target: string; head: string; checkout: string }
const ffReq = (id: number, patch: Partial<FfRequest> = {}): FfRequest =>
  ({ id, project: PROJECT, target: 'main', head: F, checkout: CHECKOUT, ...patch })

/** The ff_done entries one poll's body carried. */
function ffDoneOf(body: Record<string, unknown> | undefined): Record<string, unknown>[] {
  const d = body?.ff_done
  if (d === undefined) return []
  expect(Array.isArray(d)).toBe(true)
  return d as Record<string, unknown>[]
}

/** F6's shape for every entry. */
function expectStrict(entry: Record<string, unknown>): void {
  for (const k of Object.keys(entry)) expect(['id', 'outcome', 'head']).toContain(k)
  expect(typeof entry.id).toBe('number')
  expect(FF_OUTCOMES).toContain(entry.outcome)
  if ('head' in entry) expect(typeof entry.head).toBe('string')
}

/**
 * Hands `reqs` to the plugin in the next poll's reply, then lets one more poll go. Returns the
 * ff_done entries the poll after the delivering one carried (G68: the next poll).
 */
async function deliverFf(w: World, ...reqs: FfRequest[]): Promise<Record<string, unknown>[]> {
  const before = w.fleetd.of('poll_wakes').length
  w.fleetd.queue('poll_wakes', ok({ wakes: [], ff_requests: reqs }))
  await w.advance(INTERVAL)
  expect(w.fleetd.of('poll_wakes').length).toBe(before + 1)
  for (const id of reqs.map(r => r.id)) {
    expect(ffDoneOf(w.fleetd.of('poll_wakes')[before]!.body).map(e => e.id)).not.toContain(id)
  }
  await w.advance(INTERVAL)
  const reporting = w.fleetd.of('poll_wakes')[before + 1]
  expect(reporting).toBeDefined()
  const entries = ffDoneOf(reporting!.body)
  for (const e of entries) expectStrict(e)
  return entries
}

// The repos the tests start from. The owner's checkout is CHECKOUT; CWD is inside it.
/** main checked out in the checkout itself. */
const onMain = (patch: Partial<Wt> = {}): Wt[] => [{ path: CHECKOUT, branch: 'main', ...patch }]
/** feature checked out in the checkout; main checked out in the linked worktree LINKED. */
const mainInLinked = (patch: Partial<Wt> = {}): Wt[] => [{ path: CHECKOUT, branch: 'feature' }, { path: LINKED, branch: 'main', ...patch }]
/** feature checked out in the checkout; main checked out nowhere. */
const mainNowhere = (): Wt[] => [{ path: CHECKOUT, branch: 'feature' }]

// ---- tests --------------------------------------------------------------------------------------

describe('the seam (X1)', () => {
  test('git.ts exports pushBeforeAssign, ffBody and ffOnReply, and ffBody has nothing to report at first', async ($) => {
    expect(typeof pushBeforeAssign).toBe('function')
    expect(typeof ffOnReply).toBe('function')
    expect(typeof ffBody).toBe('function')
    expect(ffDoneOf(ffBody($ as never))).toEqual([])
  })

})

describe('push before create_task (A1, A2; DESIGN §2b, G63)', () => {
  for (const target of ['main', 'release/2.x'] as const) {
    test(`the target ${target} is pushed with the full refspec from the cwd, then create_task is sent`, { options: CHAT }, async ($, on) => {
      const w = world($, on, { heads: { [target]: B, feature: B }, fleet: { [target]: A }, worktrees: [{ path: CHECKOUT, branch: 'feature' }] },
        { project: PROJECT, project_target: target })
      await w.start()
      const { text } = await w.assign()
      expect(acting(w)).toHaveLength(1)
      expectPush(w.git.of('push')[0], target)
      expect(work(w)).toEqual(['git:push', 'fleetd:create_task'])
      expect(w.git.fleet[target]).toBe(B)
      expect(w.git.fleet.feature).toBeUndefined()   // only the target goes
      expect(w.fleetd.of('create_task')).toHaveLength(1)
      expect(text).toContain('42')
      hygiene(w)
    })
  }

  test('a target the fleet already has (up to date) is pushed and create_task is sent', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: A }, worktrees: onMain() })
    await w.start()
    await w.assign()
    expect(acting(w)).toHaveLength(1)
    expectPush(w.git.of('push')[0], 'main')
    expect(work(w)).toEqual(['git:push', 'fleetd:create_task'])
    hygiene(w)
  })

  test('no project: nothing runs on the host, and create_task is sent', { options: CHAT }, async ($, on) => {
    // The same repo the first test pushes: a push here would succeed.
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain() }, { project: null, project_target: null })
    await w.start()
    await w.assign()
    expect(w.git.runs).toEqual([])
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    expect(w.git.fleet.main).toBe(A)
    hygiene(w)
  })

  test('a project with no target: nothing runs on the host, and create_task is sent', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain() }, { project: PROJECT, project_target: null })
    await w.start()
    await w.assign()
    expect(w.git.runs).toEqual([])
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    hygiene(w)
  })

})

describe('fleetd down: fleet_assign answers before any push (seam 2, amended)', () => {
  test('an attachment with a project, then fleetd down: nothing runs on the host, and the answer is the unreachable message', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain() })
    await w.start()
    w.fleetd.setDown(true)
    await w.advance(INTERVAL)                      // a poll fails: fleet.connection reads down
    const { text } = await w.assign()
    expect(w.git.runs).toEqual([])
    expect(text).toContain(`fleetd is not reachable at ${SOCK}`)
    expect(w.git.fleet.main).toBe(A)
    hygiene(w)
  })
})

describe('a push the fleet refuses (A3)', () => {
  test('a remote rejection (pre-receive hook): no create_task, the reason in the answer, no fast-forward tried', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain(), hookDeclines: true })
    await w.start()
    const { text } = await w.assign()
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    expect(text).toContain('pre-receive hook declined')
    expect(acting(w).map(r => r.argv[3])).toEqual(['push'])
    hygiene(w)
  })

  test('git failing with no ref line (no remote fleet): no create_task, git’s line in the answer', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain(), noRemote: true })
    await w.start()
    const { text } = await w.assign()
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    expect(text).toContain("'fleet' does not appear to be a git repository")
    expect(acting(w).map(r => r.argv[3])).toEqual(['push'])
    hygiene(w)
  })

  test('git that cannot start: the tool itself answers with the spawn error, nothing is created, and no fast-forward is tried', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain(), noGit: true })
    await w.start()
    const { text } = await w.assign()
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    expect(text).not.toContain('reached the engine')   // the plugin answered: pushBeforeAssign did not reject
    expect(text).toContain('ENOENT')                    // the spawn error is the reason
    expect(text).not.toContain('42')
    expect(acting(w).map(r => r.argv[3])).toEqual(['push'])   // a spawn failure is not "behind": no fetch
    expect(w.git.fleet.main).toBe(A)
    hygiene(w)
  })
})

describe('a push rejected as behind tries the fast-forward first (A4, A5; G63)', () => {
  for (const why of ['fetch first', 'non-fast-forward'] as const) {
    test(`(${why}) target checked out in the checkout and clean: fast-forwarded, then create_task`, { options: CHAT }, async ($, on) => {
      // non-fast-forward: the checkout's refs/remotes/fleet/main already has fleet's commit.
      const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: why === 'non-fast-forward' ? { main: F } : { main: A }, worktrees: onMain() })
      await w.start()
      await w.assign()
      const subs = w.git.runs.map(r => r.argv[3])
      expectPush(w.git.of('push')[0], 'main')
      expect(w.git.of('push')[0]!.exitCode).toBe(1)
      const at = (s: string) => subs.indexOf(s)
      expect(at('fetch')).toBeGreaterThan(at('push'))
      expect(at('worktree')).toBeGreaterThan(at('fetch'))
      expect(at('status')).toBeGreaterThan(at('worktree'))
      expect(at('merge')).toBeGreaterThan(at('status'))
      expect(PUSH_DIRS).toContain(dirOf(w.git.of('fetch')[0]!))
      expect(dirOf(w.git.of('status')[0]!)).toBe(CHECKOUT)   // worktreeFor's path, not the cwd
      expect(w.git.of('merge').map(r => r.argv)).toEqual([['git', '-C', CHECKOUT, 'merge', '--ff-only', 'refs/remotes/fleet/main']])
      for (const p of w.git.of('push')) expectPush(p, 'main')
      expect(w.git.heads.main).toBe(F)
      expect(w.git.fleet.main).toBe(F)
      const l = work(w)
      expect(l.indexOf('fleetd:create_task')).toBeGreaterThan(l.lastIndexOf('git:merge'))
      expect(w.fleetd.of('create_task')).toHaveLength(1)
      hygiene(w)
    })
  }

  test('target checked out nowhere: merge-base, update-ref with the old sha, then create_task; the checkout’s branch untouched', { options: CHAT }, async ($, on) => {
    // feature sits on A, an ancestor of fleet's main: a merge in the checkout would fast-forward it.
    const w = world($, on, { heads: { main: A, feature: A }, fleet: { main: F }, worktrees: mainNowhere() })
    await w.start()
    await w.assign()
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('merge-base')).toHaveLength(1)
    expectPushPath(w.git.of('merge-base')[0], ['merge-base', '--is-ancestor', 'refs/heads/main', 'refs/remotes/fleet/main'])
    expect(w.git.of('update-ref')).toHaveLength(1)
    expectPushPath(w.git.of('update-ref')[0], ['update-ref', 'refs/heads/main', 'refs/remotes/fleet/main', A])
    const subs = w.git.runs.map(r => r.argv[3])
    expect(subs.indexOf('update-ref')).toBeGreaterThan(subs.indexOf('merge-base'))
    expect(w.git.heads.main).toBe(F)
    expect(w.git.heads.feature).toBe(A)
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    hygiene(w)
  })

  test('behind and the target’s tree dirty: nothing moves, no create_task, the answer says the checkout is behind', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain({ dirty: true }) })
    await w.start()
    const { text } = await w.assign()
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads.main).toBe(A)
    expect(w.git.fleet.main).toBe(F)
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    expect(text).toContain('main')
    expect(text).toMatch(/behind/i)
    expect(text).not.toContain('42')
    hygiene(w)
  })

  test('behind and dirty in a linked worktree: no update-ref either (the branch is checked out there)', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A, feature: A }, fleet: { main: F }, worktrees: mainInLinked({ dirty: true }) })
    await w.start()
    await w.assign()
    expect(dirOf(w.git.of('status')[0]!)).toBe(LINKED)
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads).toEqual({ main: A, feature: A })
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    hygiene(w)
  })

  test('diverged, checked out and clean: nothing moves, no create_task, the answer says so', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    const { text } = await w.assign()
    expect(w.git.heads.main).toBe(B)
    expect(w.git.fleet.main).toBe(F)
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    expect(text).toContain('main')
    expect(text).toMatch(/behind/i)
    for (const p of w.git.of('push')) expectPush(p, 'main')
    hygiene(w)
  })

  test('diverged, checked out nowhere: no update-ref, no create_task', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B, feature: A }, fleet: { main: F }, worktrees: mainNowhere() })
    await w.start()
    await w.assign()
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads).toEqual({ main: B, feature: A })
    expect(w.fleetd.of('create_task')).toHaveLength(0)
    hygiene(w)
  })
})

describe('the fast-forward on an ff request (F1–F4; DESIGN §4 Merge, G68)', () => {
  test('checked out in the checkout and clean: fetch, worktrees, status, merge --ff-only; outcome ff with fleet’s head', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: { main: A }, worktrees: onMain() })
    await w.start()
    const done = await deliverFf(w, ffReq(11, { head: STALE }))
    expect(done).toEqual([{ id: 11, outcome: 'ff', head: F }])
    const subs = w.git.runs.map(r => r.argv[3])
    expect(acting(w)[0]!.argv).toEqual(['git', '-C', CHECKOUT, 'fetch', 'fleet'])
    expect(subs.indexOf('worktree')).toBeGreaterThan(subs.indexOf('fetch'))
    expect(subs.indexOf('status')).toBeGreaterThan(subs.indexOf('worktree'))
    expect(subs.indexOf('merge')).toBeGreaterThan(subs.indexOf('status'))
    expect(w.git.of('worktree').map(dirOf)).toEqual([CHECKOUT])
    expect(w.git.of('status').map(r => r.argv)).toEqual([['git', '-C', CHECKOUT, 'status', '--porcelain', '--untracked-files=no']])
    expect(w.git.of('merge').map(r => r.argv)).toEqual([['git', '-C', CHECKOUT, 'merge', '--ff-only', 'refs/remotes/fleet/main']])
    expect(w.git.of('push')).toEqual([])
    expect(w.git.heads.main).toBe(F)
    hygiene(w)
  })

  test('checked out in a linked worktree: status and merge run there, and the checkout’s own branch is untouched', { options: CHAT }, async ($, on) => {
    // feature (in CHECKOUT) sits on A: merging fleet/main there would fast-forward it too.
    const w = world($, on, { heads: { main: A, feature: A }, fleet: { main: F }, worktrees: mainInLinked() })
    await w.start()
    const done = await deliverFf(w, ffReq(12))
    expect(done).toEqual([{ id: 12, outcome: 'ff', head: F }])
    expect(w.git.of('status').map(dirOf)).toEqual([LINKED])
    expect(w.git.of('merge').map(r => r.argv)).toEqual([['git', '-C', LINKED, 'merge', '--ff-only', 'refs/remotes/fleet/main']])
    expect(w.git.heads).toEqual({ main: F, feature: A })
    hygiene(w)
  })

  test('checked out and dirty: no merge, no update-ref, outcome dirty, and the person is told', { options: CHAT }, async ($, on) => {
    // This fake's merge goes through in a dirty tree (as git's does when the changes do not overlap).
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain({ dirty: true }) })
    await w.start()
    const toldBefore = w.told.length
    const done = await deliverFf(w, ffReq(13))
    expect(done.map(e => [e.id, e.outcome])).toEqual([[13, 'dirty']])
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads.main).toBe(A)
    expect(w.told.slice(toldBefore).some(t => t.includes('main'))).toBe(true)
    hygiene(w)
  })

  test('dirty in a linked worktree: no update-ref fallback (the branch is checked out there)', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A, feature: A }, fleet: { main: F }, worktrees: mainInLinked({ dirty: true }) })
    await w.start()
    const done = await deliverFf(w, ffReq(14))
    expect(done.map(e => e.outcome)).toEqual(['dirty'])
    expect(w.git.of('status').map(dirOf)).toEqual([LINKED])
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads).toEqual({ main: A, feature: A })
    hygiene(w)
  })

  test('checked out, clean, not a fast-forward: nothing moves, outcome diverged, and the person is told', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    const toldBefore = w.told.length
    const done = await deliverFf(w, ffReq(15))
    expect(done.map(e => [e.id, e.outcome])).toEqual([[15, 'diverged']])
    expect(w.git.heads.main).toBe(B)
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.told.slice(toldBefore).some(t => t.includes('main'))).toBe(true)
    hygiene(w)
  })

  test('checked out nowhere: merge-base, then update-ref with the old sha; outcome not-checked-out-moved', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A, feature: A }, fleet: { main: F }, worktrees: mainNowhere() })
    await w.start()
    const done = await deliverFf(w, ffReq(16, { head: STALE }))
    expect(done).toEqual([{ id: 16, outcome: 'not-checked-out-moved', head: F }])
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('status')).toEqual([])
    expect(w.git.of('merge-base').map(r => r.argv)).toEqual([['git', '-C', CHECKOUT, 'merge-base', '--is-ancestor', 'refs/heads/main', 'refs/remotes/fleet/main']])
    expect(w.git.of('update-ref').map(r => r.argv)).toEqual([['git', '-C', CHECKOUT, 'update-ref', 'refs/heads/main', 'refs/remotes/fleet/main', A]])
    const subs = w.git.runs.map(r => r.argv[3])
    expect(subs.indexOf('merge-base')).toBeGreaterThan(subs.indexOf('fetch'))
    expect(subs.indexOf('update-ref')).toBeGreaterThan(subs.indexOf('merge-base'))
    expect(w.git.heads).toEqual({ main: F, feature: A })
    hygiene(w)
  })

  test('checked out nowhere and diverged: no update-ref; outcome diverged', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B, feature: A }, fleet: { main: F }, worktrees: mainNowhere() })
    await w.start()
    const done = await deliverFf(w, ffReq(17))
    expect(done.map(e => [e.id, e.outcome])).toEqual([[17, 'diverged']])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads).toEqual({ main: B, feature: A })
    hygiene(w)
  })
})

describe('the request names the work (F5)', () => {
  test('the request’s target and checkout are used, not the attachment’s target nor the cwd', { options: CHAT }, async ($, on) => {
    // The attachment's target is main, which a mod reading it would fast-forward instead.
    const w = world($, on, { heads: { main: A, release: A }, fleet: { main: F, release: G }, worktrees: [{ path: CHECKOUT, branch: 'release' }] })
    await w.start()
    const done = await deliverFf(w, ffReq(21, { target: 'release', head: STALE }))
    expect(done).toEqual([{ id: 21, outcome: 'ff', head: G }])
    expect(w.git.of('fetch').map(dirOf)).toEqual([CHECKOUT])
    expect(w.git.of('merge').map(r => r.argv)).toEqual([['git', '-C', CHECKOUT, 'merge', '--ff-only', 'refs/remotes/fleet/release']])
    expect(w.git.heads).toEqual({ main: A, release: G })
    hygiene(w)
  })

  test('two requests in one reply are both run and both reported on the next poll', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A, release: A }, fleet: { main: F, release: G }, worktrees: [{ path: CHECKOUT, branch: 'main' }] })
    await w.start()
    const done = await deliverFf(w, ffReq(22), ffReq(23, { target: 'release', head: G }))
    const byId = new Map(done.map(e => [e.id, e]))
    expect([...byId.keys()].sort()).toEqual([22, 23])
    expect(byId.get(22)).toEqual({ id: 22, outcome: 'ff', head: F })
    expect(byId.get(23)).toEqual({ id: 23, outcome: 'not-checked-out-moved', head: G })
    expect(w.git.heads).toEqual({ main: F, release: G })
    hygiene(w)
  })
})

describe('the report (F6)', () => {
  test('ff_done is sent once: the polls after the report do not repeat it', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    expect((await deliverFf(w, ffReq(31))).map(e => e.id)).toEqual([31])
    const n = w.fleetd.of('poll_wakes').length
    await w.advance(INTERVAL * 3)
    const later = w.fleetd.of('poll_wakes').slice(n)
    expect(later.length).toBe(3)
    for (const p of later) expect(ffDoneOf(p.body)).toEqual([])
    hygiene(w)
  })

  test('a report on a poll that did not land (fleetd down) goes on the next poll that does', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    w.fleetd.queue('poll_wakes', ok({ wakes: [], ff_requests: [ffReq(32)] }))
    await w.advance(INTERVAL)                      // the request arrives; the fast-forward runs
    expect(w.git.heads.main).toBe(F)
    w.fleetd.setDown(true)
    await w.advance(INTERVAL)                      // the report's poll is refused
    w.fleetd.setDown(false)
    const n = w.fleetd.requests.length
    await w.advance(INTERVAL)
    const landed = w.fleetd.requests.slice(n).filter(r => r.call === 'poll_wakes')
    expect(landed.length).toBeGreaterThanOrEqual(1)
    const entries = ffDoneOf(landed[0]!.body)
    for (const e of entries) expectStrict(e)
    expect(entries.map(e => [e.id, e.outcome])).toEqual([[32, 'ff']])
    hygiene(w)
  })
})

describe('only when asked (F7)', () => {
  test('polls with no ff_requests run nothing on the host; one with a request then does', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    w.fleetd.queue('poll_wakes', ok({ wakes: [] }), ok({ wakes: [] }), ok({ wakes: [] }))
    await w.advance(INTERVAL * 3)
    expect(w.git.runs).toEqual([])
    const done = await deliverFf(w, ffReq(41))
    expect(done.map(e => e.id)).toEqual([41])
    expect(w.git.runs.length).toBeGreaterThan(0)
    expect(w.git.of('push')).toEqual([])
    hygiene(w)
  })
})

describe('failures move nothing (F8; G119)', () => {
  test('a failed fetch: nothing moves and nothing is reported (a report would close the request); fleetd’s resend then fast-forwards', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain(), failFetch: true })
    await w.start()
    w.fleetd.pushFf({ id: 51, project: PROJECT, target: 'main', head: F, checkout: CHECKOUT })
    await w.advance(INTERVAL * 3)                  // fleetd resends it on every poll, fetch failing each time
    expect(w.git.of('fetch').length).toBeGreaterThanOrEqual(2)
    for (const p of w.fleetd.of('poll_wakes')) expect(ffDoneOf(p.body).map(e => e.id)).not.toContain(51)
    expect(w.fleetd.ffDone).toEqual([])
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads.main).toBe(A)
    w.git.set({ failFetch: false })
    await w.advance(INTERVAL * 2)
    expect(w.fleetd.ffDone).toEqual([{ id: 51, outcome: 'ff', head: F }])
    expect(w.git.heads.main).toBe(F)
    hygiene(w)
  })

  test('the target’s worktree path is missing (prunable): no merge, no update-ref, no outcome claiming a move', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A, feature: A }, fleet: { main: F }, worktrees: mainInLinked({ missing: true }) })
    await w.start()
    const done = await deliverFf(w, ffReq(52))
    for (const e of done) expect(['ff', 'not-checked-out-moved']).not.toContain(e.outcome)
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.of('update-ref')).toEqual([])
    expect(w.git.heads).toEqual({ main: A, feature: A })
    hygiene(w)
  })

  test('a failed status on one request does not stop the next in the same reply (seam: "for each of data.ff_requests")', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A, feature: A, release: A }, fleet: { main: F, release: G }, worktrees: mainInLinked({ missing: true }) })
    await w.start()
    const done = await deliverFf(w, ffReq(53), ffReq(54, { target: 'release', head: G }))
    for (const e of done.filter(e => e.id === 53)) expect(['ff', 'not-checked-out-moved']).not.toContain(e.outcome)
    expect(done.filter(e => e.id === 54)).toEqual([{ id: 54, outcome: 'not-checked-out-moved', head: G }])
    expect(w.git.of('merge')).toEqual([])
    expect(w.git.heads).toEqual({ main: A, feature: A, release: G })
    hygiene(w)
  })
})

describe('push and fetch reach fleetd through git-remote-fleet (N1–N4; G153, G160)', () => {
  const only = (sock: string) => ({ FLEET_SOCKET: sock })
  const withHelper = (sock: string) => ({ FLEET_SOCKET: sock, PATH: `${HELPER_DIR}:${HOST_PATH}` })

  test('N1, N2: the push before create_task carries FLEET_SOCKET = the socket option, and nothing else', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain() })
    await w.start()
    await w.assign()
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toEqual(['push'])
    expect(runs[0]!.init?.env).toEqual(only(SOCK))
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    hygiene(w)
  })

  test('N1: a dev fleetd’s socket (not the default) is the one set, on the push and on the fast-forward’s fetch', { options: { role: 'client', socket: DEV_SOCK } }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: { main: A }, worktrees: onMain() })
    await w.start()
    await w.assign()
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toContain('push')
    expect(runs.map(r => r.argv[3])).toContain('fetch')
    for (const r of runs) expect(r.init?.env).toEqual(only(DEV_SOCK))
    expect(w.git.heads.main).toBe(F)
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    hygiene(w)
  })

  test('N1, N2: an ff request’s fetch carries FLEET_SOCKET, and nothing else', { options: CHAT }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    const done = await deliverFf(w, ffReq(61))
    expect(done).toEqual([{ id: 61, outcome: 'ff', head: F }])
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toEqual(['fetch'])
    expect(runs[0]!.init?.env).toEqual(only(SOCK))
    hygiene(w)
  })

  // N3 and N4 are G160's: these rows fail until plugin.json has the `helper` option and git.ts reads it.
  test('N3 (G160): the helper option goes first on the push’s and the fetch’s PATH, before the host’s', { options: { ...CHAT, helper: HELPER_DIR } }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: { main: A }, worktrees: onMain() })
    await w.start()
    await w.assign()
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toContain('push')
    expect(runs.map(r => r.argv[3])).toContain('fetch')
    for (const r of runs) expect(r.init?.env).toEqual(withHelper(SOCK))
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    hygiene(w)
  })

  test('N3 (G160): and on an ff request’s fetch', { options: { role: 'client', socket: DEV_SOCK, helper: HELPER_DIR } }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain() })
    await w.start()
    const done = await deliverFf(w, ffReq(62))
    expect(done).toEqual([{ id: 62, outcome: 'ff', head: F }])
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toEqual(['fetch'])
    expect(runs[0]!.init?.env).toEqual(withHelper(DEV_SOCK))
    hygiene(w)
  })

  test('N3 (G160): with no host PATH, the helper is followed by /usr/bin:/bin (fleet.ts’s fallback)', { options: { ...CHAT, helper: HELPER_DIR } }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: { main: A }, worktrees: onMain() },
      { project: PROJECT, project_target: 'main' }, {})
    await w.start()
    await w.assign()
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toContain('push')
    expect(runs.map(r => r.argv[3])).toContain('fetch')
    for (const r of runs) expect(r.init?.env).toEqual({ FLEET_SOCKET: SOCK, PATH: `${HELPER_DIR}:/usr/bin:/bin` })
    expect(w.fleetd.of('create_task')).toHaveLength(1)
    hygiene(w)
  })

  test('N2: an empty helper option leaves PATH alone, on the push and the fetch', { options: { ...CHAT, helper: '' } }, async ($, on) => {
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: { main: A }, worktrees: onMain() })
    await w.start()
    await w.assign()
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toContain('fetch')
    for (const r of runs) expect(r.init?.env).toEqual(only(SOCK))
    hygiene(w)
  })

  test('N2: an attach reply naming a helper or a path changes nothing: the push’s env stays exactly FLEET_SOCKET', { options: CHAT }, async ($, on) => {
    const planted = '/home/fleet/planted/bin'
    const reply = { project: PROJECT, project_target: 'main', helper: planted, helper_path: planted, helper_dir: planted, path: planted, PATH: planted } as Reply
    const w = world($, on, { heads: { main: A }, fleet: { main: F }, tracking: { main: A }, worktrees: onMain() }, reply)
    await w.start()
    await w.assign()
    const runs = throughHelper(w)
    expect(runs.map(r => r.argv[3])).toContain('push')
    expect(runs.map(r => r.argv[3])).toContain('fetch')
    for (const r of runs) expect(r.init?.env).toEqual(only(SOCK))
    hygiene(w)
  })

  // N4: G160's validation of the option, one row per refused shape, on both paths.
  const BAD_HELPERS: readonly [string, string][] = [
    ['not absolute', 'fleetd/bin'],
    ['holding a colon', '/opt/fleet/bin:/tmp/x'],
    ['holding a newline', '/opt/fleet\nbin'],
    ['holding a tab', '/opt/fleet\tbin'],
    ['holding an escape', '/opt/fleet\u001bbin'],
    ['holding a NUL', '/opt/fleet\u0000bin'],
    ['holding a DEL', '/opt/fleet\u007fbin'],
    ['holding a C1 control', '/opt/fleet\u0085bin'],
  ]
  for (const [shape, helper] of BAD_HELPERS) {
    test(`N4 (G160): a helper ${shape}: the push is refused naming the option, no git runs, nothing is created`, { options: { ...CHAT, helper } }, async ($, on) => {
      const w = world($, on, { heads: { main: B }, fleet: { main: A }, worktrees: onMain() })
      await w.start()
      const { text } = await w.assign()
      expect(w.git.runs).toEqual([])
      expect(w.fleetd.of('create_task')).toHaveLength(0)
      expect(text).toContain('helper')
      expect(text).not.toContain('42')
      expect(w.git.fleet.main).toBe(A)
      hygiene(w)
    })

    test(`N4 (G160): a helper ${shape}: an ff request runs no git, reports nothing, and the person is told naming the option`, { options: { ...CHAT, helper } }, async ($, on) => {
      const w = world($, on, { heads: { main: A }, fleet: { main: F }, worktrees: onMain() })
      await w.start()
      const toldBefore = w.told.length
      const done = await deliverFf(w, ffReq(63))
      expect(done.map(e => e.id)).not.toContain(63)
      expect(w.git.runs).toEqual([])
      expect(w.git.heads.main).toBe(A)
      expect(w.told.slice(toldBefore).some(t => t.includes('helper'))).toBe(true)
      hygiene(w)
    })
  }
})
