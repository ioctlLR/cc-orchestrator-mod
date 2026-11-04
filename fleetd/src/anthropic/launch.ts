// Sub-item 4h: the Anthropic agent's launch line (STEP-2-PLAN §2.8 4h, §3 Item 4 → 4h; DESIGN §11a "Anthropic
// agent launch line", §6 Sandboxes and Read-only types; G434, G441, G442, G443, G457). The contract, rule by rule,
// is the header of test/anthropic/launch.test.ts. Stub: the implementer fills it in.
//
// buildLine: DESIGN §11a's `claude -p` line inside fleetd's netLineSecret (4a), cwd the worktree read-only, behind
// `EgressProxy.open('claude-<attemptId>-<session>', ['api.anthropic.com:443'])`. The token goes only into the
// secret payload (`CLAUDE_CODE_OAUTH_TOKEN`), never into argv, the plain env, the settings or a file. The session's
// config dir and its prompt file are laid out per G441 (`<workers>/<task>/<n>/<seq>/` and
// `<workers>/<task>/<n>/<seq>.prompt.md`), the prompt file outside the writable config dir.
//
// Seams changed from §2.8's sketch (gaps listed in the test header):
// - `egress` is `Pick<EgressProxy, 'open'>` (tests pass a recording fake; EgressProxy satisfies it);
// - `home` added (the sandbox's $HOME; default the realpath of os.homedir()), `debugFile` added (tests only, G443);
// - ClaudeLine gains `tools` (the `--tools` list as passed, for 4h's G459 check of a callback's tool);
// - the proxy id uses the attempts row id, not n: the proxy's ids are global, and n repeats across tasks.

import type { LaunchSpec } from '../backends/types.ts';
import type { AgentType } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { EgressBox, EgressProxy } from '../egress/proxy.ts';
import type { TaskId } from '../domain.ts';

/** The fd bwrap reads the secret `--setenv` list from (`--args 3`, SPIKE §14 item 4). */
export const SECRET_FD = 3;
/** The only host the line may reach (A-S4). */
export const ANTHROPIC_ALLOW: readonly string[] = Object.freeze(['api.anthropic.com:443']);
/** G443: PATH inside the line. */
export const LINE_PATH = '/usr/bin:/bin';
/** The mod's tools as the engine names them (DESIGN §10, G61). */
export const FLEET_PREFIX = 'mcp__fleet__';
/** G434: a check node's stubs (a judge, Fable, a ladder rung). */
export const CHECK_STUBS: readonly string[] = Object.freeze(['fleet_verdict', 'fleet_answer', 'fleet_escalate']);
/** G434: a producer's stubs. */
export const PRODUCE_STUBS: readonly string[] = Object.freeze(['fleet_handoff', 'fleet_ask', 'fleet_escalate']);
/** G434: the git tools, with `type.git`. */
export const GIT_TOOLS: readonly string[] = Object.freeze(['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status']);
/** §11a's six switches, each set to "1". */
export const DISABLE_VARS: readonly string[] = Object.freeze([
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
]);

export type Performer = 'check' | 'produce' | 'none';

export interface ClaudeLine {
  /** bwrap's arguments without the binary (netLineSecret's argv). */
  argv: string[];
  /** netLineSecret's payload: `--setenv\0CLAUDE_CODE_OAUTH_TOKEN\0<token>\0`. */
  payload: Buffer;
  /** `<workers>/<task>/<n>/<seq>/`, created empty, 0700. */
  configDir: string;
  /** `<workers>/<task>/<n>/<seq>.prompt.md`, the prompt as given. */
  promptFile: string;
  /** The egress box opened for this session; the caller closes it when the process is gone. */
  proxy: EgressBox;
  /** The `--tools` list as passed. */
  tools: string[];
}

export interface BuildLineInput {
  spec: LaunchSpec;
  /** toolsFor's list. */
  tools: string[];
  /** The type's prompt, then its skills (stable first). */
  prompt: string;
  token: string;
  paths: Paths;
  claudeBin: string;
  modDir: string;
  egress: Pick<EgressProxy, 'open'>;
  /** The session's seq (1 for the attempt's first session). */
  session: number;
  /** `--max-turns`: the type's max_turns, else policy.anthropic_max_turns (G441). */
  maxTurns: number;
  /** The sandbox's $HOME (an empty tmpfs inside); default the realpath of os.homedir(). */
  home?: string;
  /** Tests only (G443): `--debug-file <path>`; never set in production. */
  debugFile?: string;
}

/** buildLine refused the type (G457: a non-empty `mcp`), or the inputs; nothing was opened or written. */
export class LineError extends Error {
  readonly code: 'mcp' | 'input';
  constructor(code: 'mcp' | 'input', message: string) {
    super(message);
    this.name = 'LineError';
    this.code = code;
  }
}

/** G441: where a session's config dir and prompt file live. */
export function sessionPaths(p: Pick<Paths, 'workers'>, task: TaskId, n: number, seq: number): { configDir: string; promptFile: string } {
  void p; void task; void n; void seq;
  throw new Error('not implemented');
}

/** G434: the type's built-ins, then the stubs for its performer and, with `type.git`, the git tools, each as
 *  `mcp__fleet__<name>`; 'none' (Haiku) is []. No duplicates. */
export function toolsFor(type: AgentType, performer: Performer): string[] {
  void type; void performer;
  throw new Error('not implemented');
}

/** Builds DESIGN §11a's line (see the header). Rejects with LineError before opening anything for a type with `mcp`. */
export function buildLine(i: BuildLineInput): Promise<ClaudeLine> {
  void i;
  throw new Error('not implemented');
}
