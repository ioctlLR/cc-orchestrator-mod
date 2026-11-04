// The agent role's four git tools (STEP-2-PLAN §3 4j; DESIGN §6 Read-only types; G451, G462, G463):
// fleet_git_log, fleet_git_diff, fleet_git_show and fleet_git_status, each one `$.process.run` of
// git as lib/agent-schemas.ts's gitArgv builds it. Run only after fleetd's allow (index.ts).
//
// Before the first op the session reads two facts once (G463 as amended): the object format and the
// configured filter drivers, with the same fixed -c prefix. A read is good only when its stdout is
// whole and its exit is 0 (the driver read: 0, or 1 with nothing printed, which is "no drivers"),
// and the format is exactly sha1 or sha256; anything else denies the call with no op run. Only a
// good read is kept, so a failed one is tried again on the next call. GIT_DIR and GIT_WORK_TREE are
// fleetd's, from the launch environment: the mod sets neither (G451).
import type { EngineInterface } from 'claude-code'
import type { FleetOptions } from '../options.ts'
import {
  GIT_ENV, GIT_OUTPUT_CAP, cutUtf8, filterDriversArgv, gitArgv, objectFormatArgv, parseFilterDrivers,
  type GitFacts,
} from '../lib/agent-schemas.ts'

type Answer = { result: string } | { deny: string }

/** A session's git facts: the good read once made, or the read in flight. */
export type FactsCell = { facts?: GitFacts; pending?: Promise<GitFacts | { error: string }> }

/** How long one git run may take before it is killed and the call denied. */
const GIT_TIMEOUT_MS = 120_000

const CUT_NOTE = `\n[fleet: output cut at ${GIT_OUTPUT_CAP / 1024} KiB; narrow the call with paths, a count or a revision]`

/** Text cut at the cap, with the note when it was cut here or by the engine. */
function capped(text: string, engineCut: boolean): string {
  const { text: kept, cut } = cutUtf8(text, GIT_OUTPUT_CAP)
  return cut || engineCut ? kept + CUT_NOTE : kept
}

/** One git run with GIT_ENV over the host's environment; never throws. */
async function runOnce($: EngineInterface, argv: string[]) {
  try {
    // The token is blanked in git's environment as defence in depth: init.env can only add or override, and the
    // claude process's own environment holds it (SPIKE.md §14 item 4).
    return await $.process.run(argv, { env: { ...GIT_ENV, CLAUDE_CODE_OAUTH_TOKEN: '' }, timeoutMs: GIT_TIMEOUT_MS })
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/** Reads the object format and the filter drivers (G463); an error names what failed. */
async function readFacts($: EngineInterface): Promise<GitFacts | { error: string }> {
  const f = await runOnce($, objectFormatArgv())
  if ('error' in f) return { error: `fleet: could not read the repository's object format: ${f.error}` }
  const m = /^(sha1|sha256)\n?$/.exec(f.stdout)
  if (f.exitCode !== 0 || f.isStdoutTruncated || m === null) {
    return { error: `fleet: could not read the repository's object format (exit ${f.exitCode}): ${cutUtf8(f.stderr, 1024).text}`.trimEnd() }
  }
  const format = m[1] as GitFacts['format']
  const d = await runOnce($, filterDriversArgv())
  if ('error' in d) return { error: `fleet: could not read the repository's filter drivers: ${d.error}` }
  let drivers: string[] | null = null
  if (!d.isStdoutTruncated) {
    if (d.exitCode === 0) drivers = parseFilterDrivers(d.stdout)
    else if (d.exitCode === 1 && d.stdout === '') drivers = []
  }
  if (drivers === null) {
    return { error: `fleet: could not read the repository's filter drivers (exit ${d.exitCode}): ${cutUtf8(d.stderr, 1024).text}`.trimEnd() }
  }
  return { format, drivers }
}

/** The session's facts, read at most once while good; concurrent first calls share one read. */
async function factsOf($: EngineInterface, cell: FactsCell): Promise<GitFacts | { error: string }> {
  if (cell.facts !== undefined) return cell.facts
  if (cell.pending === undefined) {
    cell.pending = readFacts($).then(r => {
      if (!('error' in r)) cell.facts = r
      cell.pending = undefined
      return r
    }, (err: unknown) => {
      cell.pending = undefined
      return { error: `fleet: could not read the repository: ${err instanceof Error ? err.message : String(err)}` }
    })
  }
  return cell.pending
}

/**
 * Runs one git tool whose call fleetd allowed: the facts, the argv (arguments refused here, after
 * fleetd's wire hook saw the attempt, G463), one git run, and its output cut at the cap. A non-zero
 * exit is a deny holding git's stderr (G462). Never throws.
 */
export async function runGit($: EngineInterface, cell: FactsCell, options: FleetOptions, name: string, args: Record<string, unknown>): Promise<Answer> {
  if (!options.git) return { deny: `fleet: ${name} is not offered to this agent (its type has no git tools)` }
  const facts = await factsOf($, cell)
  if ('error' in facts) return { deny: facts.error }
  const built = gitArgv(name, args, facts)
  if ('error' in built) return { deny: built.error }
  if (built.argv[0] !== 'git') return { deny: `fleet: ${name} could not complete in the mod` }   // a backstop: only git runs
  const r = await runOnce($, built.argv)
  if ('error' in r) return { deny: `fleet: ${name}: git did not finish: ${r.error}` }
  if (r.exitCode !== 0) return { deny: `git exited ${r.exitCode}: ${capped(r.stderr, r.isStderrTruncated)}` }
  return { result: r.stdout === '' && !r.isStdoutTruncated ? '(git printed nothing)' : capped(r.stdout, r.isStdoutTruncated) }
}
