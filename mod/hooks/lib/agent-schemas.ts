// The agent role's tool schemas and the git tools' argument rules (STEP-2-PLAN §3 4j; DESIGN §6
// Read-only types, §10; G451). Pure: no `$`, no Node APIs, no imports outside mod/hooks/lib.
// The rules are pinned in test/mod-lib/agent-schemas.test.ts's header.
//
// STUB: 4j's test-writer laid the seam; the implementer fills it.
import type { JsonSchemaObject } from './schemas.ts'

export const AGENT_STUBS = ['fleet_handoff', 'fleet_ask', 'fleet_escalate', 'fleet_verdict', 'fleet_answer'] as const
export type AgentStub = (typeof AGENT_STUBS)[number]

export const AGENT_GIT_TOOLS = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'] as const
export type AgentGitTool = (typeof AGENT_GIT_TOOLS)[number]

export type AgentTool = AgentStub | AgentGitTool

/** One input schema per agent tool, passed to $.tool.register as `inputSchema`. */
export const AGENT_SCHEMAS: Record<AgentTool, JsonSchemaObject> = {} as Record<AgentTool, JsonSchemaObject>

/** One description per agent tool. */
export const AGENT_DESCRIPTIONS: Record<AgentTool, string> = {} as Record<AgentTool, string>

/** The fixed text each stub answers on fleetd's allow. */
export const STUB_ANSWERS: Record<AgentStub, string> = {} as Record<AgentStub, string>

/** The environment every git tool's `$.process.run` sets over the host's (G451). */
export const GIT_ENV: Readonly<Record<string, string>> = {}

/** The git tools' output cap in bytes (G451: 64 KiB). */
export const GIT_OUTPUT_CAP = 0

export type ObjectFormat = 'sha1' | 'sha256'

/** The empty tree's id per object format (G463; fleetd's runners/run.ts has the same two). */
export const EMPTY_TREE: Readonly<Record<ObjectFormat, string>> = {} as Record<ObjectFormat, string>

/**
 * What a session learns once about its repository before the first git op (G463): the object
 * format (it picks the `--attr-source` empty tree) and the filter drivers its config names (each
 * neutralized with `-c filter.<d>.clean= -c filter.<d>.smudge= -c filter.<d>.process=
 * -c filter.<d>.required=false`, since `$GIT_DIR/info/attributes` can name one).
 *
 * The rest the fixed prefix neutralizes by itself: fsmonitor, hooks, diff.external,
 * log.showSignature, format.pretty (`-c format.pretty=medium`, since a `%G?` there runs gpg.program
 * whatever log.showSignature says), the attributes file, and submodules (`-c diff.submodule=short`,
 * `--ignore-submodules=dirty` after the op), so a nested repository's drivers never run.
 */
export type GitFacts = { format: ObjectFormat; drivers: readonly string[] }

/**
 * The argv for one git tool's call, or why its arguments are refused (a one-line message naming
 * the offending field). `args` is the tool's input less the call's envelope.
 */
export function gitArgv(_name: string, _args: unknown, _facts: GitFacts): { argv: string[] } | { error: string } {
  throw new Error('not implemented')
}

/** The argv that reads the repository's object format (`rev-parse --show-object-format`), run once per session. */
export function objectFormatArgv(): string[] {
  throw new Error('not implemented')
}

/** The argv that lists the configured filter drivers (`config --name-only --get-regexp '^filter\\.'`), run once per session. */
export function filterDriversArgv(): string[] {
  throw new Error('not implemented')
}

/**
 * The driver names in that read's stdout, each once, in first-seen order ('' gives []). Per
 * non-empty line, three ways: an exact two-level line `^filter\.[^.]+$` is skipped; a line
 * `filter.<d>.<key>` with a non-empty <d> (dots allowed) gives <d>, unless <d> holds `=` (a `-c`
 * cannot neutralize it), which makes the answer null; any other line makes it null. The caller
 * treats null as a failed read.
 */
export function parseFilterDrivers(_stdout: string): string[] | null {
  throw new Error('not implemented')
}
