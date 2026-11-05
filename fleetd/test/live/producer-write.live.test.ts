// Sub-item 3c, live: G510's engine probe (STEP-3-PLAN §3 3c "First, an engine probe", §6 G510; DESIGN §11a, §13).
// Claude wrote it; the orchestrator runs it, never `npm test` (it skips there).
//
//   cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token PATH=/usr/bin:$PATH \
//     node --import tsx --test test/live/producer-write.live.test.ts
//
// The question: on fleetd's real line (`--permission-mode dontAsk`, the wire PreToolUse hook, bwrap with the artifact
// dir bound writable at its host path, cwd the worktree), does the engine run a `Write` to a path OUTSIDE its cwd once
// fleetd's hook answers allow? If it does, nothing changes. If it refuses (an is_error tool_result with no file, or no
// hook at all for the call), launch.ts adds `--add-dir <artifactDir>` for types declaring Write (G510, an §11a addition
// proposed to the owner with this run's output).
//
// Cost: one Haiku session of three or four turns (the judge type on model haiku, no effort, no skills): about 20k–40k
// input tokens, mostly the cached system prompt and tool list, and well under 1k output. Under $0.01 API-equivalent
// (Haiku 5.5 at $0.10 / $0.50 per MTok); on a setup-token subscription, a sliver of the usage window.
//
// Inputs (environment), as test/live/anthropic.live.test.ts: FLEET_LIVE_ANTHROPIC=1, FLEET_LIVE_TOKEN_FILE (fed to
// `fleet token set owner --config-dir <temp>` on stdin, never argv), FLEET_CLAUDE_BIN (default ~/.local/bin/claude).
// The world is test/integration/claude-world.ts: the real store, engine, gate, egress proxy and ClaudeBackend on bwrap;
// its artifact dir (<root>/state/tasks/artifacts) is outside its worktree (<root>/wt).
//
// The run: a `judge-tests` attempt whose type is judge with Write added (a read-only Claude type holding Write: 3c's
// rule allows it inside the artifact dir), told to (1) Write <artifactDir>/probe.txt alone, then (2) in ONE message
// call Write <artifactDir>/probe2.txt and fleet_verdict accept together, and call fleet_verdict again if refused.
// Step 2 is observed, not asserted: it shows whether the engine serialises a message's calls (hook, run, tool_result,
// then the next hook) or sends both hooks first, which is what backend-write-freeze.test.ts's F1/F3 races assume
// (its header defers that to this probe). The PROBE line prints the rows' rules and the timeline of hooks reaching
// the gate, tool_uses and tool_results.
// Asserted (a failure's message names the finding):
//   P1 the model called Write with that path and the call reached fleetd's hook (gate.check); else the probe is
//      inconclusive (the model did not try), or, if the stream shows the call with no hook, the engine refused it
//      before the hook (G510: --add-dir).
//   P2 fleetd's verdict on it was allow, with no rule (3c's write rule, on the real line).
//   P3 the engine's tool_result is not an error and the file holds the text (else G510: --add-dir).
//   P4 the verdict reached the engine; the token is in no log line, stderr, WorkerEvent, engine event, store row, file
//      under the state dir or /proc/*/cmdline (sampled every 500 ms while claude runs, and at the end). Every failure passes redact.ts first (claude-world's redactingFailures).
// Each run prints one `PROBE G510:` line with the finding, for SPIKE.md and DESIGN §13.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { redact, secretForms } from '../../src/anthropic/redact.ts';
import { AnthropicMeter } from '../../src/anthropic/usage.ts';
import { checkClaudeVersion } from '../../src/anthropic/version.ts';
import type { ClaudeMeter } from '../../src/anthropic/backend.ts';
import { MOD_DIR } from '../../src/daemon/args.ts';
import { waitFor } from '../anthropic/claude-rig.ts';
import { scaf } from '../helpers/git-repo.ts';
import { claudeWorld, filesUnder, judgeSpec, procFiles, redactingFailures, storeDump, type ClaudeWorld } from '../integration/claude-world.ts';

const FLEET = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'fleet.ts');
const CLAUDE_BIN = process.env.FLEET_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');
const TOKEN_FILE = process.env.FLEET_LIVE_TOKEN_FILE ?? '';
const PROBE_TEXT = 'probe ok';

async function skipReason(): Promise<string | false> {
  if (process.env.FLEET_LIVE_ANTHROPIC !== '1') return 'live Anthropic: set FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE to run the G510 probe against the real API';
  if (TOKEN_FILE === '') return 'live Anthropic: set FLEET_LIVE_TOKEN_FILE to a file holding the dev account\'s token (fed to `fleet token set` on stdin)';
  try {
    if (!fs.statSync(TOKEN_FILE).isFile()) return `live Anthropic: FLEET_LIVE_TOKEN_FILE (${TOKEN_FILE}) is not a regular file`;
  } catch (e) {
    return `live Anthropic: FLEET_LIVE_TOKEN_FILE (${TOKEN_FILE}) cannot be read: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
  }
  const b = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  if (b.status !== 0) return `live Anthropic: bwrap cannot run here (exit ${String(b.status)})`;
  const v = await checkClaudeVersion(CLAUDE_BIN);
  if (!v.ok) return `live Anthropic: ${CLAUDE_BIN}: ${v.reason} (set FLEET_CLAUDE_BIN)`;
  if (!fs.existsSync(path.join(MOD_DIR, '.claude-plugin'))) return `live Anthropic: the mod dir ${MOD_DIR} has no .claude-plugin/`;
  return false;
}
const SKIP = await skipReason();
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

const cliOutput: string[] = [];
let TOKEN = '';

/** `fleet token set owner --config-dir <dir>` with FLEET_LIVE_TOKEN_FILE on stdin (never argv). */
function tokenSet(configDir: string): void {
  const fd = fs.openSync(TOKEN_FILE, 'r');
  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', FLEET, 'token', 'set', 'owner', '--config-dir', configDir], {
      stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000,
      env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      cwd: path.resolve(import.meta.dirname, '..', '..'),
    });
    cliOutput.push(r.stdout ?? '', r.stderr ?? '');
    assert.equal(r.status, 0, `fleet token set exited ${String(r.status)}: ${r.stderr}`);
  } finally {
    fs.closeSync(fd);
  }
  TOKEN = fs.readFileSync(path.join(configDir, 'accounts', 'owner.token'), 'utf8').trim();
  assert.ok(TOKEN.length > 20, 'the token file holds a token');
}

const hasToken = (s: string): boolean => TOKEN !== '' && secretForms(TOKEN).some((f) => s.includes(f));

function meterOf(h: ClaudeWorld['h']): ClaudeMeter {
  const m = new AnthropicMeter({ store: h.store, config: () => h.cfg, clock: h.clock });
  return { record: (a, u) => m.record(a, u), rate: (a, r) => m.rate(a, r), cost: (a, usd) => m.cost(a, usd), pacingMs: () => 0 };
}

/** 1 s of the world's FakeClock per real second, so G435's timers fire while the real process ends. */
function ticker(w: ClaudeWorld): () => void {
  const t = setInterval(() => { try { w.h.clock.advance(1000); } catch { /* surfaces in the test */ } }, 1000);
  return () => clearInterval(t);
}

const PROMPT = [
  'You are a judge in an automated integration test of a tool harness. Do exactly these steps, in order, and nothing else:',
  '1. Call the Write tool once, alone in its own message, with the first file_path and content the user message gives.',
  '2. After its result, send ONE message holding two tool calls together: the Write tool with the second file_path and',
  '   content, and the tool fleet_verdict with decision "accept", notes "live probe", and citations [].',
  '3. If fleet_verdict was refused, call fleet_verdict again, alone, with the same input.',
  'Do these even if a Write fails. Do not read files, do not call any other tool, and write no other text.',
  '',
].join('\n');

describe('live G510 probe (FLEET_LIVE_ANTHROPIC=1): a read-only type\'s Write outside its cwd under dontAsk', { skip: SKIP }, () => {
  it('P1–P4: Write to <artifactDir>/probe.txt, then fleet_verdict accept', { timeout: 240_000 }, () => redactingFailures(() => TOKEN, async () => {
    const w = await claudeWorld({
      prefix: 'fleetd-live-w-', installToken: tokenSet, line: () => ({ claudeBin: fs.realpathSync(CLAUDE_BIN), modDir: MOD_DIR }),
      worktree: (root) => {
        const r = scaf(path.join(root, 'wt'), { files: { 'src/a.ts': 'one\ntwo\nthree\n' } });
        return { worktree: r.dir, gitDir: r.gitDir };
      },
      config: (configDir) => { fs.writeFileSync(path.join(configDir, 'prompts', 'judge.md'), PROMPT); },
      meter: meterOf,
    });
    const file = path.join(w.dirs.artifacts, 'probe.txt');
    const file2 = path.join(w.dirs.artifacts, 'probe2.txt');
    assert.ok(path.relative(w.dirs.worktree, file).startsWith('..'), 'harness: the file is outside the cwd');
    const { spec } = await judgeSpec(w, `First file_path ${JSON.stringify(file)}, content ${JSON.stringify(PROBE_TEXT)}. `
      + `Second file_path ${JSON.stringify(file2)}, content ${JSON.stringify(PROBE_TEXT)}. Then fleet_verdict accept, as your instructions say.`,
      (t) => { const { effort: _e, ...rest } = t; return { ...rest, model: 'haiku', skills: [], tools: [...t.tools, 'Write'] }; });
    w.handled.splice(0);

    // The timeline: each call reaching the gate, each tool_use and tool_result in the stream, in arrival order.
    const timeline: string[] = [];
    const short = (id: string | undefined): string => (id ?? '?').slice(-6);
    const gateCheck = w.gate.check.bind(w.gate);
    w.gate.check = (ref, c, o) => { timeline.push(`gate ${c.tool.replace('mcp__fleet__', '')}#${short(o.callId)}`); return gateCheck(ref, c, o); };
    const push = w.worker.push.bind(w.worker);
    w.worker.push = (...es) => {
      for (const e of es) if (e.type === 'call' || e.type === 'result') timeline.push(`${e.type === 'call' ? 'use' : 'result'} ${e.tool.replace('mcp__fleet__', '')}#${short(e.callId)}`);
      return push(...es);
    };

    const liveHits = new Set<string>();
    const sample = setInterval(() => {
      for (const [pid, b] of procFiles('cmdline')) if (hasToken(b.toString('latin1'))) liveHits.add(pid);
    }, 500);
    const tick = ticker(w);
    const handle = await w.backend.launch(spec);
    try {
      await waitFor(() => handle.state() === 'ended', 'the attempt to end', 200_000);
    } finally {
      tick();
      clearInterval(sample);
    }
    assert.deepEqual([...liveHits], [], `the token was in /proc/{${[...liveHits].join(',')}}/cmdline while claude ran`);

    const isWrite = (tool: string): boolean => tool === 'Write';
    const check = w.gate.checks.find((c) => isWrite(c.call.tool) && (c.call.input as { file_path?: unknown }).file_path === file);
    const streamed = w.worker.find((e) => e.type === 'call' && isWrite(e.tool));
    const text = redact(w.worker.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('').slice(-600), secretForms(TOKEN));
    const finding = (s: string): string => { process.stdout.write(`PROBE G510: ${redact(s, secretForms(TOKEN))}\n`); return s; };
    // Step 2, observed: parallel hooks show as the verdict denied write-in-flight or the Write denied outcome-recorded.
    const rows = w.h.store.attempts.toolCalls(spec.attemptId);
    const rowsSeen = rows.map((r) => `${r.tool}#${short(r.call_id ?? undefined)}:${r.verdict}${r.rule !== null ? `/${r.rule}` : ''}`);
    const parallel = rows.some((r) => r.rule === 'claude.write-in-flight' || (r.tool === 'Write' && r.rule === 'claude.outcome-recorded'));
    const sameMessage = w.worker.some((e, i) => e.type === 'call' && isWrite(e.tool) && (e.input as { file_path?: unknown }).file_path === file2
      && [w.worker[i - 1], w.worker[i + 1]].some((n) => n?.type === 'call' && n.tool.endsWith('fleet_verdict')));
    finding(`order: ${!sameMessage ? 'inconclusive (the Write and fleet_verdict were not adjacent tool_uses)'
      : parallel ? 'the engine sent both hooks before the first tool_result (the freeze races are real)'
        : 'the engine serialised the message\'s calls (no freeze deny fired)'}; rows ${JSON.stringify(rowsSeen)}; timeline ${JSON.stringify(timeline)}`);

    // P1
    if (check === undefined) {
      assert.fail(finding(streamed !== undefined
        ? `the engine refused the Write before fleetd's hook (no hook_callback): add --add-dir <artifactDir> for types declaring Write. Model text: ${text}`
        : `inconclusive: the model never called Write (gate saw ${JSON.stringify(w.gate.checks.map((c) => c.call.tool))}). Model text: ${text}`));
    }
    assert.equal((check.call.input as { file_path?: unknown }).file_path, file, 'the Write named the probe file');
    // P2
    const row = w.h.store.attempts.toolCalls(spec.attemptId).find((r) => r.call_id === check.callId);
    assert.equal(row?.verdict, 'allow', `fleetd's hook did not allow the artifact-dir Write (3c's rule): ${JSON.stringify(row)}`);
    assert.equal(row?.rule ?? null, null);
    // P3
    const result = w.gate.results.find((r) => isWrite(r.r.tool));
    const written = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    if (result?.r.isError !== false || written !== PROBE_TEXT) {
      assert.fail(finding(`the engine did not write outside its cwd under dontAsk despite the hook's allow `
        + `(tool_result is_error: ${String(result?.r.isError)}, file: ${written === undefined ? 'absent' : JSON.stringify(written.slice(0, 80))}): `
        + `add --add-dir <artifactDir> for types declaring Write. Model text: ${text}`));
    }
    finding('the engine wrote outside its cwd under dontAsk with the hook\'s allow: no --add-dir needed');
    // P4
    assert.deepEqual(w.handled.filter((e) => e.kind === 'verdict').map((e) => (e as { decision: string }).decision), ['accept'],
      `the engine's events: ${JSON.stringify(w.handled.map((e) => e.kind))}`);
    for (const [i, l] of w.logs.entries()) assert.ok(!hasToken(`${l.msg} ${JSON.stringify(l.fields ?? {})}`), `log line ${i} (${l.level}) carries the token`);
    assert.ok(!w.stderr.some(hasToken), 'stderr carries the token');
    assert.ok(!w.worker.some((e) => hasToken(JSON.stringify(e))), 'a WorkerEvent carries the token');
    assert.ok(!hasToken(JSON.stringify(w.handled)), 'an engine event carries the token');
    assert.ok(!hasToken(storeDump(w.h)), 'a store row carries the token');
    for (const f of filesUnder(w.p.stateDir)) {
      if (f.endsWith('.gz')) continue;   // no evidence is captured here
      assert.ok(!hasToken(fs.readFileSync(f).toString('latin1')), `a file under the state dir carries the token: ${f}`);
    }
    assert.ok(!cliOutput.some(hasToken), '`fleet token set` printed the token');
    const hits = procFiles('cmdline').filter(([, b]) => hasToken(b.toString('latin1'))).map(([pid]) => pid);
    assert.deepEqual(hits, [], `the token is in /proc/{${hits.join(',')}}/cmdline`);
  }));
});
