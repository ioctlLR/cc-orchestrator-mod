// Sub-item 4l, live: the Anthropic half against the real engine and API (STEP-2-PLAN §3 Item 4 → 4l "live"; G431,
// G450, G454; DESIGN §7 Haiku calls, §11a; SPIKE §14). Claude wrote it; the orchestrator runs it (G454). Every model
// is `haiku` (cheap: three short calls in all).
//
//   cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token PATH=/usr/bin:$PATH \
//     node --import tsx --test test/live/anthropic.live.test.ts
//
// Inputs (environment):
//   FLEET_LIVE_ANTHROPIC=1   required; without it every test is skipped with the reason (npm test's glob matches this
//                            file, so it must skip cleanly).
//   FLEET_LIVE_TOKEN_FILE    required: a file holding the dev account's Anthropic token (`claude setup-token`); the
//                            usual value is ~/.config/fleet/accounts/owner.token, the file O1 creates. No default (the
//                            4l brief; G454 proposed that path as one): the test never names a file under
//                            ~/.config/fleet itself. The file is handed to
//                            `fleet token set owner --config-dir <temp>` as its stdin (never argv), which writes the
//                            temp config dir's accounts/owner.token (0600); the test reads only that temp copy, to
//                            sweep for it. The temp dir is removed after the run.
//   FLEET_CLAUDE_BIN         the real claude; default ~/.local/bin/claude. Its `--version` must pass G442's check.
//
// The world is test/integration/claude-world.ts: real store, engine, gate, EgressProxy (real DNS and dial; the
// allowlist is api.anthropic.com:443 only), ClaudeBackend on bwrap, the repo's mod/ bound read-only.
//
// Asserted:
//   L1 haiku(): one tool-less call answers "ok" (the system prompt asks for exactly that); ok: true means initialize
//      came back with hooks_applied and account.tokenSource === CLAUDE_CODE_OAUTH_TOKEN (haiku() fails 'config'
//      otherwise, G432); usage rows on `owner` in the store (4g's AnthropicMeter); the call's dir is gone; no down
//      state.
//   L2 a judge attempt (type judge with model haiku, no effort, no skills, a test prompt) in a real git checkout:
//      the model calls fleet_git_status, then fleet_verdict accept. Both reach gate.check with their full input
//      (4d's names); fleet_git_status ran inside the sandbox through the pinned mod bound read-only and returned no
//      error (G451's GIT_DIR route, and a read-only mod dir loads); the verdict reaches the engine; every tool_calls
//      row carries a rule; the first turn at priority `next` (G450) gave an ordinary run; one sessions row with the
//      engine's session id, ended; the egress box closed and no proxy refusal (A-S4: only the API host).
//   L3 evidence (G431, on a real run): captureEvidence for the card writes
//      tasks/<task>/evidence/claude/<n>/1/<slug>/<session>.jsonl.gz from <workers>/<task>/<n>/1/projects/**/*.jsonl,
//      byte-identical once gunzipped, and nothing else of the config dir.
//   Every failure's message and stack pass redact.ts with the token's forms before the reporter sees them
//   (claude-world.ts redactingFailures), and a log line is named by its index and level, never its text.
//   L4 the token sweep: while the judge's verdict is held by the gate, no readable host /proc/*/cmdline holds the
//      token, nor the line's bwrap's environ; after both runs, no file under the state dir (evidence gunzipped), no
//      log line, no stderr, no WorkerEvent (the stream's lines as fleetd keeps them), no engine event, no store row,
//      no `fleet token set` output and no /proc/*/cmdline.
//
//   3l L4 (STEP-3-PLAN §3 3l, L4; G485, G487, G489, G507): the Haiku chooser and a digest on the real engine, in their
//      own world. HaikuChooser (3i) with the real haiku(), its system head config.example's prompts/haiku.md (G489),
//      chooses between two candidates (implementer, fixer: the basic tree's types, each with a prompt file) for a
//      card's facts task: the answer is one of them AND came from a Haiku reply that named it (not the first-candidate
//      fallback: the recorded haiku() results hold an ok reply equal to the choice). Then Digester (3j), same head:
//      one live owner attachment, three handed-off tasks on the basic project, the quiet time passed, one tick(): the
//      prepared text for that key's tail is non-empty and within RENDER_CAP_BYTES (G526's cleaning applied by the
//      Digester; no wording asserted, G496). Usage rows on owner; the summed costUSD stand-in printed with them (G507);
//      no down state; the proxy refused nothing; the sweep.
//      Cost: two or three Haiku calls (one retry allowed on an invalid choice): under $0.01.
//
// Not covered: the "cancel" step of the plan's (3) (a direct captureEvidence stands in for cleanup's capture, which
// test/runners/cleanup.test.ts pins); G434's "an unnamed mod tool is refused rather than offered" and G467's wire-hook
// InputValidationError (a real model cannot be made to call an unoffered tool or send a bad input on demand).

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { haiku, type HaikuDeps, type HaikuResult } from '../../src/anthropic/haiku.ts';
import { HaikuChooser } from '../../src/ports/haiku-chooser.ts';
import { WakeRepo } from '../../src/store/wakes.ts';
import { Digester } from '../../src/wakes/digester.ts';
import { RENDER_CAP_BYTES } from '../../src/wakes/render.ts';
import { seedPipeline, seedTask } from '../helpers/store.ts';
import { cardAt, latest, PROJECT } from '../templates/harness-4d.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { AnthropicMeter } from '../../src/anthropic/usage.ts';
import { checkClaudeVersion } from '../../src/anthropic/version.ts';
import type { ClaudeMeter } from '../../src/anthropic/backend.ts';
import { MOD_DIR } from '../../src/daemon/args.ts';
import { captureEvidence } from '../../src/runners/evidence.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { waitFor } from '../anthropic/claude-rig.ts';
import { scaf } from '../helpers/git-repo.ts';
import { bwrapsNaming, claudeWorld, filesUnder, judgeSpec, procFiles, redactingFailures, storeDump, type ClaudeWorld } from '../integration/claude-world.ts';

const FLEET = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'fleet.ts');
const CLAUDE_BIN = process.env.FLEET_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');
const TOKEN_FILE = process.env.FLEET_LIVE_TOKEN_FILE ?? '';

async function skipReason(): Promise<string | false> {
  if (process.env.FLEET_LIVE_ANTHROPIC !== '1') return 'live Anthropic: set FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (usually ~/.config/fleet/accounts/owner.token) to run it against the real API';
  if (TOKEN_FILE === '') return 'live Anthropic: set FLEET_LIVE_TOKEN_FILE to a file holding the dev account\'s token, usually ~/.config/fleet/accounts/owner.token (the file O1 creates; it is fed to `fleet token set` on stdin)';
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

/** What every `fleet token set` run printed (swept for the token at the end). */
const cliOutput: string[] = [];
/** The token as the temp config dir holds it, read back for the sweep only. */
let TOKEN = '';

/** `fleet token set owner --config-dir <dir>` with FLEET_LIVE_TOKEN_FILE on stdin (G454). */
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
  const tf = path.join(configDir, 'accounts', 'owner.token');
  assert.equal(fs.statSync(tf).mode & 0o777, 0o600, 'owner.token is 0600');
  TOKEN = fs.readFileSync(tf, 'utf8').trim();
  assert.ok(TOKEN.length > 20, 'the token file holds a token');
}

const hasToken = (s: string): boolean => TOKEN !== '' && secretForms(TOKEN).some((f) => s.includes(f));

/** The meter: 4g's AnthropicMeter, with pacing held at 0 (the world's clock only fires 0 ms timers); `usd` sums the
 *  costUSD stand-in it was given (G507), `level` is the meter's (3l L4's chooser and digester read it). */
function meterOf(w: { h: ClaudeWorld['h'] }): ClaudeMeter & { canStart: AnthropicMeter['canStart']; level: AnthropicMeter['level']; usd: () => number } {
  const m = new AnthropicMeter({ store: w.h.store, config: () => w.h.cfg, clock: w.h.clock });
  let usd = 0;
  return {
    record: (a, u) => m.record(a, u), rate: (a, r) => m.rate(a, r), cost: (a, x) => { if (Number.isFinite(x)) usd += x; m.cost(a, x); },
    pacingMs: () => 0, canStart: (a) => m.canStart(a), level: (a) => m.level(a), usd: () => usd,
  };
}

/** Advances the world's FakeClock by 1 s every real second until the returned stop(), so the timers a real engine
 *  can need (G435's SIGTERM after EOF, G444's SIGKILL, HAIKU_TIMEOUT_MS) fire at about real speed while a process
 *  ends; the 0 ms pump alone never fires them. advance() is synchronous, so it coexists with the pump. */
function ticker(w: ClaudeWorld): () => void {
  const t = setInterval(() => { try { w.h.clock.advance(1000); } catch { /* surfaces in the test */ } }, 1000);
  return () => clearInterval(t);
}

const JUDGE_PROMPT = [
  'You are a judge in an automated integration test of a tool harness. Do exactly these two things, in order, and nothing else:',
  '1. Call the tool fleet_git_status with no arguments.',
  '2. Call the tool fleet_verdict with decision "accept", notes "live test: the status was read", and citations [].',
  'Do not read files, do not call any other tool, and write no other text.',
  '',
].join('\n');

const worlds: ClaudeWorld[] = [];
after(() => {
  // Each world's temp root (the temp config dir with its token copy included) is removed by claude-world's own after().
  worlds.splice(0);
});

/** The sweep shared by L1 and L4. */
function sweep(w: ClaudeWorld): void {
  for (const [i, l] of w.logs.entries()) assert.ok(!hasToken(`${l.msg} ${JSON.stringify(l.fields ?? {})}`), `log line ${i} (${l.level}) carries the token`);
  assert.ok(!w.stderr.some(hasToken), 'stderr carries the token');
  assert.ok(!w.worker.some((e) => hasToken(JSON.stringify(e))), 'a WorkerEvent carries the token');
  assert.ok(!hasToken(JSON.stringify(w.handled)), 'an engine event carries the token');
  assert.ok(!hasToken(storeDump(w.h)), 'a store row carries the token');
  for (const f of filesUnder(w.p.stateDir)) {
    const raw = fs.readFileSync(f);
    const text = f.endsWith('.gz') ? zlib.gunzipSync(raw).toString('latin1') : raw.toString('latin1');
    assert.ok(!hasToken(text), `a file under the state dir carries the token: ${f}`);
  }
  assert.ok(!cliOutput.some(hasToken), '`fleet token set` printed the token');
  const hits = procFiles('cmdline').filter(([, b]) => hasToken(b.toString('latin1'))).map(([pid]) => pid);
  assert.deepEqual(hits, [], `the token is in /proc/{${hits.join(',')}}/cmdline`);
}

describe('live Anthropic (FLEET_LIVE_ANTHROPIC=1): Haiku, a judge attempt, evidence, the token sweep', { skip: SKIP }, () => {
  it('L1: one Haiku one-shot answers ok; usage on owner', { timeout: 120_000 }, () => redactingFailures(() => TOKEN, async () => {
    const w = await claudeWorld({
      prefix: 'fleetd-live-h-', installToken: tokenSet, line: () => ({ claudeBin: fs.realpathSync(CLAUDE_BIN), modDir: MOD_DIR }),
      meter: (h) => meterOf({ h }),
    });
    worlds.push(w);
    const meter = w.meter as ReturnType<typeof meterOf>;
    const tick = ticker(w);
    const res = await haiku({
      paths: w.p, config: () => w.h.cfg, clock: w.h.clock, egress: w.egress, meter, claudeBin: w.claudeBin,
      down: (account, why) => { w.downs.push({ account, why }); },
      log: (level, msg, fields) => { w.logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
    }, {
      account: 'owner', purpose: 'summarize', system: 'You are part of an automated test. Reply with exactly the word: ok',
      user: 'Reply now.',
    }).finally(tick);
    assert.equal(res.ok, true, `haiku() failed: ${JSON.stringify(res)}`);
    if (res.ok) {
      assert.match(res.text.trim(), /\bok\b/i, `the answer: ${JSON.stringify(res.text)}`);
      assert.ok(res.usage.length >= 1, 'usage came back');
    }
    const rows = w.h.store.db.prepare('SELECT account, model FROM usage').all() as { account: string; model: string }[];
    assert.ok(rows.length >= 1 && rows.every((r) => r.account === 'owner'), `usage rows on owner: ${JSON.stringify(rows)}`);
    const haikuDir = path.join(w.p.workers, 'haiku');
    assert.deepEqual(fs.existsSync(haikuDir) ? fs.readdirSync(haikuDir) : [], [], 'the call\'s dir is removed');
    assert.deepEqual(w.downs, [], 'no down state');
    assert.deepEqual(w.refusals, [], 'the proxy refused nothing');
    sweep(w);
   }));

  it('L2–L4: a judge attempt on haiku: fleet_git_status, fleet_verdict accept; evidence; the sweep', { timeout: 240_000 }, () => redactingFailures(() => TOKEN, async () => {
    const w = await claudeWorld({
      prefix: 'fleetd-live-j-', installToken: tokenSet, line: () => ({ claudeBin: fs.realpathSync(CLAUDE_BIN), modDir: MOD_DIR }),
      worktree: (root) => {
        const r = scaf(path.join(root, 'wt'), { files: { 'src/a.ts': 'one\ntwo\nthree\n', 'README.md': 'live test\n' } });
        return { worktree: r.dir, gitDir: r.gitDir };
      },
      config: (configDir) => { fs.writeFileSync(path.join(configDir, 'prompts', 'judge.md'), JUDGE_PROMPT); },
      meter: (h) => meterOf({ h }),
    });
    worlds.push(w);
    const { cardRoot, spec } = await judgeSpec(w, 'Judge the tests for the card: call fleet_git_status, then fleet_verdict accept.',
      (t) => { const { effort: _e, ...rest } = t; return { ...rest, model: 'haiku', skills: [], git: true }; });
    const isVerdict = (tool: string): boolean => tool === 'mcp__fleet__fleet_verdict' || tool === 'fleet_verdict';
    const isStatus = (tool: string): boolean => tool === 'mcp__fleet__fleet_git_status' || tool === 'fleet_git_status';
    w.gate.holdNext((c) => isVerdict(c.tool));
    w.handled.splice(0);

    const handle = await w.backend.launch(spec);
    const boxSocket = path.join(w.p.egressRun, 'egress', `claude-${spec.attemptId}-1.sock`);

    // L4 (during): the verdict is held, so claude is alive and waiting on the hook answer.
    await waitFor(() => w.gate.held.length === 1 || handle.state() === 'ended', 'the fleet_verdict check (held)', 180_000);
    assert.equal(w.gate.held.length, 1, `the model never called fleet_verdict: ${JSON.stringify(w.gate.checks.map((c) => c.call.tool))}`);
    const bwraps = bwrapsNaming(w.claudeBin);
    assert.ok(bwraps.length >= 1, 'the line\'s bwrap is visible on the host');
    const live = procFiles('cmdline').filter(([, b]) => hasToken(b.toString('latin1'))).map(([pid]) => pid);
    assert.deepEqual(live, [], `L4: the token is in /proc/{${live.join(',')}}/cmdline while claude runs`);
    for (const [pid] of bwraps) {
      let env: Buffer;
      try { env = fs.readFileSync(`/proc/${pid}/environ`); } catch { continue; }
      assert.ok(!hasToken(env.toString('latin1')), `L4: /proc/${pid}/environ (bwrap) holds the token`);
    }
    const tick = ticker(w);
    try {
      w.gate.held[0]!.release();
      await waitFor(() => handle.state() === 'ended', 'the attempt to end', 120_000);
    } finally {
      tick();
    }

    // L2
    const tools = w.gate.checks.map((c) => c.call.tool);
    const si = tools.findIndex(isStatus);
    const vi = tools.findIndex(isVerdict);
    assert.ok(si >= 0, `fleet_git_status reached the gate: ${JSON.stringify(tools)}`);
    assert.ok(vi > si, `fleet_verdict came after it: ${JSON.stringify(tools)}`);
    const verdictIn = w.gate.checks[vi]!.call.input as Record<string, unknown>;
    assert.equal(verdictIn.decision, 'accept', `the verdict's full input: ${JSON.stringify(verdictIn)}`);
    assert.ok(typeof verdictIn.notes === 'string' && Array.isArray(verdictIn.citations), `the verdict's full input: ${JSON.stringify(verdictIn)}`);
    assert.ok(w.gate.checks[si]!.callId?.startsWith('toolu_'), 'the git call carries its tool_use id');
    const statusResult = w.gate.results.find((r) => isStatus(r.r.tool));
    assert.ok(statusResult, 'fleet_git_status got a tool_result');
    assert.equal(statusResult.r.isError, false, `fleet_git_status ran inside the sandbox without error: ${JSON.stringify(statusResult.r)}`);
    const verdicts = w.handled.filter((e) => e.kind === 'verdict') as Extract<EngineEvent, { kind: 'verdict' }>[];
    assert.deepEqual(verdicts.map((v) => v.decision), ['accept'], `the engine's events: ${JSON.stringify(w.handled.map((e) => e.kind))}`);
    const rows = w.h.store.attempts.toolCalls(spec.attemptId);
    assert.ok(rows.length >= 2, `tool_calls rows: ${JSON.stringify(rows)}`);
    // 10a: a deny or an ask carries its rule id; a plain allow carries none (gate.ts).
    for (const row of rows) {
      if (row.verdict === 'allow') assert.equal(row.rule, null, `an allow row carries a rule: ${JSON.stringify(row)}`);
      else assert.ok(typeof row.rule === 'string' && row.rule !== '', `a ${row.verdict} row has no rule: ${JSON.stringify(row)}`);
    }
    assert.deepEqual(w.downs, [], 'no down state');
    assert.deepEqual(w.refusals, [], 'L2: the proxy refused nothing (A-S4)');
    await waitFor(() => !w.backend.live().includes(handle), 'the handle to leave live()');
    const sessions = w.h.store.attempts.sessions(spec.attemptId);
    assert.equal(sessions.length, 1);
    const sessionId = sessions[0]!.engine_session_id;
    assert.ok(sessionId, 'the engine\'s session id was recorded');
    await waitFor(() => w.h.store.attempts.sessions(spec.attemptId)[0]!.ended_at !== null, 'the session row to end', 30_000);
    await waitFor(() => !fs.existsSync(boxSocket), 'the egress box to close', 30_000);
    assert.deepEqual(bwrapsNaming(w.claudeBin).map(([pid]) => pid), [], 'no bwrap of the line is left');

    // L3
    const configDir = path.join(w.p.workers, String(spec.task.id), String(spec.attemptN), '1');
    const sources = filesUnder(path.join(configDir, 'projects')).filter((f) => f.endsWith('.jsonl'));
    assert.ok(sources.some((f) => path.basename(f) === `${sessionId}.jsonl`), `G431: the engine's transcript is <config>/projects/**/<session>.jsonl: ${JSON.stringify(sources)}`);
    await captureEvidence({ paths: w.p, store: w.h.store, config: () => w.h.cfg }, cardRoot, undefined);
    const ev = path.join(w.p.tasks, String(spec.task.id), 'evidence');
    const got = filesUnder(ev).map((f) => path.relative(ev, f)).sort();
    // 3a (2b8be51) also captures the session's prompt file, <n>/<seq>.prompt.md.gz, beside its transcripts.
    const want = [
      ...sources.map((f) => path.join('claude', String(spec.attemptN), '1', `${path.relative(path.join(configDir, 'projects'), f)}.gz`)),
      path.join('claude', String(spec.attemptN), '1.prompt.md.gz'),
    ].sort();
    assert.deepEqual(got.filter((f) => f !== 'manifest.json'), want, 'L3: exactly the transcripts and the prompt file, at G431\'s layout');
    for (const f of sources) {
      const rel = path.join('claude', String(spec.attemptN), '1', `${path.relative(path.join(configDir, 'projects'), f)}.gz`);
      assert.deepEqual(zlib.gunzipSync(fs.readFileSync(path.join(ev, rel))), fs.readFileSync(f), `L3: ${rel} is byte-identical`);
    }

    // L4 (after)
    sweep(w);
   }));

  it('3l L4: the Haiku chooser names one of two candidates; a digest over a few changes', { timeout: 180_000 }, () => redactingFailures(() => TOKEN, async () => {
    const w = await claudeWorld({
      prefix: 'fleetd-live-c-', installToken: tokenSet, line: () => ({ claudeBin: fs.realpathSync(CLAUDE_BIN), modDir: MOD_DIR }),
      meter: (h) => meterOf({ h }),
    });
    worlds.push(w);
    const meter = w.meter as ReturnType<typeof meterOf>;
    const deps: HaikuDeps = {
      paths: w.p, config: () => w.h.cfg, clock: w.h.clock, egress: w.egress, meter, claudeBin: w.claudeBin,
      down: (account, why) => { w.downs.push({ account, why }); },
      log: (level, msg, fields) => { w.logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
    };
    const results: HaikuResult[] = [];
    const call: typeof haiku = async (d, i) => { const r = await haiku(d, i); results.push(r); return r; };
    const head = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', 'config.example', 'prompts', 'haiku.md'), 'utf8').trim();
    const systemHead = (): string => head;
    const tick = ticker(w);
    try {
      // The chooser (3i).
      const cardRoot = await cardAt(w.h, 'facts');
      const task = latest(w.h.store, cardRoot, 'facts');
      const candidates = ['implementer', 'fixer'];
      for (const c of candidates) assert.ok(w.h.cfg.agents.get(c)?.system_prompt_file, `the basic tree has ${c} with a prompt file`);
      const chooser = new HaikuChooser({ call, deps, config: () => w.h.cfg, store: w.h.store, meter, systemHead, configDir: w.p.configDir });
      const chosen = await chooser.chooseType(candidates, task);
      assert.ok(candidates.includes(chosen), `the choice: ${JSON.stringify(chosen)}`);
      assert.ok(results.length >= 1 && results.length <= 2, `one call, or two with the retry: ${results.length}`);
      assert.ok(results.some((r) => r.ok && r.text.trim() === chosen),
        `Haiku named the choice itself (not the fallback): ${JSON.stringify(results.map((r) => (r.ok ? r.text : r.error)))}`);

      // A digest (3j).
      const n = results.length;
      w.h.store.attachments.attach({ session_id: 'live-digest', cwd: '/w', project: PROJECT, account: 'owner', protocol: 1, peer_uid: process.getuid!(), peer_pid: process.pid });
      for (const summary of ['Added sub() to src/add.mjs.', 'Wrote tests for sub().', 'The tests pass.']) {
        const t = seedTask(w.h.store, seedPipeline(w.h.store, { account: 'owner', project: PROJECT }), { node: 'implement', state: 'running' });
        w.h.store.tasks.update(t, { handoff: { outcome: 'done', summary, citations: [] } });
        w.h.store.tasks.setState(t, 'done');
      }
      const changes = new WakeRepo(w.h.store).pendingChanges('owner').filter((c) => c.project === PROJECT);
      assert.ok(changes.length >= 3, `pending changes on ${PROJECT}: ${changes.length}`);
      w.h.clock.advance(w.h.cfg.policy.haiku.digest_quiet_ms);
      const digester = new Digester({ store: w.h.store, call, deps, config: () => w.h.cfg, clock: w.h.clock, meter, systemHead });
      await digester.tick();
      assert.equal(results.length, n + 1, 'one digest call');
      const tail = new WakeRepo(w.h.store).pendingChanges('owner').filter((c) => c.project === PROJECT).at(-1)!.event;
      const got = digester.take('owner', PROJECT, tail);
      assert.ok(got !== undefined && got.text.length > 0, `a prepared digest: ${JSON.stringify(results.at(-1))}`);
      assert.ok(Buffer.byteLength(got.text) <= RENDER_CAP_BYTES, 'within the cap');
    } finally {
      tick();
    }
    const rows = w.h.store.db.prepare('SELECT account, model, span_s, input, output, cache_read, cache_write, weighted FROM usage').all() as { account: string }[];
    assert.ok(rows.length >= 1 && rows.every((r) => r.account === 'owner'), `usage rows on owner: ${JSON.stringify(rows)}`);
    process.stdout.write(`USAGE 3l-L4 costUSD=${meter.usd().toFixed(4)} ${JSON.stringify(rows)}\n`);
    assert.deepEqual(w.downs, [], 'no down state');
    assert.deepEqual(w.refusals, [], 'the proxy refused nothing');
    sweep(w);
  }));
});
