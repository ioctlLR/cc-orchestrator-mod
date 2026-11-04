// Self-test of the fake `claude` (STEP-2-PLAN 4c, G453): one scenario of each kind G453 lists, driven by a
// minimal host written here (not 4e's), checked against the frame shapes in test/fixtures/anthropic/*.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { netLine } from '../../src/sandbox/bwrap.ts';
import type { ChildProcess } from 'node:child_process';
import { tmpDir } from './tmp.ts';
import {
  FAKE_TOKEN, LINE_ARGS, LINE_ENV, fakeClaudeSpawn, readReport, sha256, translateLine, writeScenario,
  type Report, type Scenario,
} from './fake-claude.ts';

type Frame = Record<string, any>;

const payloadOf = (env: Record<string, string>): Buffer =>
  Buffer.from(Object.entries(env).map(([k, v]) => `--setenv\0${k}\0${v}\0`).join(''));

/**
 * A real netLineSecret-shaped line: the committed netLine with `--args <fd>` spliced in after the --setenv list,
 * before the forwarder's `--`, as scripts/as-spike/sandbox.mts does (netLineSecret is not committed yet).
 */
function secretLine(o: { dir: string; cwd: string; env: Record<string, string>; command: string[]; port?: number; fd?: number }): string[] {
  const proxySocket = join(o.dir, 'egress.sock');
  if (!existsSync(proxySocket)) writeFileSync(proxySocket, '');
  const line = netLine({ cwd: o.cwd, ro: [], rw: [], homeBinds: [], masked: [], env: o.env, command: o.command,
    home: homedir(), proxySocket, port: o.port ?? 9 });
  let j = line.indexOf('--clearenv') + 1;
  while (line[j] === '--setenv') j += 3;
  assert.equal(line[j], '--');
  return [...line.slice(0, j), '--args', String(o.fd ?? 3), ...line.slice(j)];
}

/** The §11a flags, as 4h's buildLine would pass them after the claude path. */
function lineArgs(o: { model?: string; tools?: string; maxTurns?: number; extra?: string[] } = {}): string[] {
  return ['-p', '--setting-sources', '', '--model', o.model ?? 'haiku', '--system-prompt-file', '/dev/null',
    '--tools', o.tools ?? 'Read,Grep,Bash,mcp__fleet__fleet_verdict', '--permission-mode', 'dontAsk',
    '--max-turns', String(o.maxTurns ?? 10), '--plugin-dir', '/nonexistent/mod', '--strict-mcp-config',
    '--settings', JSON.stringify({ attribution: false, totalTokensReminder: 'off', pluginConfigs: { fleet: { options: { role: 'agent' } } } }),
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    ...(o.extra ?? [])];
}

class Host {
  readonly frames: Frame[] = [];
  stdout = '';
  stderr = '';
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private waiters: { pred: (f: Frame) => boolean; resolve: (f: Frame) => void }[] = [];
  private buf = '';
  readonly child: ChildProcess;
  readonly reportPath: string;
  readonly dir: string;
  constructor(child: ChildProcess, reportPath: string, dir: string) {
    this.child = child; this.reportPath = reportPath; this.dir = dir;
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      this.stdout += d; this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let f: Frame;
        try { f = JSON.parse(line) as Frame; } catch { f = { type: '<raw>', line }; }
        this.frames.push(f);
        this.waiters = this.waiters.filter((w) => (w.pred(f) ? (w.resolve(f), false) : true));
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => { this.stderr += d; });
    this.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  }
  send(o: unknown): void { this.child.stdin!.write(JSON.stringify(o) + '\n'); }
  init(timeout = 2147483): void {
    this.send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize',
      hooks: { PreToolUse: [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout }] } } });
  }
  turn(text: string, priority: 'now' | 'next' | 'later' | null = 'next'): void {
    this.send({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '',
      ...(priority ? { priority } : {}) });
  }
  answer(f: Frame, decision: 'allow' | 'deny', reason = 'test'): void {
    this.send({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response: {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } } } });
  }
  waitFor(pred: (f: Frame) => boolean, ms = 5000): Promise<Frame> {
    const seen = this.frames.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out; frames: ${this.frames.map((f) => f.type).join(',')}; stderr: ${this.stderr}`)), ms);
      this.waiters.push({ pred, resolve: (f) => { clearTimeout(t); resolve(f); } });
    });
  }
  /** the n-th (0-based) frame matching pred, waiting for it */
  async nth(pred: (f: Frame) => boolean, n: number, ms = 5000): Promise<Frame> {
    for (;;) {
      const all = this.frames.filter(pred);
      if (all.length > n) return all[n]!;
      await this.waitFor((f) => pred(f) && !all.includes(f), ms);
    }
  }
  hook(n = 0): Promise<Frame> { return this.nth(isHook, n); }
  result(n = 0): Promise<Frame> { return this.nth((f) => f.type === 'result', n); }
  end(): void { this.child.stdin!.end(); }
  report(): Report { return readReport(this.reportPath); }
}
const isHook = (f: Frame): boolean => f.type === 'control_request' && f.request?.subtype === 'hook_callback';

function start(s: Scenario, o: { args?: string[]; env?: Record<string, string>; token?: string | null; cwd?: string; port?: number } = {}): Host {
  const dir = tmpDir();
  const cwd = o.cwd ?? join(dir, 'wt.d');
  mkdirSync(cwd, { recursive: true });
  const configDir = join(dir, 'config');
  mkdirSync(configDir);
  const files = writeScenario(dir, { tokenSha256: sha256(FAKE_TOKEN), ...s });
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    ...o.env,
  };
  const secret: Record<string, string> = o.token === null ? {} : { CLAUDE_CODE_OAUTH_TOKEN: o.token ?? FAKE_TOKEN };
  // the line 4h would hand spawnSandboxed: plain env on --setenv, the token in the payload
  const argv = secretLine({ dir, cwd, env, command: ['/opt/claude', ...(o.args ?? lineArgs())], port: o.port });
  const child = fakeClaudeSpawn(files.scenarioPath)(argv, payloadOf(secret), { cwd: '/', stdio: 'pipe' });
  return new Host(child, files.reportPath, dir);
}

function walk(d: string): string[] {
  return readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}

test('text turn: initialize answered, init frame, partial frames, result; report, transcript, no token anywhere', async () => {
  const h = start({ expect: { args: LINE_ARGS, env: LINE_ENV, settings: { attribution: false } },
    turns: [{ steps: [{ thinking: 'hmm', text: 'ok', usage: { input: 7, output: 3, cacheWrite1h: 100 } }] }] });
  h.init();
  const ir = await h.waitFor((f) => f.type === 'control_response');
  assert.equal(ir.response.request_id, 'init');
  assert.equal(ir.response.response.hooks_applied, true);
  assert.deepEqual(ir.response.response.account, { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' });
  h.turn('Say ok.');
  const r = await h.result();
  assert.equal(r.subtype, 'success');
  assert.equal(r.is_error, false);
  assert.equal(r.result, 'ok');
  assert.equal(r.num_turns, 1);
  assert.equal(r.usage.cache_creation.ephemeral_1h_input_tokens, 100);
  assert.ok(r.modelUsage['claude-haiku-5-5']);
  const init = h.frames.find((f) => f.type === 'system' && f.subtype === 'init')!;
  assert.deepEqual(init.tools, ['Read', 'Grep', 'Bash', 'mcp__fleet__fleet_verdict']);
  assert.equal(init.model, 'claude-haiku-5-5');
  assert.equal(init.apiKeySource, 'none');
  const evs = h.frames.filter((f) => f.type === 'stream_event').map((f) => f.event.type);
  assert.equal(evs[0], 'message_start');
  assert.equal(evs.at(-1), 'message_stop');
  // one assistant frame per content block, same message id (as 2.1.318 does)
  const as = h.frames.filter((f) => f.type === 'assistant');
  assert.deepEqual(as.map((f) => f.message.content[0].type), ['thinking', 'text']);
  assert.equal(as[0]!.message.id, as[1]!.message.id);
  h.end();
  assert.deepEqual(await h.exited, { code: 0, signal: null });

  const rep = h.report();
  assert.deepEqual(rep.argvErrors, []);
  assert.deepEqual(rep.envErrors, []);
  assert.deepEqual(rep.token, { present: true, matches: true });
  assert.equal(rep.cmdlineHasToken, false);
  assert.ok(rep.cmdline!.includes('--strict-mcp-config'));
  assert.deepEqual(rep.hooks, [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }]);
  assert.equal(rep.received[0]!.subtype, 'initialize');
  assert.deepEqual(rep.turns.map((t) => [t.text, t.priority]), [['Say ok.', 'next']]);
  assert.deepEqual(rep.protocolErrors, []);
  assert.deepEqual(rep.exit && [rep.exit.code, rep.exit.why], [0, 'eof']);
  // transcript under CLAUDE_CONFIG_DIR/projects/<slug>/<session>.jsonl; the slug turns `/` and `.` into `-`
  const slug = rep.cwd.replace(/[^A-Za-z0-9]/g, '-');
  assert.match(slug, /-wt-d$/);
  assert.equal(rep.transcript, join(h.dir, 'config', 'projects', slug, `${rep.session}.jsonl`));
  const lines = readFileSync(rep.transcript!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Frame);
  assert.deepEqual(lines.map((l) => l.type), ['user', 'assistant']);
  assert.equal(lines[1]!.parentUuid, lines[0]!.uuid);
  // the token: nowhere in stdout, stderr, or any file the run wrote
  assert.ok(!h.stdout.includes(FAKE_TOKEN) && !h.stderr.includes(FAKE_TOKEN));
  for (const p of walk(h.dir)) assert.ok(!readFileSync(p, 'latin1').includes(FAKE_TOKEN), p);
});

test('tools: hook_callback after the tool_use, allow runs it, deny is an error result, answers out of order', async () => {
  const h = start({ turns: [{ steps: [
    { tool: 'Read', input: { file_path: '/x' }, output: 'contents' },
    { tool: 'mcp__fleet__fleet_verdict', input: { verdict: 'accept' } },
    { parallel: [{ tool: 'Grep', input: { pattern: 'a' } }, { tool: 'Grep', input: { pattern: 'b' } }] },
    { text: 'done' },
  ] }] });
  h.init();
  h.turn('go');
  const h0 = await h.hook(0);
  // the assistant tool_use comes first
  const iUse = h.frames.findIndex((f) => f.type === 'assistant' && f.message.content[0].type === 'tool_use');
  assert.ok(iUse >= 0 && iUse < h.frames.indexOf(h0));
  assert.equal(h0.request.callback_id, 'fleet-pre');
  assert.equal(h0.request.input.tool_name, 'Read');
  assert.deepEqual(h0.request.input.tool_input, { file_path: '/x' });
  assert.equal(h0.request.input.hook_event_name, 'PreToolUse');
  assert.equal(h0.request.tool_use_id, h0.request.input.tool_use_id);
  assert.match(h0.request.input.transcript_path, /\/projects\/.*\.jsonl$/);
  h.answer(h0, 'allow');
  const h1 = await h.hook(1);
  assert.equal(h1.request.input.tool_name, 'mcp__fleet__fleet_verdict');
  h.answer(h1, 'deny', 'bad citations');
  const [h2, h3] = [await h.hook(2), await h.hook(3)];
  h.answer(h3, 'allow');
  h.answer(h2, 'allow');
  const r = await h.result();
  assert.equal(r.result, 'done');
  assert.equal(r.num_turns, 4);
  const results = h.frames.filter((f) => f.type === 'user').map((f) => f.message.content[0]);
  assert.deepEqual(results[0], { type: 'tool_result', content: 'contents', tool_use_id: h0.request.tool_use_id, is_error: false });
  assert.equal(h1.request.input.mcp_server.name, 'fleet');
  assert.equal(results[1].is_error, true);
  assert.equal(results[1].content, 'PreToolUse:mcp__fleet__fleet_verdict hook error: bad citations');
  assert.equal(results.length, 4);
  h.end();
  await h.exited;
  const rep = h.report();
  assert.deepEqual(rep.hookCalls.map((c) => [c.tool, c.decision]),
    [['Read', 'allow'], ['mcp__fleet__fleet_verdict', 'deny'], ['Grep', 'allow'], ['Grep', 'allow']]);
  assert.equal(rep.hookCalls[1]!.reason, 'bad citations');
  assert.ok(rep.hookCalls[3]!.answeredAt! <= rep.hookCalls[2]!.answeredAt!);
});

test('G432/G459: a tool with no callback, a callback id never registered, a tool not in --tools', async () => {
  const h = start({ strict: false, turns: [{ steps: [
    { tool: 'Read', skipHook: true, output: 'unseen' },
    { tool: 'Bash', callbackId: 'bogus', input: { command: 'true' } },
    { tool: 'Write', input: { file_path: '/y' } },
  ] }] });
  h.init();
  h.turn('go');
  const cb = await h.hook(0);
  assert.equal(cb.request.callback_id, 'bogus');
  assert.equal(cb.request.input.tool_name, 'Bash');
  // the first Read's tool_result arrived with no hook_callback for it
  const first = h.frames.find((f) => f.type === 'user')!;
  assert.equal(first.message.content[0].content, 'unseen');
  h.answer(cb, 'deny', 'claude.unknown-callback');
  const w = await h.hook(1);
  assert.equal(w.request.input.tool_name, 'Write');
  h.answer(w, 'deny');
  await h.result();
  h.end();
  await h.exited;
  const rep = h.report();
  assert.ok(rep.protocolErrors.some((e) => /Write is not in --tools/.test(e)));
  assert.equal(rep.hookCalls.length, 2);
});

test('rate limits: an allowed rate_limit_event, then a rejected one ends the turn in error', async () => {
  const h = start({ turns: [{ steps: [
    { rateLimit: { status: 'allowed', resetsAt: 1794168000, utilization: 0.5 } },
    { rateLimit: { status: 'rejected', resetsAt: 1794168000 } },
    { text: 'never' },
  ] }] });
  h.init();
  h.turn('go');
  const r = await h.result();
  const rl = h.frames.filter((f) => f.type === 'rate_limit_event').map((f) => f.rate_limit_info);
  assert.deepEqual(rl.map((x) => x.status), ['allowed', 'rejected']);
  assert.equal(rl[0].resetsAt, 1794168000);
  assert.equal(rl[0].unifiedWindows.seven_day.utilization, 0.5);
  assert.equal(r.is_error, true);
  assert.equal(r.api_error_status, 429);
  // h-rate-rejected.jsonl: no <synthetic> assistant frame (the documented shape, unmeasured)
  assert.ok(!h.frames.some((f) => f.type === 'assistant'));
  h.end();
  assert.equal((await h.exited).code, 0);
});

test('outage (A-S7): api_retry × 3, a <synthetic> server_error, result success with is_error, exit 1', async () => {
  const h = start({ turns: [{ steps: [{ apiRetry: 3 }] }] });
  h.init();
  h.turn('go');
  const r = await h.result();
  const retries = h.frames.filter((f) => f.type === 'system' && f.subtype === 'api_retry');
  assert.deepEqual(retries.map((f) => f.attempt), [1, 2, 3]);
  assert.equal(retries[0]!.max_retries, 10);
  const syn = h.frames.find((f) => f.type === 'assistant')!;
  assert.equal(syn.message.model, '<synthetic>');
  assert.equal(syn.error, 'server_error');
  assert.equal(r.subtype, 'success');
  assert.equal(r.is_error, true);
  assert.match(r.result, /ERR_PROXY_TUNNEL/);
  assert.equal((await h.exited).code, 1);
});

test('auth: no token is [P9]\'s "Not logged in"; a 401 is a <synthetic> message', async () => {
  const a = start({}, { token: null });
  a.init();
  const ir = await a.waitFor((f) => f.type === 'control_response');
  assert.equal(ir.response.response.account.tokenSource, 'none');
  a.turn('go');
  const r = await a.result();
  assert.equal(r.is_error, true);
  assert.equal(r.result, 'Not logged in · Please run /login');
  assert.equal((await a.exited).code, 1);
  assert.equal(a.report().token.present, false);

  const b = start({ turns: [{ steps: [{ synthetic: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}', error: 'authentication_failed' }] }] });
  b.init();
  b.turn('go');
  const rb = await b.result();
  assert.equal(rb.is_error, true);
  assert.match(rb.result, /OAuth/);
  b.end();
  await b.exited;
});

test('wrong token value: recorded as not matching, and the run refuses to start', async () => {
  const h = start({}, { token: 'sk-ant-oat01-FAKE-other' });
  assert.equal((await h.exited).code, 2);
  const rep = h.report();
  assert.deepEqual(rep.token, { present: true, matches: false });
  assert.ok(!h.stderr.includes('sk-ant-oat01-FAKE-other'));
});

test('max turns: --max-turns 1 with a tool, then text, ends error_max_turns', async () => {
  const h = start({ turns: [{ steps: [{ tool: 'Read' }, { text: 'too far' }] }] }, { args: lineArgs({ maxTurns: 1 }) });
  h.init();
  h.turn('go');
  h.answer(await h.hook(), 'allow');
  const r = await h.result();
  assert.equal(r.subtype, 'error_max_turns');
  assert.equal(r.is_error, true);
  h.end();
  await h.exited;
});

test('priority "now" waits for the running tool, ends that turn with an empty result, then runs (x-priority-now)', async () => {
  const h = start({ turns: [{ steps: [{ tool: 'Bash', durationMs: 300 }, { text: 'FIRST' }] }, { steps: [{ text: 'SECOND' }] }] });
  h.init();
  h.turn('first');
  h.answer(await h.hook(), 'allow');
  await new Promise((r) => setTimeout(r, 50));
  h.turn('second', 'now');
  const r0 = await h.result(0);
  assert.equal(r0.result, '');
  assert.equal(r0.is_error, false);
  assert.equal(r0.terminal_reason, 'aborted_tools');
  // the tool finished before that result
  const iTool = h.frames.findIndex((f) => f.type === 'user' && f.message.content[0].type === 'tool_result');
  assert.ok(iTool >= 0 && iTool < h.frames.indexOf(r0));
  const r1 = await h.result(1);
  assert.equal(r1.result, 'SECOND');
  assert.equal(h.frames.filter((f) => f.type === 'system' && f.subtype === 'init').length, 2);
  assert.ok(!h.frames.some((f) => f.type === 'assistant' && f.message.content[0].text === 'FIRST'));
  h.end();
  await h.exited;
});

test('a turn with no priority exits 2 (fleetd rule G450; the engine accepts this)', async () => {
  const h = start({});
  h.init();
  await h.waitFor((f) => f.type === 'control_response');
  h.turn('go', null);
  assert.equal((await h.exited).code, 2);
  assert.match(h.stderr, /no priority \(fleetd rule G450; the engine accepts this\)/);
  assert.ok(h.report().protocolErrors.some((e) => /no priority/.test(e)));
});

test("a user turn before initialize exits 2 (4e's rule, G432; the engine accepts this)", async () => {
  const h = start({});
  h.turn('go');
  assert.equal((await h.exited).code, 2);
  assert.ok(h.report().protocolErrors.some((e) => /before initialize \(4e's rule/.test(e)));
  assert.match(h.stderr, /the engine accepts this/);
});

test('interrupt aborts the running tool at once, ends error_during_execution, and the process lives on', async () => {
  const h = start({ turns: [{ steps: [{ tool: 'Bash', durationMs: 10_000 }] }, { steps: [{ text: 'AFTER' }] }] });
  h.init();
  h.turn('first');
  h.answer(await h.hook(), 'allow');
  await new Promise((r) => setTimeout(r, 50));
  const t = Date.now();
  h.send({ type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } });
  const ack = await h.waitFor((f) => f.type === 'control_response' && f.response.request_id === 'int-1');
  assert.deepEqual(ack.response.response, { still_queued: [] });
  const r0 = await h.result(0);
  assert.ok(Date.now() - t < 2000);
  assert.equal(r0.subtype, 'error_during_execution');
  assert.equal(r0.is_error, true);
  assert.equal(r0.terminal_reason, 'aborted_tools');
  const users = h.frames.filter((f) => f.type === 'user').map((f) => f.message.content[0]);
  assert.equal(users[0].is_error, true);
  assert.equal(users[1].text, '[Request interrupted by user for tool use]');
  h.turn('second');
  assert.equal((await h.result(1)).result, 'AFTER');
  h.end();
  assert.equal((await h.exited).code, 0);
  assert.equal(h.report().interrupts[0]!.during, 'tool');
});

test('interrupt while a hook_callback is unanswered cancels it; a late answer is stray', async () => {
  const h = start({ turns: [{ steps: [{ tool: 'Bash' }] }] });
  h.init();
  h.turn('first');
  const cb = await h.hook();
  h.send({ type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } });
  await h.result();
  h.answer(cb, 'allow');
  h.end();
  await h.exited;
  const rep = h.report();
  assert.equal(rep.hookCalls[0]!.cancelled, 'interrupt');
  assert.deepEqual(rep.strayResponses.map((s) => s.requestId), [cb.request_id]);
});

test('initialize: hooks_applied false and another tokenSource are settable; no answer at all is too', async () => {
  const a = start({ initialize: { hooksApplied: false, tokenSource: 'ANTHROPIC_API_KEY', apiProvider: 'bedrock' } });
  a.init();
  const ir = await a.waitFor((f) => f.type === 'control_response');
  assert.equal(ir.response.response.hooks_applied, false);
  assert.deepEqual(ir.response.response.account, { tokenSource: 'ANTHROPIC_API_KEY', apiProvider: 'bedrock' });
  a.end();
  await a.exited;

  const b = start({ initialize: { respond: false } });
  b.init();
  b.turn('queued, never run');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!b.frames.some((f) => f.type === 'control_response'));
  b.end();
  assert.equal((await b.exited).code, 0);
  assert.ok(b.report().initialize);
});

test('control: an unknown subtype from the host gets the error reply; a request from the fake is answered', async () => {
  const h = start({ turns: [{ steps: [{ controlRequest: { subtype: 'mcp_message', server_name: 'x', message: {} } }, { text: 'ok' }] }] });
  h.init();
  h.send({ type: 'control_request', request_id: 'q1', request: { subtype: 'frobnicate' } });
  const e = await h.waitFor((f) => f.type === 'control_response' && f.response.request_id === 'q1');
  assert.deepEqual(e.response, { subtype: 'error', request_id: 'q1', error: 'Unsupported control request subtype: frobnicate' });
  h.send({ type: 'keep_alive' });
  h.turn('go');
  const req = await h.waitFor((f) => f.type === 'control_request' && f.request.subtype === 'mcp_message');
  h.send({ type: 'control_response', response: { subtype: 'error', request_id: req.request_id, error: 'Unsupported control request subtype: mcp_message' } });
  await h.result();
  h.end();
  await h.exited;
  const rep = h.report();
  assert.equal((rep.controlResponses[0]!.response as Frame).subtype, 'error');
});

test('crash: exits mid-turn with no result', async () => {
  const h = start({ turns: [{ steps: [{ text: 'partial' }, { crash: { code: 3, stderr: 'boom' } }] }] });
  h.init();
  h.turn('go');
  const ex = await h.exited;
  assert.equal(ex.code, 3);
  assert.ok(!h.frames.some((f) => f.type === 'result'));
  assert.match(h.stderr, /boom/);
});

test('SIGTERM ends it; with ignoreSigterm it lingers until SIGKILL', async () => {
  const a = start({});
  a.init();
  await a.waitFor((f) => f.type === 'control_response');
  a.child.kill('SIGTERM');
  assert.equal((await a.exited).code, 143);

  const b = start({ ignoreSigterm: true });
  b.init();
  await b.waitFor((f) => f.type === 'control_response');
  b.child.kill('SIGTERM');
  const raced = await Promise.race([b.exited, new Promise((r) => setTimeout(() => r('alive'), 300))]);
  assert.equal(raced, 'alive');
  b.child.kill('SIGKILL');
  assert.equal((await b.exited).signal, 'SIGKILL');
  assert.equal(b.report().signals[0]!.signal, 'SIGTERM');
});

test('started wrong: a forbidden flag or a missing expected one exits 2 with the reasons', async () => {
  const h = start({ expect: { args: LINE_ARGS } }, { args: [...lineArgs().filter((a) => a !== '--verbose'), '--bare'] });
  assert.equal((await h.exited).code, 2);
  const rep = h.report();
  assert.ok(rep.argvErrors.includes('missing --verbose'));
  assert.ok(rep.argvErrors.includes('forbidden --bare'));
  const e = start({}, { env: { ANTHROPIC_API_KEY: 'x' } });
  assert.equal((await e.exited).code, 2);
  assert.ok(e.report().envErrors.includes('env ANTHROPIC_API_KEY is set'));
});

test('the token guard: a scripted line holding the token exits 97 unwritten; a leak step writes it on purpose', async () => {
  const g = start({ turns: [{ steps: [{ text: `here: ${FAKE_TOKEN}` }] }] });
  g.init();
  g.turn('go');
  assert.equal((await g.exited).code, 97);
  assert.ok(!g.stdout.includes(FAKE_TOKEN));

  const l = start({ turns: [{ steps: [{ leak: 'raw' }, { leak: 'stderr' }, { text: 'ok' }] }] });
  l.init();
  l.turn('go');
  await l.result();
  l.end();
  await l.exited;
  assert.ok(l.frames.some((f) => f.type === '<raw>' && f.line.includes(FAKE_TOKEN)));
  assert.ok(l.stderr.includes(FAKE_TOKEN));
  assert.ok(!readFileSync(l.reportPath, 'utf8').includes(FAKE_TOKEN));
});

test('proxy probe: a CONNECT through HTTPS_PROXY is recorded, refused and allowed', async () => {
  const srv = createServer((s) => s.once('data', (d) => {
    s.end(d.toString().startsWith('CONNECT api.anthropic.com:443') ? 'HTTP/1.1 200 Connection established\r\n\r\n' : 'HTTP/1.1 403 Forbidden\r\n\r\n');
  }));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const h = start({ turns: [{ steps: [{ proxy: { url: 'https://api.anthropic.com/' } }, { proxy: { url: 'https://evil.example/' } }, { text: 'ok' }] }] },
      { port });
    h.init();
    h.turn('go');
    await h.result();
    h.end();
    await h.exited;
    const p = h.report().proxy;
    assert.deepEqual(p.map((x) => [x.target, x.status]), [['api.anthropic.com:443', 200], ['evil.example:443', 403]]);
  } finally { srv.close(); }
  const u = start({ turns: [{ steps: [{ proxy: {} }] }] });   // the line's port 9: nothing listens
  u.init();
  u.turn('go');
  await u.result();
  u.end();
  await u.exited;
  assert.ok(u.report().proxy[0]!.error);
});

test('fakeClaudeSpawn walks a real netLine + --args line; refuses other shapes, a bad --args, a secret on argv', async () => {
  const dir = tmpDir();
  const wt = join(dir, 'wt');
  mkdirSync(wt);
  const env = { CLAUDE_CONFIG_DIR: join(dir, 'cfg'), ODD: '--' };   // a `--` value must not end the walk
  const command = ['/opt/claude', '-p', '--model', 'haiku', '--', 'after-dashdash'];
  const argv = secretLine({ dir, cwd: wt, env, command, port: 47613 });
  const payload = payloadOf({ CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN });
  const t = translateLine(argv, payload);
  assert.deepEqual(t.command, command);
  assert.equal(t.cwd, realpathSync(wt));
  assert.equal(t.fd, 3);
  assert.equal(t.env.ODD, '--');
  assert.equal(t.env.HTTPS_PROXY, 'http://127.0.0.1:47613');
  assert.equal(t.env.CLAUDE_CODE_OAUTH_TOKEN, FAKE_TOKEN);
  assert.deepEqual(t.secretKeys, ['CLAUDE_CODE_OAUTH_TOKEN']);

  assert.throws(() => translateLine([...argv, FAKE_TOKEN], payload), /secret value is on the argv/);
  const noArgs = netLine({ cwd: wt, ro: [], rw: [], homeBinds: [], masked: [], env, command, home: homedir(),
    proxySocket: join(dir, 'egress.sock'), port: 47613 });
  assert.throws(() => translateLine(noArgs, payload), /exactly one --args <fd>, found 0/);
  assert.throws(() => translateLine([...argv.slice(0, 2), '--args', '4', ...argv.slice(2)], payload), /exactly one --args <fd>, found 2/);
  assert.throws(() => translateLine(secretLine({ dir, cwd: wt, env, command, fd: 2 }), payload), /fd in 3\.\.255/);
  assert.throws(() => translateLine(secretLine({ dir, cwd: wt, env, command, fd: 256 }), payload), /fd in 3\.\.255/);
  // --args anywhere but after the --setenv list is not netLineSecret's shape
  const k = argv.indexOf('--args');
  const moved = [...argv.slice(0, k), ...argv.slice(k + 2)];
  moved.splice(moved.indexOf('--new-session'), 0, '--args', '3');
  assert.throws(() => translateLine(moved, payload), /not a netLineSecret line/);
  // bwrap's arguments come without the binary: a leading /usr/bin/bwrap is not the shape either
  assert.throws(() => translateLine(['/usr/bin/bwrap', '--die-with-parent', ...argv.slice(0, 0), '--args', '3'], payload), /not a netLineSecret line/);

  const files = writeScenario(dir, { tokenSha256: sha256(FAKE_TOKEN), onBadArgs: 'record' });
  const child = fakeClaudeSpawn(files.scenarioPath)(argv, payload, { cwd: '/', stdio: 'pipe' });
  const h = new Host(child, files.reportPath, dir);
  h.init();
  await h.waitFor((f) => f.type === 'control_response');
  h.end();
  await h.exited;
  const rep = h.report();
  assert.equal(rep.cwd, realpathSync(wt));
  assert.deepEqual(rep.argv, command.slice(1));
  assert.deepEqual(rep.token, { present: true, matches: true });
  assert.ok(existsSync(files.bin));
});

test('cost shape (G466): total_cost_usd and modelUsage cumulative, model_usage_since_last_result per turn', async () => {
  const h = start({ turns: [{ steps: [{ text: 'a', usage: { input: 10, output: 5 } }] }, { steps: [{ text: 'b', usage: { input: 100, output: 50 } }] }] });
  h.init();
  await h.waitFor((f) => f.type === 'control_response');
  h.turn('one');
  const r1 = await h.result(0);
  h.turn('two');
  const r2 = await h.result(1);
  const m = 'claude-haiku-5-5';
  assert.ok(Math.abs(r1.total_cost_usd - 15e-7) < 1e-15);
  assert.ok(Math.abs(r2.total_cost_usd - 165e-7) < 1e-15, 'cumulative');
  assert.equal(r2.modelUsage[m].inputTokens, 110, 'modelUsage cumulative');
  assert.ok(Math.abs(r2.modelUsage[m].costUSD - 165e-7) < 1e-15);
  assert.equal(r2.model_usage_since_last_result[m].inputTokens, 100, 'since-last-result per turn');
  assert.ok(Math.abs(r2.model_usage_since_last_result[m].costUSD - 150e-7) < 1e-15);
  assert.ok(Math.abs(r1.model_usage_since_last_result[m].costUSD - 15e-7) < 1e-15);
  h.end();
  await h.exited;
});

test('cost shape: omitSinceLastResult drops model_usage_since_last_result, the totals stay cumulative', async () => {
  const h = start({ omitSinceLastResult: true, turns: [{ steps: [{ text: 'a', usage: { input: 10, output: 5 } }] }, { steps: [{ text: 'b', usage: { input: 100, output: 50 } }] }] });
  h.init();
  await h.waitFor((f) => f.type === 'control_response');
  h.turn('one');
  const r1 = await h.result(0);
  h.turn('two');
  const r2 = await h.result(1);
  assert.equal('model_usage_since_last_result' in r1, false);
  assert.equal('model_usage_since_last_result' in r2, false);
  assert.ok(Math.abs(r2.total_cost_usd - 165e-7) < 1e-15);
  h.end();
  await h.exited;
});

test('lingerAfterEof: stays after stdin EOF until SIGTERM', async () => {
  const h = start({ lingerAfterEof: true, turns: [{ steps: [{ text: 'a' }] }] });
  h.init();
  await h.waitFor((f) => f.type === 'control_response');
  h.turn('one');
  await h.result(0);
  h.end();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.child.exitCode, null, 'still alive after EOF');
  h.child.kill('SIGTERM');
  assert.deepEqual(await h.exited, { code: 143, signal: null });
  assert.equal(h.report().exit?.why, 'SIGTERM');
});

// Appended with 4h's review (2026-11-04): the `invalid` step, the engine's own input-validation refusal as measured
// on 2.1.318 (no hook_callback; an is_error tool_result starting `<tool_use_error>InputValidationError`).
test('invalid: a tool_use, no hook_callback, an is_error InputValidationError tool_result; the turn goes on', async () => {
  const h = start({ turns: [{ steps: [{ invalid: { tool: 'Read', id: 'toolu_inv' } }, { text: 'after' }] }] });
  h.init();
  h.turn('go');
  const res = await h.result();
  assert.equal(res.is_error, false);
  const use = h.frames.find((f) => f.type === 'assistant' && f.message?.content?.[0]?.type === 'tool_use')!;
  assert.equal(use.message.content[0].id, 'toolu_inv');
  assert.deepEqual(use.message.content[0].input, {});
  const tr = h.frames.find((f) => f.type === 'user')!.message.content[0];
  assert.equal(tr.tool_use_id, 'toolu_inv');
  assert.equal(tr.is_error, true);
  assert.ok(String(tr.content).startsWith('<tool_use_error>InputValidationError'));
  assert.ok(!h.frames.some(isHook), 'no hook_callback');
  h.end();
  await h.exited;
  assert.deepEqual(h.report().hookCalls, []);
});
