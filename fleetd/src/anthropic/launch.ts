// Sub-item 4h: the Anthropic agent's launch line (STEP-2-PLAN §2.8 4h, §3 Item 4 → 4h; DESIGN §11a "Anthropic
// agent launch line", §6 Sandboxes and Read-only types; G434, G441, G442, G443, G457). The contract, rule by rule,
// is the header of test/anthropic/launch.test.ts.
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LaunchSpec } from '../backends/types.ts';
import type { AgentType } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { EgressBox, EgressProxy } from '../egress/proxy.ts';
import type { TaskId } from '../domain.ts';
import { netLineSecret, type SecretNetSpec } from '../sandbox/bwrap.ts';

/** The fd bwrap reads the secret `--setenv` list from (`--args 3`, SPIKE §14 item 4). */
export const SECRET_FD = 3;
/** The only host the line may reach (A-S4). */
export const ANTHROPIC_ALLOW: readonly string[] = Object.freeze(['api.anthropic.com:443']);
/** The in-sandbox loopback port the forwarder listens on (the sandbox has its own network namespace). */
export const LINE_PROXY_PORT = 47614;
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
  const base = path.join(p.workers, String(task), String(n));
  return { configDir: path.join(base, String(seq)), promptFile: path.join(base, `${seq}.prompt.md`) };
}

/** G434: the type's built-ins, then the stubs for its performer and, with `type.git`, the git tools, each as
 *  `mcp__fleet__<name>`; 'none' (Haiku) is []. No duplicates. */
export function toolsFor(type: AgentType, performer: Performer): string[] {
  if (performer === 'none') return [];
  const stubs = performer === 'check' ? CHECK_STUBS : PRODUCE_STUBS;
  const names = [...type.tools, ...stubs.map((s) => FLEET_PREFIX + s), ...(type.git === true ? GIT_TOOLS.map((s) => FLEET_PREFIX + s) : [])];
  return [...new Set(names)];
}

const isPosInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1;

function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function realOr(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** The clone's common dir, from the per-worktree git dir's `commondir` (relative to the git dir); the git dir
 *  itself when it has none (a main checkout's .git). */
function commonDirOf(gitDir: string): string {
  let rel: string;
  try {
    rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
  } catch {
    return gitDir;
  }
  if (rel === '' || rel.includes('\0')) throw new LineError('input', `the git dir's commondir file is not a path`);
  return path.resolve(gitDir, rel);
}

/** A fresh, empty, 0700 dir at `dir`: a stale one (a launch that died before its session row) is removed first;
 *  a symbolic link or anything that is not a directory there is refused. */
function freshDir(dir: string): void {
  let st: fs.Stats | undefined;
  try { st = fs.lstatSync(dir); } catch { st = undefined; }
  if (st !== undefined) {
    if (!st.isDirectory() || st.isSymbolicLink()) throw new LineError('input', 'the session config dir path exists and is not a directory');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Writes the prompt file afresh (never through a link), 0600. */
function writePrompt(file: string, prompt: string): void {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) throw new LineError('input', 'the prompt file path exists and is not a regular file');
    fs.rmSync(file, { force: true });
  } catch (e) {
    if (e instanceof LineError) throw e;
  }
  fs.writeFileSync(file, prompt, { flag: 'wx', mode: 0o600 });
}

/** Builds DESIGN §11a's line (see the header). Rejects with LineError before opening anything for a type with `mcp`. */
export async function buildLine(i: BuildLineInput): Promise<ClaudeLine> {
  const { spec, paths: p } = i;
  const type = spec.type;
  if (Array.isArray(type.mcp) && type.mcp.length > 0) {
    throw new LineError('mcp', `agent type ${type.name} declares MCP servers; fleetd writes no MCP config yet (G457)`);
  }
  if (typeof i.token !== 'string' || i.token === '') throw new LineError('input', 'no token');
  if (typeof type.model !== 'string' || type.model === '') throw new LineError('input', `agent type ${type.name} names no model`);
  if (!isPosInt(i.session)) throw new LineError('input', 'the session seq is not a positive integer');
  if (!isPosInt(i.maxTurns)) throw new LineError('input', 'max turns is not a positive integer');
  if (!isPosInt(spec.attemptN) || !Number.isInteger(spec.attemptId)) throw new LineError('input', 'the attempt is not a positive integer');
  if (!Array.isArray(i.tools) || i.tools.some((t) => typeof t !== 'string' || t === '' || t.includes(','))) {
    throw new LineError('input', 'a tool name is empty or holds a comma');
  }
  for (const [what, v] of [['worktree', spec.worktree], ['git dir', spec.gitDir], ['artifact dir', spec.artifactDir],
    ['exchange dir', spec.exchangeDir], ['claude binary', i.claudeBin], ['mod dir', i.modDir]] as const) {
    if (typeof v !== 'string' || !path.isAbsolute(v)) throw new LineError('input', `the ${what} is not an absolute path`);
  }
  const git = type.git === true;
  const home = i.home ?? realOr(os.homedir());
  const { configDir, promptFile } = sessionPaths(p, spec.task.id, spec.attemptN, i.session);
  const commonDir = git ? commonDirOf(spec.gitDir) : undefined;

  const command = [
    i.claudeBin, '-p',
    '--setting-sources', '',
    '--model', type.model,
    '--system-prompt-file', promptFile,
    '--tools', i.tools.join(','),
    '--permission-mode', 'dontAsk',
    '--max-turns', String(i.maxTurns),
    '--plugin-dir', i.modDir,
    '--strict-mcp-config',
    '--settings', JSON.stringify({
      attribution: false, totalTokensReminder: 'off',
      pluginConfigs: { fleet: { options: { role: 'agent', task: String(spec.task.id), attempt: spec.attemptN, git } } },
    }),
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    ...(typeof type.effort === 'string' && type.effort !== '' ? ['--effort', type.effort] : []),
    ...(i.debugFile !== undefined ? ['--debug-file', i.debugFile] : []),
  ];
  const env: Record<string, string> = { CLAUDE_CONFIG_DIR: configDir };
  if (git) { env.GIT_DIR = spec.gitDir; env.GIT_WORK_TREE = spec.worktree; }
  for (const k of DISABLE_VARS) env[k] = '1';
  env.HOME = home;
  env.PATH = LINE_PATH;
  env.LANG = process.env.LANG !== undefined && process.env.LANG !== '' && !process.env.LANG.includes('\0') ? process.env.LANG : 'C.UTF-8';
  env.TERM = 'dumb';

  // Binds: read-only and writable, each under home as a home bind (the home is an empty tmpfs inside).
  const homes = [path.resolve(home), realOr(home)];
  const ro: string[] = [];
  const rw: string[] = [];
  const homeBinds: { path: string; rw: boolean }[] = [];
  const bind = (src: string, writable: boolean): void => {
    const r = realOr(src);
    if (homes.some((h) => r !== h && within(r, h))) homeBinds.push({ path: r, rw: writable });
    else (writable ? rw : ro).push(r);
  };

  const box = await i.egress.open(`claude-${spec.attemptId}-${i.session}`, [...ANTHROPIC_ALLOW]);
  try {
    fs.mkdirSync(path.dirname(configDir), { recursive: true, mode: 0o700 });
    freshDir(configDir);
    writePrompt(promptFile, i.prompt);
    bind(spec.worktree, false);
    if (git) { bind(spec.gitDir, false); if (commonDir !== undefined && realOr(commonDir) !== realOr(spec.gitDir)) bind(commonDir, false); }
    bind(spec.exchangeDir, false);
    bind(promptFile, false);
    bind(i.claudeBin, false);
    bind(i.modDir, false);
    bind(spec.artifactDir, true);
    bind(configDir, true);
    const ns: SecretNetSpec = {
      cwd: spec.worktree, ro, rw, homeBinds,
      masked: [p.configDir, p.socketDir, path.join(home, 'logins'), path.join(home, 'run')],
      // ESA's masks skip a dir an earlier tmpfs already hides (/tmp, the home); fleetd's two are made empty
      // explicitly as well, wherever they live, so a later bind can never show them.
      tmpfs: [p.configDir, p.socketDir],
      env, command, home, proxySocket: box.socket, port: LINE_PROXY_PORT,
      secrets: { CLAUDE_CODE_OAUTH_TOKEN: i.token },
    };
    const { argv, payload } = netLineSecret(ns, SECRET_FD);
    return { argv, payload, configDir, promptFile, proxy: box, tools: [...i.tools] };
  } catch (e) {
    try { await box.close(); } catch { /* the box is gone either way */ }
    if (e instanceof LineError) throw e;
    // netLineSecret's and fs's errors name keys, paths and codes, never a secret value.
    throw new LineError('input', e instanceof Error ? e.message : 'the line could not be built');
  }
}
