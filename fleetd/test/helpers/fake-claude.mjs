#!/usr/bin/env node
// The fake `claude -p` (STEP-2-PLAN 4c, G453): speaks stream-json and the control protocol as 2.1.318 does on
// DESIGN §11a's line, from a scenario file, and writes a report of how it was started and what its host did.
// It is the oracle for 4e (control host), 4h (ClaudeBackend) and 4i (Haiku calls). Frame shapes follow the
// redacted spike streams in test/fixtures/anthropic/*.jsonl and ../claude-code-host/docs/control-protocol.md.
//
// usage: node fake-claude.mjs <scenario.json> <the claude flags...>
//   The scenario path is the one argument that is the fake's own (never the token); every later argument is
//   what fleetd would have passed to `claude`, and is checked against the scenario's `expect`.
//
// The token: CLAUDE_CODE_OAUTH_TOKEN is read from the environment, compared by sha256 with the scenario's
// `tokenSha256`, and never written anywhere: every byte the fake writes (stdout, stderr, report, transcript)
// passes a guard that exits 97 rather than emit it. The one way out is a scripted `leak` step, which a test
// uses on purpose to check fleetd's own redaction.
//
// Rules the fake enforces that the engine does not (fleetd's own; each exits 2 with the rule named, unless the
// scenario says `strict: false`):
//   - a user turn with no `priority` (fleetd rule G450; the engine accepts it);
//   - a user turn before `initialize` (4e's rule, G432: initialize is the first frame; the engine accepts it).
//
// Where the fake diverges from the engine, or rests on something not measured on 2.1.318:
//   - the hook `timeout` registered at initialize is recorded, not enforced: a held hook_callback waits forever;
//   - stdin EOF with a hook_callback unanswered exits at once with no result (the engine's behaviour unmeasured);
//   - deny texts are assumed: a denied tool's tool_result is `PreToolUse:<tool> hook error: <reason>` for every
//     tool (A-S6 measured it for a mod tool only; built-ins reuse it); in production an `mcp__fleet__*` result
//     comes from 4j's tool.call, not from here; the dontAsk "no decision" text is unmeasured;
//   - `stream_event` frames (sent when --include-partial-messages is in argv, as on every production line) use the
//     Messages API event shapes and come before the message's `assistant` frames; no spike stream had them, so
//     shape and ordering are unmeasured: tests must not assert ordering between stream_event and assistant frames;
//   - a rejected rate limit follows test/fixtures/anthropic/h-rate-rejected.jsonl (a `rate_limit_event` with
//     status `rejected`, then a result with is_error and api_error_status 429, no <synthetic> assistant frame);
//     that fixture and this are the documented shape, unmeasured (none was provoked, SPIKE §14 item 2);
//   - no `tool_result_meta` on user frames;
//   - costs are a stand-in, (input + output) × 1e-7 per turn, in the engine's shape (cumulative total_cost_usd and
//     modelUsage, per-turn model_usage_since_last_result unless `omitSinceLastResult`); `<synthetic>` outage results
//     carry this turn's usage in model_usage_since_last_result where the engine's carry `{}`;
//   - `lingerAfterEof` keeps the process alive after stdin EOF (until a signal), for G435's SIGTERM-after-EOF branch;
//   - a `now` turn during a text step waits for the whole turn (only the running-tool case was measured);
//   - an `unknown` step is the engine's own refusal of a tool name not on the line (3l L2): the same shape as
//     `invalid`, its text `<tool_use_error>Error: No such tool available: <tool>. …`.
//   - an `invalid` step is the engine's own input-validation refusal (measured on 2.1.318 by the 4h review: a Read
//     with `{}` gets an is_error tool_result `<tool_use_error>InputValidationError: …</tool_use_error>` and no
//     PreToolUse fires); the message text after the marker is a stand-in.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const scenarioPath = process.argv[2];
const args = process.argv.slice(3);
if (!scenarioPath) { process.stderr.write('fake-claude: usage: fake-claude.mjs <scenario.json> <flags...>\n'); process.exit(64); }
const sc = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
const reportPath = sc.report ?? `${scenarioPath}.report.json`;
const t0 = Date.now();
const ms = () => Date.now() - t0;

// ---- the token, and the guard every write passes ---------------------------------------------------------
const TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function guard(s) {
  if (TOKEN && s.includes(TOKEN)) {
    try { process.stderr.write('fake-claude: refused to write the token\n'); } catch { /* nothing */ }
    process.exit(97);
  }
  return s;
}
const redact = (s) => (TOKEN ? String(s).split(TOKEN).join('<TOKEN>') : String(s));

// ---- the report ------------------------------------------------------------------------------------------
function readCmdline() {
  try { return fs.readFileSync('/proc/self/cmdline', 'latin1').split('\0').filter((x, i, a) => i < a.length - 1 || x !== ''); }
  catch { return null; }
}
const cmdline = readCmdline();
const report = {
  scenario: sc.name ?? path.basename(scenarioPath),
  pid: process.pid,
  argv: args.map(redact),
  cmdline: cmdline?.map(redact) ?? null,
  cmdlineHasToken: TOKEN ? (cmdline ?? []).some((a) => a.includes(TOKEN)) : false,
  argvHasToken: TOKEN ? args.some((a) => a.includes(TOKEN)) : false,
  cwd: process.cwd(),
  envKeys: Object.keys(process.env).sort(),
  token: { present: TOKEN !== undefined && TOKEN !== '', matches: TOKEN ? (sc.tokenSha256 ? sha(TOKEN) === sc.tokenSha256 : null) : false },
  flags: null,          // filled below
  argvErrors: [],
  envErrors: [],
  initialize: null,     // { at, hooks, requestId }
  hooks: [],            // registered PreToolUse entries
  received: [],         // host→fake frames, summarised
  turns: [],            // { text, priority, at }
  hookCalls: [],        // { requestId, callbackId, tool, toolUseId, sentAt, answeredAt?, decision?, reason?, raw? }
  strayResponses: [],   // control_responses for no request the fake sent (a hook answer's decision kept)
  controlResponses: [], // answers to control_requests the fake sent other than hook_callback
  interrupts: [],       // { at, during }
  protocolErrors: [],
  proxy: [],            // CONNECT probe outcomes
  session: null,
  transcript: null,
  results: [],          // { subtype, isError, at }
  signals: [],
  exit: null,
};
function writeReport() {
  const tmp = `${reportPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, guard(JSON.stringify(report, null, 1)));
  fs.renameSync(tmp, reportPath);
}

// ---- argv and env checks ---------------------------------------------------------------------------------
function flagValue(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}
const has = (name) => args.includes(name);
const flags = {
  print: has('-p') || has('--print'),
  model: flagValue('--model'),
  tools: has('--tools') ? flagValue('--tools') : undefined,
  maxTurns: has('--max-turns') ? Number(flagValue('--max-turns')) : undefined,
  permissionMode: flagValue('--permission-mode'),
  settingSources: has('--setting-sources') ? flagValue('--setting-sources') : undefined,
  systemPromptFile: flagValue('--system-prompt-file'),
  systemPrompt: flagValue('--system-prompt'),
  pluginDir: flagValue('--plugin-dir'),
  settings: flagValue('--settings'),
  inputFormat: flagValue('--input-format'),
  outputFormat: flagValue('--output-format'),
  partial: has('--include-partial-messages'),
  verbose: has('--verbose'),
  strictMcp: has('--strict-mcp-config'),
};
report.flags = { ...flags, settings: flags.settings ? redact(flags.settings) : undefined };

const expect = sc.expect ?? {};
for (const item of expect.args ?? []) {
  // an item is "--flag" (present) or ["--flag", "value"] (present with that value next)
  if (typeof item === 'string') { if (!has(item)) report.argvErrors.push(`missing ${item}`); continue; }
  const [name, value] = item;
  if (!has(name)) report.argvErrors.push(`missing ${name}`);
  else if (flagValue(name) !== value) report.argvErrors.push(`${name} is ${JSON.stringify(redact(flagValue(name) ?? ''))}, not ${JSON.stringify(value)}`);
}
for (const name of expect.forbid ?? ['--bare', '--dangerously-skip-permissions', '--resume']) {
  if (has(name)) report.argvErrors.push(`forbidden ${name}`);
}
if (expect.settings) {
  let s; try { s = JSON.parse(flags.settings ?? 'null'); } catch { s = undefined; }
  if (!s) report.argvErrors.push('--settings is not JSON');
  else for (const [k, v] of Object.entries(expect.settings)) {
    if (JSON.stringify(s[k]) !== JSON.stringify(v)) report.argvErrors.push(`--settings ${k} is ${JSON.stringify(s[k])}, not ${JSON.stringify(v)}`);
  }
}
for (const k of expect.env ?? []) if (!(k in process.env)) report.envErrors.push(`missing env ${k}`);
for (const [k, v] of Object.entries(expect.envValues ?? {})) {
  if (process.env[k] !== v) report.envErrors.push(`env ${k} is ${process.env[k] === undefined ? 'unset' : JSON.stringify(redact(process.env[k]))}, not ${JSON.stringify(v)}`);
}
for (const k of expect.envAbsent ?? ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'NO_PROXY', 'no_proxy']) {
  if (k in process.env) report.envErrors.push(`env ${k} is set`);
}
if (sc.tokenSha256 && report.token.present && !report.token.matches) report.envErrors.push('CLAUDE_CODE_OAUTH_TOKEN is not the expected value');
if (report.cmdlineHasToken || report.argvHasToken) report.argvErrors.push('the token is on the command line');

// ---- output ------------------------------------------------------------------------------------------------
const MODELS = { haiku: 'claude-haiku-5-5', opus: 'claude-opus-5-5', fable: 'claude-fable-5-1', sonnet: 'claude-sonnet-5-5' };
const model = MODELS[flags.model ?? ''] ?? flags.model ?? 'claude-opus-5-5';
const sessionId = sc.sessionId ?? crypto.randomUUID();
report.session = sessionId;
const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

function out(frame) { process.stdout.write(guard(JSON.stringify(frame) + '\n')); }
function errLine(s) { process.stderr.write(guard(s.endsWith('\n') ? s : s + '\n')); }

// ---- the transcript (G431, G445: under CLAUDE_CONFIG_DIR/projects/<slug>/<session>.jsonl) --------------------
const configDir = process.env.CLAUDE_CONFIG_DIR;
const slug = process.cwd().replace(/[^A-Za-z0-9]/g, '-');
const transcriptPath = configDir ? path.join(configDir, 'projects', slug, `${sessionId}.jsonl`) : null;
report.transcript = transcriptPath;
let lastUuid = null;
function transcript(type, message, extra = {}) {
  if (!transcriptPath || sc.transcript === false) return;
  const u = uuid();
  const line = { parentUuid: lastUuid, isSidechain: false, type, message, uuid: u, timestamp: now(), sessionId, cwd: process.cwd(), ...extra };
  lastUuid = u;
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.appendFileSync(transcriptPath, guard(JSON.stringify(line) + '\n'));
}

// ---- exit --------------------------------------------------------------------------------------------------
let exiting = false;
function finish(code, why) {
  if (exiting) return;
  exiting = true;
  report.exit = { code, why, at: ms() };
  writeReport();
  // let stdout drain before exiting
  process.stdout.write('', () => process.exit(code));
}
function protocolError(msg) {
  report.protocolErrors.push(msg);
  writeReport();
  if (sc.strict !== false) { errLine(`fake-claude: protocol error: ${msg}`); finish(2, 'protocol'); return true; }
  return false;
}

process.on('SIGTERM', () => {
  report.signals.push({ signal: 'SIGTERM', at: ms() });
  writeReport();
  if (!sc.ignoreSigterm) finish(143, 'SIGTERM');
});

writeReport();
if (report.argvErrors.length || report.envErrors.length) {
  if (sc.onBadArgs !== 'record') {
    errLine(`fake-claude: started wrong: ${[...report.argvErrors, ...report.envErrors].join('; ')}`);
    finish(2, 'args');
  }
}

// ---- usage helpers -------------------------------------------------------------------------------------------
function usageOf(u = {}) {
  const c5 = u.cacheWrite5m ?? 0, c1 = u.cacheWrite1h ?? 0;
  return { input_tokens: u.input ?? 10, cache_creation_input_tokens: c5 + c1, cache_read_input_tokens: u.cacheRead ?? 0,
    cache_creation: { ephemeral_5m_input_tokens: c5, ephemeral_1h_input_tokens: c1 }, output_tokens: u.output ?? 5,
    service_tier: 'standard', inference_geo: 'global', speed: 'standard' };
}
const turnUsage = { input: 0, output: 0, cacheRead: 0, c5: 0, c1: 0 };
function addUsage(u) {
  turnUsage.input += u.input_tokens; turnUsage.output += u.output_tokens; turnUsage.cacheRead += u.cache_read_input_tokens;
  turnUsage.c5 += u.cache_creation.ephemeral_5m_input_tokens; turnUsage.c1 += u.cache_creation.ephemeral_1h_input_tokens;
}
function resetUsage() { Object.assign(turnUsage, { input: 0, output: 0, cacheRead: 0, c5: 0, c1: 0 }); }

// ---- an assistant message: stream events (if partial), then one assistant frame per content block -------------
let msgSeq = 0;
function assistant(blocks, u, extra = {}) {
  const id = `msg_fake_${String(++msgSeq).padStart(4, '0')}`;
  const usage = usageOf(u);
  addUsage(usage);
  const base = { model, id, type: 'message', role: 'assistant', container: null, stop_reason: null, stop_sequence: null,
    stop_details: null, usage };
  if (flags.partial) {
    const ev = (event) => out({ type: 'stream_event', event, session_id: sessionId, parent_tool_use_id: null, uuid: uuid() });
    ev({ type: 'message_start', message: { ...base, content: [], usage: { ...usage, output_tokens: 1 } } });
    blocks.forEach((b, index) => {
      if (b.type === 'text') {
        ev({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
      } else if (b.type === 'thinking') {
        ev({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
        ev({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } });
        ev({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: b.signature } });
      } else if (b.type === 'tool_use') {
        ev({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
        ev({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
      }
      ev({ type: 'content_block_stop', index });
    });
    const toolUse = blocks.some((b) => b.type === 'tool_use');
    ev({ type: 'message_delta', delta: { stop_reason: toolUse ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
    ev({ type: 'message_stop' });
  }
  for (const b of blocks) {
    out({ type: 'assistant', message: { ...base, content: [b] }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid(),
      timestamp: now(), request_id: `req_fake_${msgSeq}`, ...extra });
  }
  transcript('assistant', { ...base, content: blocks });
  if (!turnRateSent && sc.rateLimitPerTurn !== false) { turnRateSent = true; rateLimitEvent(); }
}
function synthetic(text, error) {
  const message = { id: uuid(), container: null, model: '<synthetic>', role: 'assistant', stop_details: null, stop_reason: 'stop_sequence',
    stop_sequence: '', type: 'message', usage: usageOf({ input: 0, output: 0 }), content: [{ type: 'text', text }] };
  out({ type: 'assistant', message, parent_tool_use_id: null, session_id: sessionId, uuid: uuid(), timestamp: now(),
    error, is_api_error_message: true, api_error: error });
  transcript('assistant', message);
}
function userFrame(content, extra = {}) {
  const message = { role: 'user', content };
  out({ type: 'user', message, parent_tool_use_id: null, session_id: sessionId, uuid: uuid(), timestamp: now(), ...extra });
  transcript('user', message);
}

function rateLimitEvent(r = {}) {
  const resetsAt = r.resetsAt ?? Math.floor(Date.now() / 1000) + 3600;
  const status = r.status ?? 'allowed';
  out({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt, rateLimitType: r.rateLimitType ?? 'seven_day',
    overageStatus: r.overageStatus ?? 'allowed', isUsingOverage: false,
    unifiedWindows: r.unifiedWindows ?? { seven_day: { utilization: r.utilization ?? 0.02, resetsAt, status } } },
    uuid: uuid(), session_id: sessionId });
}
// A-S2 saw one allowed rate_limit_event every turn, after its first assistant message; `rateLimitPerTurn: false` drops it.
let turnRateSent = false;

// ---- results -----------------------------------------------------------------------------------------------
let numTurns = 0;   // API requests in this turn (the engine's num_turns)
// The engine's cost shape (as measured on 2.1.318, x-priority-now, as6-next): `total_cost_usd` and `modelUsage` are
// CUMULATIVE over the session; `model_usage_since_last_result` is this turn only (omitted with the scenario's
// `omitSinceLastResult`, for 4b's and 4h's G464 fallback). A turn's cost is (input + output) × 1e-7.
const session = { input: 0, output: 0, cacheRead: 0, c5: 0, c1: 0, cost: 0 };
function modelUsageOf(u, cost) {
  return { inputTokens: u.input, outputTokens: u.output, cacheReadInputTokens: u.cacheRead, cacheCreationInputTokens: u.c5 + u.c1,
    cacheCreationEphemeral5mInputTokens: u.c5, cacheCreationEphemeral1hInputTokens: u.c1, costUSD: cost, contextWindow: 1000000,
    maxOutputTokens: 128000 };
}
function result(r) {
  const cost = (turnUsage.input + turnUsage.output) * 1e-7;
  session.input += turnUsage.input; session.output += turnUsage.output; session.cacheRead += turnUsage.cacheRead;
  session.c5 += turnUsage.c5; session.c1 += turnUsage.c1; session.cost += cost;
  const frame = {
    type: 'result', subtype: r.subtype ?? 'success', is_error: r.isError ?? false, num_turns: r.numTurns ?? numTurns,
    duration_ms: r.durationMs ?? 10, duration_api_ms: r.durationApiMs ?? 5,
    stop_reason: r.stopReason ?? 'end_turn', terminal_reason: r.terminalReason ?? 'completed',
    session_id: sessionId, total_cost_usd: session.cost, permission_denials: [], api_error_status: r.apiErrorStatus ?? null,
    usage: { input_tokens: turnUsage.input, cache_creation_input_tokens: turnUsage.c5 + turnUsage.c1, cache_read_input_tokens: turnUsage.cacheRead,
      output_tokens: turnUsage.output, cache_creation: { ephemeral_1h_input_tokens: turnUsage.c1, ephemeral_5m_input_tokens: turnUsage.c5 },
      service_tier: 'standard' },
    modelUsage: { [model]: modelUsageOf(session, session.cost) },
    ...(sc.omitSinceLastResult ? {} : { model_usage_since_last_result: { [model]: modelUsageOf(turnUsage, cost) } }),
    uuid: uuid(),
  };
  if (r.result !== undefined) frame.result = r.result;
  if (r.errors) frame.errors = r.errors;
  if (r.apiError) frame.api_error = r.apiError;
  out(frame);
  report.results.push({ subtype: frame.subtype, isError: frame.is_error, at: ms() });
  writeReport();
}

// ---- hosting state -----------------------------------------------------------------------------------------
let initialized = false;
const pendingHooks = new Map();     // request_id → resolve(answer)
const pendingControl = new Map();   // request_id → resolve(response)
let reqSeq = 0;
const turnQueue = [];               // host turns waiting
let running = null;                 // { abort: AbortController, nowQueued: boolean }
let stdinEnded = false;
let turnIndex = 0;

function matchesTool(matcher, tool) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  return matcher.split('|').includes(tool) || (() => { try { return new RegExp(`^(?:${matcher})$`).test(tool); } catch { return false; } })();
}

function sendInit() {
  const tools = flags.tools === undefined ? ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'] : flags.tools === '' ? [] : flags.tools.split(',');
  out({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: sessionId, tools, mcp_servers: [], model,
    permissionMode: flags.permissionMode ?? 'default', apiKeySource: 'none', claude_code_version: sc.version ?? '2.1.318',
    output_style: 'default', agents: [], skills: [], plugins: [], slash_commands: [],
    capabilities: ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1'], uuid: uuid() });
  return tools;
}

// ---- stdin ---------------------------------------------------------------------------------------------------
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line.trim()) onLine(line);
  }
});
process.stdin.on('end', () => {
  stdinEnded = true;
  report.received.push({ type: 'eof', at: ms() });
  writeReport();
  if (pendingHooks.size) {
    // the control stream closed under an unanswered hook: the engine counts it cancelled and ends
    for (const [id, resolve] of pendingHooks) resolve({ eof: true, id });
  }
  maybeExit();
});

let lingering = false;
function maybeExit() {
  // queued turns still run after EOF, as -p does; with initialize never answered they never can
  if (stdinEnded && !running && (turnQueue.length === 0 || !initialized)) {
    if (sc.lingerAfterEof) { if (!lingering) { lingering = true; setInterval(() => {}, 1 << 30); } return; }   // stays until a signal
    finish(sc.exitCode ?? 0, 'eof');
  }
}

function onLine(line) {
  if (exiting) return;
  let f;
  try { f = JSON.parse(line); } catch { protocolError(`stdin line is not JSON: ${redact(line).slice(0, 120)}`); return; }
  const summary = { type: f.type, at: ms() };
  if (f.type === 'control_request') summary.subtype = f.request?.subtype;
  if (f.type === 'control_response') { summary.requestId = f.response?.request_id; summary.subtype = f.response?.subtype; }
  if (f.type === 'user') summary.priority = f.priority ?? null;
  report.received.push(summary);

  if (f.type === 'control_request') return onControlRequest(f);
  if (f.type === 'control_response') return onControlResponse(f);
  if (f.type === 'keep_alive' || f.type === 'update_environment_variables') return writeReport();
  if (f.type === 'user') return onUser(f);
  report.protocolErrors.push(`unhandled stdin frame type ${String(f.type)}`);
  writeReport();
}

function onControlRequest(f) {
  const sub = f.request?.subtype;
  if (sub === 'initialize') {
    const first = report.received.filter((r) => r.type !== 'eof').length === 1;
    if (!first && !initialized) report.protocolErrors.push('initialize was not the first frame');
    if (initialized) report.protocolErrors.push('initialize sent twice');
    const pre = f.request?.hooks?.PreToolUse ?? [];
    report.hooks = pre.map((h) => ({ matcher: h.matcher, hookCallbackIds: h.hookCallbackIds ?? [], timeout: h.timeout }));
    report.initialize = { at: ms(), requestId: f.request_id, hookEvents: Object.keys(f.request?.hooks ?? {}) };
    const init = sc.initialize ?? {};
    writeReport();
    if (init.respond === false) return;   // never answers: the host's initialize timeout
    setTimeout(() => {
      initialized = true;
      if (init.error) { out({ type: 'control_response', response: { subtype: 'error', request_id: f.request_id, error: init.error } }); return; }
      const account = init.account === null ? undefined : {
        tokenSource: init.tokenSource ?? (report.token.present ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'none'),
        apiProvider: init.apiProvider ?? 'firstParty' };
      out({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: {
        commands: [], agents: [], models: [], output_style: 'default', claude_code_version: sc.version ?? '2.1.318',
        current_permission_mode: flags.permissionMode ?? 'default', hooks_applied: init.hooksApplied ?? pre.length > 0,
        hook_on_failure_supported: true, pid: process.pid, ...(account ? { account } : {}) } } });
      pump();
    }, init.delayMs ?? 0);
    return;
  }
  if (sub === 'interrupt') {
    report.interrupts.push({ at: ms(), during: running ? running.phase : 'idle' });
    writeReport();
    out({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: { still_queued: [] } } });
    if (running) running.abort.abort('interrupt');
    return;
  }
  out({ type: 'control_response', response: { subtype: 'error', request_id: f.request_id, error: `Unsupported control request subtype: ${String(sub)}` } });
  writeReport();
}

function onControlResponse(f) {
  const r = f.response ?? {};
  const id = r.request_id;
  if (pendingHooks.has(id)) { pendingHooks.get(id)(r); return; }
  if (pendingControl.has(id)) { pendingControl.get(id)(r); return; }
  const d = r.response?.hookSpecificOutput?.permissionDecision;
  report.strayResponses.push({ requestId: id, subtype: r.subtype, ...(typeof d === 'string' ? { decision: d } : {}), at: ms() });
  writeReport();
}

function onUser(f) {
  const prio = f.priority;
  if (!initialized && !report.initialize && protocolError("a user turn came before initialize (4e's rule, G432; the engine accepts this)")) return;
  if (prio === undefined && protocolError('a user turn with no priority (fleetd rule G450; the engine accepts this)')) return;
  if (prio !== undefined && !['now', 'next', 'later'].includes(prio) && protocolError(`a user turn with priority ${JSON.stringify(prio)}`)) return;
  const m = f.message ?? {};
  if (m.role !== 'user' || f.parent_tool_use_id !== null || f.session_id !== '') {
    report.protocolErrors.push('a user frame not in the shape { message: { role: user }, parent_tool_use_id: null, session_id: "" }');
  }
  const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  report.turns.push({ text: redact(text), priority: prio ?? null, at: ms() });
  writeReport();
  const t = { text, priority: prio };
  if (prio === 'now' && running) { running.nowQueued = true; turnQueue.unshift(t); return; }
  turnQueue.push(t);
  pump();
}

function pump() {
  if (running || exiting || !initialized) return;
  const t = turnQueue.shift();
  if (!t) { maybeExit(); return; }
  runTurn(t).catch((e) => { errLine(`fake-claude: internal: ${redact(e?.stack ?? e)}`); finish(70, 'internal'); });
}

// ---- running a scripted turn --------------------------------------------------------------------------------
const sleep = (n, signal) => new Promise((resolve) => {
  if (!n) { resolve(true); return; }
  const tm = setTimeout(() => resolve(true), n);
  signal?.addEventListener('abort', () => { clearTimeout(tm); resolve(false); }, { once: true });
});

class Ended extends Error {}   // the turn has written its result (or the process is going)

async function runTurn(t) {
  const script = (sc.turns ?? [])[turnIndex++] ?? sc.defaultTurn ?? { steps: [{ text: 'ok' }] };
  const abort = new AbortController();
  running = { abort, nowQueued: false, phase: 'model' };
  numTurns = 0;
  turnRateSent = false;
  resetUsage();
  transcript('user', { role: 'user', content: t.text });   // not echoed on stdout (no --replay-user-messages)
  const tools = sendInit();
  let lastText = '';
  try {
    if (!report.token.present && sc.requireToken !== false) {
      // [P9]: an unauthenticated child
      result({ subtype: 'success', isError: true, result: 'Not logged in · Please run /login', terminalReason: 'api_error', numTurns: 1, stopReason: 'stop_sequence' });
      finish(1, 'not-logged-in');
      throw new Ended();
    }
    for (const step of script.steps ?? []) {
      const r = await runStep(step, tools, abort.signal);
      if (typeof r === 'string') lastText = r;
    }
    result({ result: script.result ?? lastText });
  } catch (e) {
    if (!(e instanceof Ended)) throw e;
  } finally {
    running = null;
  }
  if (!exiting) pump();
}

function countRequest() {
  // one API request; past --max-turns the engine ends the turn error_max_turns
  if (flags.maxTurns !== undefined && Number.isFinite(flags.maxTurns) && numTurns >= flags.maxTurns) {
    result({ subtype: 'error_max_turns', isError: true, stopReason: 'tool_use', terminalReason: 'max_turns', numTurns });
    throw new Ended();
  }
  numTurns++;
}

function interrupted(toolUseId) {
  if (toolUseId) {
    userFrame([{ type: 'tool_result', content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written. No permission prompt was involved. Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. The instruction to stop and wait still stands.", is_error: true, tool_use_id: toolUseId }]);
  }
  userFrame([{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
  result({ subtype: 'error_during_execution', isError: true, stopReason: 'tool_use', terminalReason: 'aborted_tools',
    errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'] });
  throw new Ended();
}

let toolSeq = 0;
async function runStep(step, tools, signal) {
  if (signal.aborted) interrupted(null);
  if (step.sleepMs !== undefined) { if (!(await sleep(step.sleepMs, signal))) interrupted(null); return; }
  if (step.text !== undefined || step.thinking !== undefined) {
    if (!(await sleep(step.delayMs ?? 0, signal))) interrupted(null);
    countRequest();
    const blocks = [];
    if (step.thinking !== undefined) blocks.push({ type: 'thinking', thinking: step.thinking, signature: 'fake-signature' });
    if (step.text !== undefined) blocks.push({ type: 'text', text: step.text });
    assistant(blocks, step.usage);
    return step.text;
  }
  if (step.tool !== undefined || step.parallel !== undefined) return runTools(step.parallel ?? [step], tools, signal, step.usage);
  if (step.invalid !== undefined) {
    // the engine refuses the call on its schema before any hook: no hook_callback, an is_error tool_result
    countRequest();
    const v = step.invalid;
    const block = { type: 'tool_use', id: v.id ?? `toolu_fake_${String(++toolSeq).padStart(4, '0')}`, name: v.tool, input: v.input ?? {}, caller: { type: 'direct' } };
    assistant([block], step.usage);
    const text = `<tool_use_error>InputValidationError: ${v.tool} failed due to the following issue:\nThe required parameter \`${v.missing ?? 'file_path'}\` is missing</tool_use_error>`;
    userFrame([{ type: 'tool_result', content: text, is_error: true, tool_use_id: block.id }], { tool_use_result: `InputValidationError: ${v.tool}` });
    return;
  }
  if (step.unknown !== undefined) {
    // 3l L2 (measured on 2.1.318): a tool name not on the line is refused by the engine itself: no hook_callback,
    // an is_error tool_result naming it
    countRequest();
    const v = step.unknown;
    const block = { type: 'tool_use', id: v.id ?? `toolu_fake_${String(++toolSeq).padStart(4, '0')}`, name: v.tool, input: {}, caller: { type: 'direct' } };
    assistant([block], step.usage);
    const text = `<tool_use_error>Error: No such tool available: ${v.tool}. ${v.tool} is not a tool you can call.</tool_use_error>`;
    userFrame([{ type: 'tool_result', content: text, is_error: true, tool_use_id: block.id }]);
    return;
  }
  if (step.rateLimit !== undefined) {
    const r = step.rateLimit;
    const status = r.status ?? 'allowed';
    rateLimitEvent(r);
    if (status === 'rejected' && r.end !== false) {
      // the documented shape (h-rate-rejected.jsonl; unmeasured): no <synthetic> frame, a 429 result
      result({ subtype: 'success', isError: true, result: r.text ?? 'API Error: 429 rate limited', terminalReason: 'api_error',
        apiErrorStatus: r.apiErrorStatus ?? 429, stopReason: 'stop_sequence', numTurns: 1 });
      throw new Ended();
    }
    return;
  }
  if (step.apiRetry !== undefined) {
    // A-S7: api_retry × n, a <synthetic> server_error, result success + is_error, exit 1
    const n = typeof step.apiRetry === 'number' ? step.apiRetry : step.apiRetry.count ?? 3;
    for (let a = 1; a <= n; a++) {
      out({ type: 'system', subtype: 'api_retry', attempt: a, max_retries: 10, retry_delay_ms: Math.round(500 * 2 ** (a - 1)),
        error_status: null, error: 'unknown', session_id: sessionId, uuid: uuid() });
      if (!(await sleep(step.delayMs ?? 0, signal))) interrupted(null);
    }
    const text = step.text ?? "API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL) — the proxy refused the tunnel: check its credentials and that it allows this host";
    synthetic(text, 'server_error');
    result({ subtype: 'success', isError: true, result: text, terminalReason: 'api_error', apiError: 'connection_failed', stopReason: 'stop_sequence', numTurns: 1, durationApiMs: 0 });
    finish(step.exitCode ?? 1, 'outage');
    throw new Ended();
  }
  if (step.synthetic !== undefined) {
    // a <synthetic> API error message (auth: "API Error: 401 … OAuth token …"), result is_error
    const text = step.synthetic;
    synthetic(text, step.error ?? 'server_error');
    result({ subtype: 'success', isError: true, result: text, terminalReason: 'api_error', apiError: step.apiError ?? step.error ?? 'server_error',
      apiErrorStatus: step.apiErrorStatus, stopReason: 'stop_sequence' });
    if (step.exitCode !== undefined) { finish(step.exitCode, 'synthetic'); }
    throw new Ended();
  }
  if (step.end !== undefined) {
    if (step.end === 'max_turns') { result({ subtype: 'error_max_turns', isError: true, stopReason: 'tool_use', terminalReason: 'max_turns' }); throw new Ended(); }
    throw new Error(`unknown end ${step.end}`);
  }
  if (step.crash !== undefined) {
    // exit mid-stream with no result (G436: harness)
    if (step.crash.stderr) errLine(step.crash.stderr);
    report.exit = { code: step.crash.code ?? 1, why: 'crash', at: ms() };
    writeReport();
    if (step.crash.signal) { process.removeAllListeners('SIGTERM'); process.kill(process.pid, step.crash.signal); }
    finish(step.crash.code ?? 1, 'crash');
    throw new Ended();
  }
  if (step.stderr !== undefined) { errLine(step.stderr); return; }
  if (step.raw !== undefined) { process.stdout.write(guard(step.raw + '\n')); return; }
  if (step.leak !== undefined) {
    // on purpose: fleetd's readers must redact it (the guard is bypassed here only)
    const s = TOKEN ?? '';
    if (step.leak === 'stderr') process.stderr.write(`leak ${s}\n`);
    else if (step.leak === 'raw') process.stdout.write(`not json ${s}\n`);
    else process.stdout.write(JSON.stringify({ type: 'assistant', message: { model, id: `msg_leak_${++msgSeq}`, type: 'message', role: 'assistant',
      content: [{ type: 'text', text: `token ${s}` }], usage: usageOf() }, parent_tool_use_id: null, session_id: sessionId, uuid: uuid() }) + '\n');
    return;
  }
  if (step.controlRequest !== undefined) {
    const id = `fake-req-${++reqSeq}`;
    const answered = new Promise((resolve) => pendingControl.set(id, resolve));
    out({ type: 'control_request', request_id: id, request: step.controlRequest });
    if (step.await !== false) {
      const r = await Promise.race([answered, sleep(step.timeoutMs ?? 5000, signal).then(() => null)]);
      pendingControl.delete(id);
      report.controlResponses.push({ requestId: id, subtype: step.controlRequest.subtype, response: r ? JSON.parse(redact(JSON.stringify(r))) : null, at: ms() });
      writeReport();
    } else {
      answered.then((r) => { pendingControl.delete(id); report.controlResponses.push({ requestId: id, subtype: step.controlRequest.subtype, response: JSON.parse(redact(JSON.stringify(r))), at: ms() }); writeReport(); });
    }
    return;
  }
  if (step.proxy !== undefined) { report.proxy.push(await probeProxy(step.proxy)); writeReport(); return; }
  throw new Error(`unknown step ${JSON.stringify(Object.keys(step))}`);
}

// One assistant message with one or more tool_use blocks; a hook_callback per tool (unless skipped), each awaited;
// answers may come in any order. Each tool then "runs" for durationMs (interruptible) and its tool_result is sent.
async function runTools(steps, tools, signal, usage) {
  countRequest();
  const blocks = steps.map((s) => ({ type: 'tool_use', id: s.id ?? `toolu_fake_${String(++toolSeq).padStart(4, '0')}`, name: s.tool, input: s.input ?? {}, caller: { type: 'direct' } }));
  for (const b of blocks) if (!tools.includes(b.name)) report.protocolErrors.push(`scripted tool ${b.name} is not in --tools (kept: the engine would not offer it)`);
  assistant(blocks, usage);
  running.phase = 'hook';
  const runs = steps.map((s, k) => runOneTool(s, blocks[k], signal));
  const outcomes = await Promise.all(runs);
  const stop = outcomes.find((o) => o === 'interrupt' || o === 'eof');
  if (stop === 'eof') { finish(sc.exitCode ?? 0, 'eof-under-hook'); throw new Ended(); }
  if (stop === 'interrupt') interrupted(outcomes.map((o, k) => (o === 'interrupt' ? blocks[k].id : null)).find(Boolean) ?? null);
  if (running.nowQueued) {
    // a priority "now" turn waited for the running tool; it ends this turn with an empty result (x-priority-now)
    result({ subtype: 'success', isError: false, result: '', stopReason: 'tool_use', terminalReason: 'aborted_tools' });
    throw new Ended();
  }
  running.phase = 'model';
}

async function runOneTool(s, block, signal) {
  const regs = s.skipHook ? [] : report.hooks.filter((h) => matchesTool(h.matcher, block.name));
  const ids = s.callbackId !== undefined ? [s.callbackId] : regs.flatMap((h) => h.hookCallbackIds);
  let decision = 'none', reason;
  if (ids.length) {
    const answers = await Promise.all(ids.map((cb) => askHook(cb, block, signal)));
    if (answers.some((a) => a === 'interrupt')) return 'interrupt';
    if (answers.some((a) => a === 'eof')) return 'eof';
    const deny = answers.find((a) => a.decision === 'deny');
    if (deny) { decision = 'deny'; reason = deny.reason; }
    else if (answers.some((a) => a.decision === 'allow')) decision = 'allow';
    else if (answers.some((a) => a.decision === 'ask')) decision = 'ask';
  }
  if (decision === 'none' || decision === 'ask') {
    // no decision from the hook: under dontAsk, only the read-only built-ins run (G432's defence-in-depth case)
    const auto = ['Read', 'Grep', 'Glob'].includes(block.name) || flags.permissionMode !== 'dontAsk';
    if (!auto) { decision = 'deny'; reason = `Permission to use ${block.name} has been denied because Claude Code is running in don't ask mode.`; }
  }
  if (s.rateLimitAfterHook) rateLimitEvent();
  if (decision === 'deny') {
    // A-S6's measured text (for a mod tool); the engine's deny path is tool-agnostic, so used for every tool
    const text = `PreToolUse:${block.name} hook error: ${reason ?? ''}`;
    userFrame([{ type: 'tool_result', content: text, is_error: true, tool_use_id: block.id }]);
    return 'deny';
  }
  running.phase = 'tool';
  if (!(await sleep(s.durationMs ?? 0, signal))) return 'interrupt';
  const isErr = s.isError ? { is_error: true } : block.name.startsWith('mcp__') ? {} : { is_error: false };   // as measured (as4, as6)
  userFrame([{ tool_use_id: block.id, type: 'tool_result', content: s.output ?? `${block.name} ok`, ...isErr }],
    { tool_use_result: s.output ?? `${block.name} ok` });
  return 'ran';
}

function askHook(callbackId, block, signal) {
  const requestId = crypto.randomUUID();
  const call = { requestId, callbackId, tool: block.name, toolUseId: block.id, sentAt: ms() };
  report.hookCalls.push(call);
  writeReport();
  return new Promise((resolve) => {
    const onAbort = () => { pendingHooks.delete(requestId); call.cancelled = 'interrupt'; writeReport(); resolve('interrupt'); };
    signal.addEventListener('abort', onAbort, { once: true });
    pendingHooks.set(requestId, (r) => {
      pendingHooks.delete(requestId);
      signal.removeEventListener('abort', onAbort);
      if (r.eof) { call.cancelled = 'eof'; writeReport(); resolve('eof'); return; }
      call.answeredAt = ms();
      const h = r.response?.hookSpecificOutput;
      if (r.subtype !== 'success') report.protocolErrors.push(`hook answer ${requestId} is subtype ${String(r.subtype)}`);
      if (h && h.hookEventName !== 'PreToolUse') report.protocolErrors.push(`hook answer ${requestId} names ${String(h.hookEventName)}`);
      const d = h?.permissionDecision;
      call.decision = d ?? 'none';
      if (h?.permissionDecisionReason !== undefined) call.reason = redact(h.permissionDecisionReason);
      if (d !== undefined && !['allow', 'deny', 'ask'].includes(d)) report.protocolErrors.push(`hook answer ${requestId} decision ${String(d)}`);
      writeReport();
      resolve({ decision: ['allow', 'deny', 'ask'].includes(d) ? d : 'none', reason: h?.permissionDecisionReason });
    });
    out({ type: 'control_request', request_id: requestId, request: { subtype: 'hook_callback', callback_id: callbackId, input: {
      session_id: sessionId, transcript_path: transcriptPath, cwd: process.cwd(), prompt_id: uuid(),
      permission_mode: flags.permissionMode ?? 'default', effort: { level: 'medium' }, hook_event_name: 'PreToolUse',
      tool_name: block.name, tool_input: block.input, tool_use_id: block.id,
      ...(block.name.startsWith('mcp__') ? { mcp_server: { name: block.name.split('__')[1], source: 'plugin' } } : {}) },
      tool_use_id: block.id } });
  });
}

// ---- the proxy probe (for 4l): one CONNECT through HTTPS_PROXY ------------------------------------------------
function probeProxy(p) {
  const target = new URL(p.url ?? 'https://api.anthropic.com/');
  const hostPort = `${target.hostname}:${target.port || (target.protocol === 'http:' ? 80 : 443)}`;
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  return new Promise((resolve) => {
    if (!proxy) { resolve({ target: hostPort, error: 'no HTTPS_PROXY' }); return; }
    const pu = new URL(proxy);
    const sock = net.connect(Number(pu.port || 80), pu.hostname);
    let got = '';
    const done = (o) => { sock.destroy(); resolve({ target: hostPort, proxy: `${pu.hostname}:${pu.port}`, ...o }); };
    sock.setTimeout(p.timeoutMs ?? 3000, () => done({ error: 'timeout' }));
    sock.on('error', (e) => done({ error: e.code ?? String(e.message) }));
    sock.on('connect', () => sock.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`));
    sock.on('data', (d) => {
      got += d.toString('latin1');
      const end = got.indexOf('\r\n');
      if (end >= 0) { const m = /^HTTP\/1\.[01] (\d{3})/.exec(got.slice(0, end)); done({ status: m ? Number(m[1]) : null, line: got.slice(0, end) }); }
    });
  });
}
