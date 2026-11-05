// Step 2's exit run with a real judge (STEP-2-PLAN §3 Item 4 → 4l "live exit run"; G454; DESIGN §16 step 2). Claude
// wrote it; the orchestrator runs it. exit-run.int.test.ts's world (a spawned dev fleetd, real git, real pi in ESA's
// bwrap sandbox, FakeRouter's scripted test-writer) with judge-tests performed by the real ClaudeBackend: type
// `judge` on `--model haiku` with a prompt that accepts.
//
//   cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token PATH=/usr/bin:$PATH \
//     node --import tsx --test test/live/exit-run-anthropic.live.test.ts
//
// Inputs (environment), as anthropic.live.test.ts: FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (no default; the
// usual value is ~/.config/fleet/accounts/owner.token, the file O1 creates; fed to
// `fleet token set owner --config-dir <world config>` on stdin), FLEET_CLAUDE_BIN (default ~/.local/bin/claude).
// FLEET_KEEP_EXIT_RUN=1 keeps the world's root under /tmp after the run, and with it the config dir's
// accounts/owner.token: a 0600 copy of the token, to be removed by hand.
// Also exit-run-world.ts's preflight (pi installed, bwrap, getent). No llama-router: FakeRouter answers the local
// test-writer.
//
// DEVIATION from the plan's line ("FakeRouter's scripted test-writer, the hand-written fact sheet, and judge-tests
// performed by the real ClaudeBackend"): with a token on the pipeline's account, scheduler/loop.ts's #launchAnthropic
// (lines 558–589) sends every Anthropic-typed node to ClaudeBackend; the ScriptedBackend is reached only when the
// account has no token. So `facts` (the fact-gatherer, an Anthropic type) runs on the real engine as well. Here it is
// put on haiku with a test prompt that hands off at once, citing src/add.mjs lines 1–3 as the fact sheet (a
// producer's output is its fleet_handoff's citations when it writes no artifact, exchange/first-turn.ts). Proposed
// fix for the plan's intent: a per-type scripted override under --dev (e.g. <config>/scripted/<type>.json wins over a
// token), which is loop.ts's (4k's) to add.
//
// 3l (G598): the world is exit-run-world's `realConfig` with judge and fact-gatherer overridden to haiku (no effort, no
// skills) and their prompts replaced by the two below; every scripted type file is dropped (a kept one would win over
// the token under --dev since 3a, G511) and fable gets NO_FABLE. Each attempt is asserted to have run on the real
// engine (ranOnEngine: a ClaudeBackend session row).
//
// The run wants exactly one facts attempt and one judge-tests attempt: a Haiku stumble (a second attempt, a nudge that
// ends in a retry, a wrong tool) fails it, naming what the store holds.
//
// Failures are redacted: the helpers (pollUntil, cancelAndAssertClean, stopWorld) throw with fleetd's full stdout and
// stderr, so the body runs in claude-world.ts's redactingFailures, which cuts every form of the token from the
// message and stack (the token is known from the moment `fleet token set` stored it, before fleetd starts).
//
// Cost: two Haiku attempts (facts and judge-tests), each a few short turns: under $0.02.
//
// Asserted: facts done on 'anthropic' with model haiku (one attempt); one tests task with one attempt, done, on
// llama-router with Flash-Next (FakeRouter), whose end snapshot holds TEST_V1; one judge-tests attempt on 'anthropic',
// model haiku, done; the verdict `accept` (a verdict tool_calls row with decision accept and a rule, rounds.test 0);
// the gate commit on fleet/<root> with fleetd's trailers adding exactly test/sub.test.mjs; then cancel and cleanup
// (exit-run-world's cancelAndAssertClean, the Claude session config dirs under <state>/workers/<task>/ included)
// and SIGTERM (stopWorld); the token in none of fleetd's output, no file under the state dir and no /proc/*/cmdline.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { secretForms } from '../../src/anthropic/redact.ts';
import { checkClaudeVersion } from '../../src/anthropic/version.ts';
import { jobDirFor } from '../../src/esa/delegate-spec.ts';
import { killAll, waitExit } from '../daemon/fixtures/proc.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { FIX_MODEL, FLASH, IMPLEMENT_MODEL, TEST_FILE, TEST_V1, TEST_WRITER_MARK, lineCount } from '../helpers/stack-config.ts';
import { removeTree } from '../helpers/tmp.ts';
import { filesUnder, procFiles, redactingFailures } from '../integration/claude-world.ts';
import {
  assertGateCommit, attemptsOfNode, cancelAndAssertClean, createCard, gateCommit, git, preflight, q, snapshotsOf,
  NO_FABLE, ranOnEngine, startExitWorld, stopWorld, tasksOf, type ExitWorld,
} from '../integration/exit-run-world.ts';

const CLAUDE_BIN = process.env.FLEET_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');
const TOKEN_FILE = process.env.FLEET_LIVE_TOKEN_FILE ?? '';

async function skipReason(): Promise<string | false> {
  if (process.env.FLEET_LIVE_ANTHROPIC !== '1') return 'live exit run (Anthropic judge): set FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (usually ~/.config/fleet/accounts/owner.token) to run it against the real API';
  if (TOKEN_FILE === '') return 'live exit run (Anthropic judge): set FLEET_LIVE_TOKEN_FILE to a file holding the dev account\'s token, usually ~/.config/fleet/accounts/owner.token (the file O1 creates; it is fed to `fleet token set` on stdin)';
  try {
    if (!fs.statSync(TOKEN_FILE).isFile()) return `live exit run (Anthropic judge): FLEET_LIVE_TOKEN_FILE (${TOKEN_FILE}) is not a regular file`;
  } catch (e) {
    return `live exit run (Anthropic judge): FLEET_LIVE_TOKEN_FILE (${TOKEN_FILE}) cannot be read: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
  }
  const v = await checkClaudeVersion(CLAUDE_BIN);
  if (!v.ok) return `live exit run (Anthropic judge): ${CLAUDE_BIN}: ${v.reason} (set FLEET_CLAUDE_BIN)`;
  const pre = preflight();
  return pre === false ? false : `live exit run (Anthropic judge): ${pre}`;
}
const SKIP = await skipReason();
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

const JUDGE_PROMPT = [
  'You are the judge in an automated integration test of a tool harness. Do exactly this and nothing else:',
  'call the tool fleet_verdict with decision "accept", notes "live exit run: accepted", and citations [].',
  'Do not read files, do not call any other tool, and write no other text.',
  '',
].join('\n');
const FACTS_PROMPT = [
  'You are the fact-gatherer in an automated integration test of a tool harness. Do exactly this and nothing else:',
  'call the tool fleet_handoff with outcome "done", summary "The fact sheet: add() in src/add.mjs is the pattern.",',
  'and citations [{"header": "The fact sheet: add() is the pattern to follow", "citations": [{"path": "src/add.mjs",',
  '"lines": [[1, 3]], "note": "export function add(a, b) returns a + b"}]}].',
  'Do not read files, do not call any other tool, and write no other text.',
  '',
].join('\n');

/** The token, once the world's `fleet token set` stored it: every failure is redacted with it. */
let TOKEN = '';
let front: RouterFake | undefined;
let w: ExitWorld | undefined;
after(async () => {
  if (w && w.proc.child.exitCode === null && w.proc.child.signalCode === null) {
    w.proc.child.kill('SIGTERM');
    await waitExit(w.proc, 15_000).catch(() => undefined);
  }
  await killAll();
  await front?.stop();
  if (w && !process.env.FLEET_KEEP_EXIT_RUN) removeTree(w.root);   // the world's config dir, with its token copy
});

/** FakeRouter's test-writer: write TEST_V1, then hand off citing it (one round: the real judge accepts). */
function script(): (req: { body: any; allText: string }) => unknown {
  return (req) => {
    if (!req.allText.includes(TEST_WRITER_MARK)) return { text: 'not now', delayMs: 20_000 };
    const assistant = (req.body?.messages ?? []).filter((m: { role?: string }) => m.role === 'assistant').length;
    if (assistant === 0) return { tools: [{ name: 'write', arguments: { path: TEST_FILE, content: TEST_V1 } }] };
    return {
      tools: [{
        name: 'fleet_handoff',
        arguments: {
          outcome: 'done', summary: `Wrote ${TEST_FILE}; red until sub() exists.`,
          citations: [{ header: 'The tests for sub()', citations: [{ path: TEST_FILE, lines: [[1, lineCount(TEST_V1)]] }] }],
        },
      }],
    };
  };
}

describe('step 2 exit run with a real haiku judge-tests (FLEET_LIVE_ANTHROPIC=1)', { skip: SKIP }, () => {
  it('facts and judge-tests on haiku, tests on FakeRouter: accept, the gate commit, cancel', { timeout: 15 * 60_000 }, () => redactingFailures(() => TOKEN, async () => {
    front = new RouterFake();
    const key = randomBytes(16).toString('hex');
    front.router.apiKey = key;
    front.router.models = [FLASH, IMPLEMENT_MODEL, FIX_MODEL].map((id) => ({ id, context_length: 131_072 }));
    front.router.resident = FLASH;
    front.router.script = script() as typeof front.router.script;
    await front.start();
    w = await startExitWorld({
      routerUrl: front.url, key, pollMs: 500,
      anthropic: {
        claudeBin: fs.realpathSync(CLAUDE_BIN), tokenFile: TOKEN_FILE, onToken: (t) => { TOKEN = t; },
        // G598: since 3a a kept scripted/judge.json or fact-gatherer.json would win over the token under --dev (G511),
        // so realConfig drops them and puts only these two types on haiku with the test prompts.
        realConfig: {
          keepScripted: [], scriptedFiles: { 'fable.json': NO_FABLE },
          prompts: { 'judge.md': JUDGE_PROMPT, 'fact-gatherer.md': FACTS_PROMPT },
          agents: Object.fromEntries(['judge', 'fact-gatherer'].map((t) => [t, { model: 'haiku', effort: null, skills: [] }])),
        },
      },
    });
    const token = w.token;
    assert.ok(token !== undefined && token.length > 20, 'the world holds the token');
    const forms = secretForms(token);
    const hasToken = (s: string): boolean => forms.some((f) => s.includes(f));

    const { cardRoot, specRoot } = await createCard(w);
    const commit = await gateCommit(w, cardRoot, 10 * 60_000);

    const nodes = tasksOf(w, cardRoot);
    assert.deepEqual(nodes.filter((t) => t.node === 'facts').map((t) => t.state), ['done']);
    const fa = attemptsOfNode(w, cardRoot, 'facts');
    assert.deepEqual(fa.map((a) => [a.endpoint, a.model, a.state]), [['anthropic', 'haiku', 'done']], `facts ran on the real engine: ${JSON.stringify(fa)}`);
    assert.ok(ranOnEngine(w, fa[0]!.id), 'facts ran on the real engine (a session row), not scripted (G598)');
    const tests = nodes.filter((t) => t.node === 'tests');
    assert.equal(tests.length, 1, `one tests task (the judge accepted at once): ${JSON.stringify(nodes)}`);
    const ta = attemptsOfNode(w, cardRoot, 'tests');
    assert.deepEqual(ta.map((a) => [a.state, a.endpoint, a.model]), [['done', 'llama-router', FLASH]]);
    const judges = nodes.filter((t) => t.node === 'judge-tests');
    assert.equal(judges.length, 1, `one judge-tests task: ${JSON.stringify(nodes)}`);
    const ja = attemptsOfNode(w, cardRoot, 'judge-tests');
    assert.deepEqual(ja.map((a) => [a.endpoint, a.model, a.state]), [['anthropic', 'haiku', 'done']], `one judge-tests attempt: ${JSON.stringify(ja)}`);
    assert.ok(ranOnEngine(w, ja[0]!.id), 'judge-tests ran on the real engine (a session row), not scripted (G598)');
    const calls = q<{ tool: string; input: string; rule: string | null; verdict: string | null }>(w,
      'SELECT tool, input, rule, verdict FROM tool_calls WHERE attempt = ? ORDER BY id', ja[0]!.id);
    const verdictCalls = calls.filter((c) => c.tool.endsWith('fleet_verdict'));
    assert.equal(verdictCalls.length, 1, `one fleet_verdict call: ${JSON.stringify(calls)}`);
    assert.equal((JSON.parse(verdictCalls[0]!.input) as { decision?: string }).decision, 'accept');
    // 10a: a deny or an ask carries its rule id; a plain allow carries none (gate.ts).
    for (const c of calls) if (c.verdict !== 'allow') assert.ok(c.rule, `a ${c.verdict} row has no rule: ${JSON.stringify(c)}`);
    const rounds = JSON.parse(q<{ r: string }>(w, 'SELECT rounds AS r FROM pipelines WHERE root = ?', cardRoot)[0]!.r);
    assert.equal(rounds.test ?? 0, 0, 'no send-back');

    assertGateCommit(w, cardRoot, commit, judges[0]!.id);
    assert.equal(git(w.clone, 'show', `${commit}:${TEST_FILE}`) + '\n', TEST_V1, 'the gate holds the tests');
    assert.deepEqual(git(w.clone, 'diff', '--name-only', 'refs/heads/main', commit).split('\n'), [TEST_FILE], 'the gate adds the tests only');
    const snaps = snapshotsOf(w, ta[0]!.id);
    assert.ok(snaps.length >= 1 && git(w.clone, 'show', `${snaps.at(-1)!.ref}:${TEST_FILE}`) + '\n' === TEST_V1, JSON.stringify(snaps));

    // The Claude sessions' config dirs exist before the cancel and go with it.
    const claudeDirs = [...fa, ...ja].map((a) => path.join(w!.dirs.state, 'workers', String(a.task), String(a.n)));
    for (const d of claudeDirs) assert.ok(fs.existsSync(d), `the Claude session dir ${d} exists before the cancel`);
    const jobDirs = ta.map((a) => jobDirFor(path.join(w!.dirs.state, 'esa'), a.task, a.n));
    await cancelAndAssertClean(w, cardRoot, specRoot, [...jobDirs, ...claudeDirs]);
    const ev = path.join(w.dirs.state, 'tasks', String(ja[0]!.task), 'evidence');
    const evFiles = filesUnder(ev).map((f) => path.relative(ev, f));
    assert.ok(evFiles.some((f) => f.startsWith(path.join('claude', String(ja[0]!.n), '1') + path.sep) && f.endsWith('.jsonl.gz')),
      `G431: the judge's transcript is in its evidence: ${JSON.stringify(evFiles)}`);

    // The token sweep, before SIGTERM (fleetd still running) and after.
    for (const f of filesUnder(w.dirs.state)) {
      const raw = fs.readFileSync(f);
      let text = raw.toString('latin1');
      if (f.endsWith('.gz')) { try { text = zlib.gunzipSync(raw).toString('latin1'); } catch { /* not gzip */ } }
      assert.ok(!hasToken(text), `a file under the state dir carries the token: ${f}`);
    }
    assert.deepEqual(procFiles('cmdline').filter(([, b]) => hasToken(b.toString('latin1'))).map(([pid]) => pid), [], 'a /proc/*/cmdline holds the token');
    await stopWorld(w);
    assert.ok(!hasToken(`${w.proc.stdout()}${w.proc.stderr()}`), 'fleetd\'s output carries the token');
  }));
});
