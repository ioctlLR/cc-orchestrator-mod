#!/usr/bin/env node
// A-S spike driver (BUILD-PLAN step 0, DESIGN §15 A-S1..A-S8). Spawns one `claude -p` with the §11a line in a
// fresh environment, acts as the control-protocol host (initialize with a wire PreToolUse hook), sends the turns,
// and writes a summary. The token is read from a file into the child's environment only; every log written is
// redacted, and leak counts are taken on the raw bytes before redaction.
//
// usage: node drive.mjs <spec.json>     spec fields: see DEFAULTS below.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DEFAULTS = {
  name: 'run',
  logDir: path.join(os.homedir(), '.cache/fleet/spike/a-s-2026-11-04'),
  tokenFile: path.join(os.homedir(), '.config/fleet/spike-anthropic.token'),
  model: 'haiku',
  tools: '',            // --tools value; null omits the flag
  maxTurns: 1,
  cwd: null,            // default: a fresh dir under the run dir
  systemPrompt: 'Answer in one word.',
  turns: [{ text: 'Say ok.' }], // { text, afterMs?, priority?: 'now'|'next'|'later', afterResult?: true }
  interruptAfterMs: null,
  hookDelayMs: 0,       // how long the host holds each hook_callback
  hookDecision: 'allow',
  hookTimeoutS: 2147483,
  extraArgs: [],
  extraEnv: {},
  dropEnv: [],          // §11a vars to leave out
  wrap: null,           // argv prefix (e.g. bwrap ...); the claude argv is appended
  claudeBin: null,      // default: the resolved native binary
  partial: false,       // --include-partial-messages (off by default to keep logs small)
  timeoutMs: 180000,
  closeStdinAfterResults: 1, // close stdin after this many result frames
  noToken: false,
  keepRunDir: false,     // the caller made the run dir (a sandbox line binds its subdirs)
  tokenViaFd3: false,    // pass the token as bwrap `--args 3` (`--setenv` NUL-separated) instead of in env
};

const spec = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) };
const runDir = path.join(spec.logDir, spec.name);
if (!spec.keepRunDir) fs.rmSync(runDir, { recursive: true, force: true });
const configDir = path.join(runDir, 'config');
const dbgDir = path.join(runDir, 'dbg');
for (const d of [runDir, configDir, dbgDir]) fs.mkdirSync(d, { recursive: true });
const cwd = spec.cwd ?? path.join(runDir, 'cwd');
fs.mkdirSync(cwd, { recursive: true });

const token = spec.noToken ? null : fs.readFileSync(spec.tokenFile, 'utf8').trim();
const redact = (s) => (token ? s.split(token).join('<TOKEN>') : s);
const count = (s) => (token ? s.split(token).length - 1 : 0);

const claudeBin = spec.claudeBin ?? fs.realpathSync(path.join(os.homedir(), '.local/bin/claude'));
const env = {
  HOME: os.homedir(),
  PATH: '/usr/bin:/bin',
  LANG: process.env.LANG ?? 'C.UTF-8',
  TERM: 'dumb',
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`,
  CLAUDE_CONFIG_DIR: configDir,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  ...(token && !spec.tokenViaFd3 ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
  ...spec.extraEnv,
};
for (const k of spec.dropEnv) delete env[k];
for (const [k, v] of Object.entries(env)) if (v === null) delete env[k];

const args = ['-p', '--setting-sources', '', '--model', spec.model,
  '--system-prompt', spec.systemPrompt,
  ...(spec.tools === null ? [] : ['--tools', spec.tools]),
  '--permission-mode', 'dontAsk',
  ...(spec.maxTurns === null ? [] : ['--max-turns', String(spec.maxTurns)]),
  '--strict-mcp-config',
  '--settings', JSON.stringify({ attribution: false, totalTokensReminder: 'off' }),
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  ...(spec.partial ? ['--include-partial-messages'] : []),
  '--debug-file', path.join(dbgDir, 'debug.raw'),
  ...spec.extraArgs];
const argv = spec.wrap ? [...spec.wrap, claudeBin, ...args] : [claudeBin, ...args];

const t0 = Date.now();
const ms = () => Date.now() - t0;
const out = fs.createWriteStream(path.join(runDir, 'stream.jsonl'));
const events = [];
const note = (e) => { events.push({ t: ms(), ...e }); };
const leaks = { stdout: 0, stderr: 0 };
let stderrText = '';

const child = spawn(argv[0], argv.slice(1), { cwd: spec.wrap ? runDir : cwd, env, stdio: ['pipe', 'pipe', 'pipe', ...(spec.tokenViaFd3 ? ['pipe'] : [])] });
if (spec.tokenViaFd3) { child.stdio[3].end(`--setenv\0CLAUDE_CODE_OAUTH_TOKEN\0${token}\0`); }
const send = (o) => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(o) + '\n'); };

send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize',
  hooks: { PreToolUse: [{ ...(spec.hookMatcher === null ? {} : { matcher: spec.hookMatcher ?? '*' }), hookCallbackIds: ['cb-pre'], timeout: spec.hookTimeoutS }] } } });

let results = 0;
const pending = [...spec.turns];
function sendTurn(t) {
  const msg = { type: 'user', message: { role: 'user', content: t.text }, parent_tool_use_id: null, session_id: '' };
  if (t.priority) msg.priority = t.priority;
  note({ ev: 'sent_turn', text: t.text, priority: t.priority ?? null });
  send(msg);
}
function schedule() {
  while (pending.length && !pending[0].afterResult) {
    const t = pending.shift();
    if (t.afterMs) setTimeout(() => sendTurn(t), t.afterMs); else sendTurn(t);
  }
}
schedule();
if (spec.interruptAfterMs != null) setTimeout(() => {
  note({ ev: 'sent_interrupt' });
  send({ type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } });
}, spec.interruptAfterMs);

let buf = '';
child.stdout.on('data', (d) => {
  const s = d.toString(); leaks.stdout += count(s); buf += s;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    out.write(redact(line) + '\n');
    let f; try { f = JSON.parse(line); } catch { note({ ev: 'nonjson', line: redact(line).slice(0, 200) }); continue; }
    onFrame(f);
  }
});
child.stderr.on('data', (d) => { const s = d.toString(); leaks.stderr += count(s); stderrText += redact(s); });

function onFrame(f) {
  if (f.type === 'system' && f.subtype === 'init') {
    note({ ev: 'init', apiKeySource: f.apiKeySource, model: f.model, tools: f.tools, mcp_servers: f.mcp_servers,
      plugins: f.plugins?.map((p) => p.name ?? p), skills: f.skills, slash_commands: f.slash_commands?.length,
      agents: f.agents, permissionMode: f.permissionMode, cwd: f.cwd, version: f.claude_code_version });
  } else if (f.type === 'control_request' && f.request?.subtype === 'hook_callback') {
    const inp = f.request.input ?? {};
    note({ ev: 'hook_callback', tool_name: inp.tool_name, tool_input: inp.tool_input, hold_ms: spec.hookDelayMs });
    setTimeout(() => {
      note({ ev: 'hook_answered', tool_name: inp.tool_name });
      send({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: spec.hookDecision,
          permissionDecisionReason: 'spike host' } } } });
    }, spec.hookDelayMs);
  } else if (f.type === 'control_request') {
    note({ ev: 'control_request', subtype: f.request?.subtype });
  } else if (f.type === 'control_response') {
    const r = f.response ?? {};
    note({ ev: 'control_response', id: r.request_id, subtype: r.subtype, error: r.error,
      hooks_applied: r.response?.hooks_applied, account: r.response?.account ? Object.keys(r.response.account) : undefined });
  } else if (f.type === 'control_cancel_request') {
    note({ ev: 'control_cancel_request', id: f.request_id });
  } else if (f.type === 'result') {
    results++;
    note({ ev: 'result', subtype: f.subtype, is_error: f.is_error, num_turns: f.num_turns, duration_ms: f.duration_ms,
      duration_api_ms: f.duration_api_ms, result: typeof f.result === 'string' ? f.result.slice(0, 300) : f.result,
      usage: f.usage, modelUsage: f.modelUsage, total_cost_usd: f.total_cost_usd, errors: f.errors,
      stop_reason: f.stop_reason, permission_denials: f.permission_denials });
    while (pending.length && pending[0].afterResult) { const t = pending.shift(); t.afterResult = false; pending.unshift(t); schedule(); break; }
    if (results >= spec.closeStdinAfterResults && !pending.length) child.stdin.end();
  } else if (f.type === 'assistant') {
    const c = f.message?.content ?? [];
    note({ ev: 'assistant', model: f.message?.model, blocks: c.map((b) => b.type === 'text' ? `text:${b.text.slice(0, 120)}`
      : b.type === 'tool_use' ? `tool_use:${b.name}` : b.type), usage: f.message?.usage, error: f.error });
  } else if (f.type === 'user') {
    const c = Array.isArray(f.message?.content) ? f.message.content : [];
    for (const b of c) if (b.type === 'tool_result') note({ ev: 'tool_result', is_error: b.is_error,
      content: JSON.stringify(b.content).slice(0, 300) });
  } else if (f.type === 'system') {
    note({ ev: `system:${f.subtype}`, ...Object.fromEntries(Object.entries(f).filter(([k]) => !['type', 'subtype', 'session_id', 'uuid'].includes(k))) });
  } else if (f.type === 'rate_limit_event' || /rate/i.test(f.type)) {
    note({ ev: f.type, ...f });
  } else if (f.type !== 'stream_event') {
    note({ ev: `other:${f.type}`, keys: Object.keys(f) });
  }
}

const killer = setTimeout(() => { note({ ev: 'timeout_kill' }); child.kill('SIGTERM'); }, spec.timeoutMs);
child.on('exit', (code, sig) => {
  clearTimeout(killer);
  note({ ev: 'exit', code, sig });
  // Leak scan of the config dir (transcripts, settings) and the debug file, then redact the debug file.
  let cfgLeaks = 0; const cfgFiles = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.isFile()) { cfgFiles.push(path.relative(configDir, p)); cfgLeaks += count(fs.readFileSync(p, 'latin1')); }
  } };
  walk(configDir);
  let debugLeaks = 0; const dbg = path.join(dbgDir, 'debug.raw');
  if (fs.existsSync(dbg)) { const s = fs.readFileSync(dbg, 'utf8'); debugLeaks = count(s); fs.writeFileSync(path.join(runDir, 'debug.log'), redact(s)); fs.rmSync(dbg); }
  fs.writeFileSync(path.join(runDir, 'stderr.log'), stderrText);
  const summary = { name: spec.name, model: spec.model, wall_ms: ms(), leaks: { ...leaks, config_dir: cfgLeaks, debug: debugLeaks },
    config_files: cfgFiles, stderr_tail: stderrText.slice(-1500), events };
  const text = redact(JSON.stringify(summary, null, 1)); // events hold tool input and output as the model wrote them
  fs.writeFileSync(path.join(runDir, 'summary.json'), text);
  out.end();
  console.log(text);
});
