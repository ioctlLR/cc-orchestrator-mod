// The fake `claude` (STEP-2-PLAN 4c, G453): scenario and report types, writeScenario, and fakeClaudeSpawn,
// which runs fake-claude.mjs in place of bwrap + claude with spawnSandboxed's signature (4a), so 4h can inject
// it as ClaudeBackend's `spawn`. It takes only netLineSecret-shaped lines (bwrap's arguments without the binary,
// exactly one `--args <fd>`). See fake-claude.mjs for the behaviour and where it diverges from the engine.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FAKE_CLAUDE = join(import.meta.dirname, 'fake-claude.mjs');
/** The only token a test may use (STEP-2-PLAN item 4's rules). */
export const FAKE_TOKEN = 'sk-ant-oat01-FAKE-test-token';
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** DESIGN §11a's flags, as `expect.args` items (a flag, or a flag and the value after it). */
export const LINE_ARGS: ExpectArg[] = [
  '-p', ['--setting-sources', ''], ['--permission-mode', 'dontAsk'], '--strict-mcp-config',
  ['--input-format', 'stream-json'], ['--output-format', 'stream-json'], '--include-partial-messages', '--verbose',
];
/** DESIGN §11a's environment, as `expect.env` names. */
export const LINE_ENV = [
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
];

export type ExpectArg = string | [flag: string, value: string];
export interface Usage { input?: number; output?: number; cacheRead?: number; cacheWrite5m?: number; cacheWrite1h?: number }

export interface ToolStep {
  tool: string;                         // as the engine names it: `Read`, `mcp__fleet__fleet_verdict`, …
  input?: Record<string, unknown>;
  id?: string;                          // the tool_use id; default toolu_fake_NNNN
  durationMs?: number;                  // how long it "runs" after an allow (an interrupt aborts it)
  output?: string;                      // tool_result content on allow
  isError?: boolean;                    // tool_result is_error on allow
  skipHook?: boolean;                   // no hook_callback at all (G432's lost-hook guard)
  callbackId?: string;                  // send this callback id instead of the registered one(s) (G459)
  rateLimitAfterHook?: boolean;         // a rate_limit_event between the answer and the tool_result (as the spike saw)
}
export type Step =
  | { text?: string; thinking?: string; delayMs?: number; usage?: Usage }
  | (ToolStep & { usage?: Usage })
  | { parallel: ToolStep[]; usage?: Usage }                       // one assistant message, several tool_use blocks
  | { rateLimit: { status?: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; utilization?: number;
      rateLimitType?: string; overageStatus?: string; unifiedWindows?: Record<string, unknown>; text?: string; end?: false;
      apiErrorStatus?: number } }                                // rejected: result is_error, api_error_status 429
  | { apiRetry: number | { count: number }; delayMs?: number; text?: string; exitCode?: number }   // A-S7 outage
  | { synthetic: string; error?: string; apiError?: string; apiErrorStatus?: number; exitCode?: number } // e.g. auth's 401
  | { end: 'max_turns' }
  | { crash: { code?: number; signal?: NodeJS.Signals; stderr?: string } }                       // no result
  | { invalid: { tool: string; input?: Record<string, unknown>; id?: string; missing?: string }; usage?: Usage }   // the engine's input-validation refusal: no hook
  | { unknown: { tool: string; id?: string }; usage?: Usage }   // the engine's unknown-tool refusal (3l L2): no hook
  | { sleepMs: number }
  | { stderr: string }
  | { raw: string }                                               // a raw stdout line (malformed)
  | { leak: 'text' | 'raw' | 'stderr' }                           // writes the env token on purpose (redaction tests)
  | { controlRequest: { subtype: string; [k: string]: unknown }; await?: boolean; timeoutMs?: number }
  | { proxy: { url?: string; timeoutMs?: number } };              // one CONNECT through HTTPS_PROXY (4l)

export interface Turn { steps?: Step[]; result?: string }

export interface Scenario {
  name?: string;
  report?: string;                      // default <scenario>.report.json
  tokenSha256?: string;                 // the expected CLAUDE_CODE_OAUTH_TOKEN, hashed
  requireToken?: boolean;               // default true: no token → [P9] "Not logged in", exit 1
  expect?: { args?: ExpectArg[]; forbid?: string[]; settings?: Record<string, unknown>; env?: string[];
    envValues?: Record<string, string>; envAbsent?: string[] };
  onBadArgs?: 'exit' | 'record';        // default exit 2 with the reasons on stderr
  strict?: boolean;                     // default true: a protocol error exits 2
  initialize?: { hooksApplied?: boolean; tokenSource?: string; apiProvider?: string; account?: null;
    delayMs?: number; respond?: false; error?: string };
  sessionId?: string;
  version?: string;
  turns?: Turn[];                       // paired with the host's user turns, in order
  defaultTurn?: Turn;                   // for turns past the script; default one text "ok"
  transcript?: false;
  rateLimitPerTurn?: false;             // default: one allowed rate_limit_event after each turn's first message (A-S2)
  ignoreSigterm?: boolean;              // linger after SIGTERM (the stop sequence's SIGKILL branch)
  exitCode?: number;                    // on stdin EOF; default 0
  omitSinceLastResult?: boolean;        // results carry no model_usage_since_last_result (G464's fallback)
  lingerAfterEof?: boolean;             // stay alive after stdin EOF until a signal (G435's SIGTERM-after-EOF)
}

export interface HookCallRecord { requestId: string; callbackId: string; tool: string; toolUseId: string; sentAt: number;
  answeredAt?: number; decision?: string; reason?: string; cancelled?: 'interrupt' | 'eof' }
export interface Report {
  scenario: string; pid: number; argv: string[]; cmdline: string[] | null; cmdlineHasToken: boolean; argvHasToken: boolean;
  cwd: string; envKeys: string[]; token: { present: boolean; matches: boolean | null };
  flags: Record<string, unknown>; argvErrors: string[]; envErrors: string[];
  initialize: { at: number; requestId: string; hookEvents: string[] } | null;
  hooks: { matcher?: string; hookCallbackIds: string[]; timeout?: number }[];
  received: { type: string; at: number; subtype?: string; requestId?: string; priority?: string | null }[];
  turns: { text: string; priority: string | null; at: number }[];
  hookCalls: HookCallRecord[];
  strayResponses: { requestId: string; subtype?: string; decision?: string; at: number }[];
  controlResponses: { requestId: string; subtype: string; response: unknown; at: number }[];
  interrupts: { at: number; during: string }[];
  protocolErrors: string[];
  proxy: { target: string; proxy?: string; status?: number | null; line?: string; error?: string }[];
  session: string; transcript: string | null;
  results: { subtype: string; isError: boolean; at: number }[];
  signals: { signal: string; at: number }[];
  exit: { code: number; why: string; at: number } | null;
}

export interface FakeFiles { scenarioPath: string; reportPath: string; bin: string }

/**
 * Writes the scenario (and `bin`, a shell shim that runs the fake with it, for a caller that takes a claude path
 * rather than a spawn function) into `dir`.
 */
export function writeScenario(dir: string, s: Scenario, name = 'fake-claude'): FakeFiles {
  const scenarioPath = join(dir, `${name}.scenario.json`);
  const reportPath = s.report ?? join(dir, `${name}.report.json`);
  writeFileSync(scenarioPath, JSON.stringify({ ...s, report: reportPath }, null, 1));
  const bin = join(dir, name);
  const q = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;
  writeFileSync(bin, `#!/bin/sh\nexec ${q(process.execPath)} ${q(FAKE_CLAUDE)} ${q(scenarioPath)} "$@"\n`);
  chmodSync(bin, 0o755);
  return { scenarioPath, reportPath, bin };
}

export function readReport(reportPath: string): Report {
  return JSON.parse(readFileSync(reportPath, 'utf8')) as Report;
}

/** Parses an `--args` payload: `--setenv\0K\0V\0` per secret. */
export function parseSecretPayload(payload: Buffer): Record<string, string> {
  const parts = payload.toString('utf8').split('\0');
  if (parts.at(-1) !== '') throw new Error('fakeClaudeSpawn: the payload does not end in NUL');
  parts.pop();
  const env: Record<string, string> = {};
  for (let i = 0; i < parts.length; i += 3) {
    if (parts[i] !== '--setenv' || parts[i + 1] === undefined || parts[i + 2] === undefined) throw new Error('fakeClaudeSpawn: a payload entry is not --setenv K V');
    env[parts[i + 1]!] = parts[i + 2]!;
  }
  return env;
}

export interface Translated { command: string[]; env: Record<string, string>; cwd: string; secretKeys: string[]; fd: number }

/** The fd of the single `--args <fd>` in argv, as spawnSandboxed's rule: exactly one, an integer in 3..255. */
export function argsFd(argv: string[]): number {
  const at = argv.flatMap((v, i) => (v === '--args' ? [i] : []));
  if (at.length !== 1) throw new Error(`fakeClaudeSpawn: argv must hold exactly one --args <fd>, found ${at.length}`);
  const v = argv[at[0]! + 1];
  if (v === undefined || !/^\d+$/.test(v) || Number(v) < 3 || Number(v) > 255) throw new Error('fakeClaudeSpawn: --args needs an integer fd in 3..255');
  return Number(v);
}

/**
 * What the sandboxed process would have been, from bwrap's arguments without the binary (netLineSecret's argv, as
 * spawnSandboxed receives it). Walked the way netLineSecret builds it, never by searching for `--` (an env value or
 * a claude flag may be `--`): mounts…, `--new-session`, `--chdir <cwd>`, `--clearenv`, (`--setenv K V`)*,
 * `--args <fd>`, `--`, `<node> <forwarder> <port> <socket>`, `--`, the command. The env is the `--setenv` pairs plus
 * the payload's. Throws on any other shape, and if a payload value is anywhere in argv.
 */
export function translateLine(argv: string[], payload: Buffer): Translated {
  const secrets = parseSecretPayload(payload);
  for (const v of Object.values(secrets)) {
    if (argv.some((a) => a.includes(v))) throw new Error('fakeClaudeSpawn: a secret value is on the argv');
  }
  const fd = argsFd(argv);
  const bad = (why: string): Error => new Error(`fakeClaudeSpawn: not a netLineSecret line: ${why}`);
  // mount values are absolute paths, so the first `--new-session --chdir X --clearenv` is the tail's start
  let j = argv.findIndex((v, i) => v === '--new-session' && argv[i + 1] === '--chdir' && argv[i + 3] === '--clearenv');
  if (j < 0) throw bad('no `--new-session --chdir <cwd> --clearenv`');
  const cwd = argv[j + 2]!;
  j += 4;
  const env: Record<string, string> = {};
  while (argv[j] === '--setenv') {
    if (j + 2 >= argv.length) throw bad('a cut --setenv');
    env[argv[j + 1]!] = argv[j + 2]!;
    j += 3;
  }
  if (argv[j] !== '--args' || argv[j + 1] !== String(fd)) throw bad('no `--args <fd>` after the --setenv list');
  j += 2;
  if (argv[j] !== '--') throw bad("no forwarder's `--` after --args");
  if (argv.length < j + 7 || argv[j + 5] !== '--') throw bad('not `-- <node> <forwarder> <port> <socket> -- <command>`');
  const command = argv.slice(j + 6);
  for (const k of Object.keys(secrets)) if (Object.hasOwn(env, k)) throw bad(`secret ${k} is also a plain --setenv`);
  return { command, env: { ...env, ...secrets }, cwd, secretKeys: Object.keys(secrets), fd };
}

/**
 * A `spawnSandboxed` stand-in bound to one scenario: the command's argv[0] (claude) becomes
 * `node fake-claude.mjs <scenario>`, its flags are kept, and it runs with the translated env and cwd and no bwrap.
 */
export function fakeClaudeSpawn(scenarioPath: string, opts: { extraEnv?: Record<string, string> } = {}):
  (argv: string[], payload: Buffer, o: { cwd: string; stdio: 'pipe' }) => ChildProcess {
  return (argv, payload, o) => {
    const t = translateLine(argv, payload);
    return spawn(process.execPath, [FAKE_CLAUDE, scenarioPath, ...t.command.slice(1)],
      { cwd: t.cwd, env: { ...t.env, ...opts.extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  };
}
