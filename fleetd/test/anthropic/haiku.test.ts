// Sub-item 4i: the Haiku one-shot (src/anthropic/haiku.ts; STEP-2-PLAN §2.8 4i, §3 Item 4 → 4i; DESIGN §7 Haiku
// calls, §11a; SPIKE §14 items 1, 3, 5; G432, G436, G441, G449, G461, G464, G466, G467).
// The world is test/anthropic/claude-rig.ts's rig() (real store, paths, 4f's token file, the FakeClock and its pump,
// FakeEgress, SpyMeter, the log and stderr capture, tokenSweep), with its ClaudeBackend unused: haiku() gets its own
// spawn, which decodes the line with 4c's translateLine, captures the prompt file, the cwd's listing and the config
// dir at spawn time, and runs 4c's fake `claude` with no bwrap. The scenario is picked by the prompt file's text
// when the test maps one (concurrent calls), else from a queue.
//
// Seam (src/anthropic/haiku.ts): haiku(deps: HaikuDeps { paths, config, clock, egress: Pick<EgressProxy, 'open'>,
// meter: HaikuMeter (record, rate, cost, canStart), claudeBin, down, spawn?, log?, home?, newId? },
// { account, purpose, system, user, timeoutMs? }) → HaikuResult.
//
// Rules pinned here:
// H1  The line (G449): DESIGN §11a's, minus `--plugin-dir` and `pluginConfigs`, exactly: claudeBin, -p,
//     --setting-sources "", --model <the `haiku` type's model, else "haiku">, --system-prompt-file <file>,
//     --tools "", --permission-mode dontAsk, --max-turns 1, --strict-mcp-config, --settings
//     {attribution:false,totalTokensReminder:"off"}, the stream-json flags; never --bare, --resume,
//     --dangerously-skip-permissions, --debug-file, --plugin-dir, --mcp-config; `--effort <e>` after --verbose (as
//     buildLine places it) exactly when the type declares an effort.
// H2  The env: exactly CLAUDE_CONFIG_DIR, §11a's six switches ("1"), HOME, PATH (/usr/bin:/bin), LANG, TERM (dumb),
//     netLine's four proxy vars, and the token as the one secret (CLAUDE_CODE_OAUTH_TOKEN) in the fd-3 payload; no
//     GIT_DIR or GIT_WORK_TREE, no ANTHROPIC_*, no NO_PROXY; the token on no argv.
// H3  The call's dir (G441): `<workers>/haiku/<newId()>/` holds the config dir (bound writable, empty at spawn), the
//     prompt file (outside the config dir, bound read-only, holding `system` exactly) and the cwd (an empty dir,
//     bound read-only, outside the config dir); no worktree, git dir or mod dir is bound; fleetd's config dir and
//     socket dir are tmpfs-masked. The egress box is `haiku-<id>`, allowing only api.anthropic.com:443.
// H4  The protocol: `initialize` first (PreToolUse, matcher '*', callback 'fleet-pre', timeout 2147483), then `user`
//     as the one turn at priority 'next'; every hook_callback is answered deny (no gate exists; the line offers no
//     tool, so a callback is a fault, logged at warn; the model's follow-up request then ends error_max_turns, H9); stdin is closed
//     after the `result`.
// H5  Success: `{ ok: true, text, usage }`, text = the `result` frame's `result` (not the assistant text), usage =
//     the result fact's per-model usage (model claude-haiku-5-5). haiku() resolves only once the process has exited,
//     the egress box is closed and the call's dir (with the engine's transcript) is removed.
// H6  The meter: every usage fact → record(account, usage) once per message; every rate_limit_event → rate(account,
//     rate); the turn's cost → cost(account, usd) once (4b's costUsd; G464: the cumulative total equals the turn's
//     on a one-turn session). canStart(account) is asked exactly once, after the token is read and before anything
//     is opened. The call's `purpose` appears in a log line.
// H7  Refusals before spawn, nothing opened, spawned or written (no egress box, no call dir): no token file or a
//     refused one → 'no-token' naming `fleet token set <account>`, canStart never asked; canStart refused →
//     'refused' with its reason and `until`.
// H8  G432: initialize answering hooks_applied false, a tokenSource other than CLAUDE_CODE_OAUTH_TOKEN, or an
//     apiProvider other than firstParty → 'config', down(account, { kind: 'config' }), the process killed, no turn
//     written; no initialize answer within 30 s → 'harness'.
// H9  G436's map, from is_error and the facts before it: api_retry frames then a <synthetic> server_error → 'outage',
//     down 'api'; text naming authentication (401, OAuth) → 'auth', down 'auth'; a rate_limit_event `rejected` →
//     'rate', down { kind: 'rate', until: resetsAt × 1000 }, `until` on the result too (G460: with no top-level
//     resetsAt, the latest window's; with none anywhere, the end of the account's longest local window on deps.clock);
//     an exit with no result, a
//     spawn that throws, or an egress box that will not open → 'harness'; any other is_error result → 'harness'.
//     canStart is asked exactly once on each of these paths.
// H10 The timeout: SIGTERM at `timeoutMs` (default 60 s) after the spawn, on deps.clock; SIGKILL 5 s later if the
//     process lingers; → 'timeout'. A process that has given its result but lingers after stdin EOF is killed by
//     the same bound and the call keeps its result.
// H11 A call is not an attempt: no store row changes (no attempts, sessions, tool_calls or usage rows written by
//     the call; the meter is the only sink), no engine event, no WorkerEvent.
// H12 Cleanup: after every ending above (refusals included), every timer the call set on deps.clock is cleared, every
//     spawned child is gone, `<workers>/haiku/` holds nothing of the call, and the transcript the fake
//     wrote under its config dir is gone.
// H13 Concurrent calls are independent: their own ids, dirs, egress boxes, turns, answers, usage and cost.
// H14 No token anywhere (tokenSweep and the returned result): a leak in a text block, a raw stdout line and stderr,
//     and a crash after a stderr leak, are cut from the result, every reason, the logs and stderr.
// H15 haiku() never rejects (every case above resolves).
//
// Gaps (proposed defaults, taken here):
// - launch.ts's buildLine cannot build this line as committed (it always adds --plugin-dir, pluginConfigs and the
//   mod bind, and takes G441's attempt paths from a LaunchSpec); STEP-2-PLAN §4's "4i uses only buildLine" is stale.
//   Proposed: extend buildLine with a Haiku mode (no plugin, explicit configDir/promptFile/cwd) rather than a second
//   builder. These tests pin the line the fake receives, not the builder.
// - The prompt file holds `system` exactly; the `haiku` type's own system_prompt_file is not prepended (the caller
//   assembles the whole input, DESIGN §7). Only the type's `model` is used.
// - HaikuResult.error gains 'no-token', 'refused' (with `until`) and 'config' beside §2.8's five.
// - The deny-all hook answers at once (no pacing), with HAIKU_DENY.
// - 'no-token' covers both a missing and a refused token file (4h splits them as no-token/token-file).
// - Egress box id `haiku-<id>`; `purpose` reaches only the log.
// - haiku() resolves after the process is gone and the dir removed (not at the result frame).
// - An `error_max_turns` result → 'harness' (no down): on --max-turns 1 it comes when the model tries a tool (the
//   deny is its first request's answer, the follow-up its second), which the fake reproduces.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentType } from '../../src/config/types.ts';
import type { AccountName } from '../../src/domain.ts';
import { haiku, HAIKU_TIMEOUT_MS, HAIKU_KILL_AFTER_MS, type HaikuDeps, type HaikuInput, type HaikuMeter, type HaikuResult, type HaikuSpawn } from '../../src/anthropic/haiku.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { DISABLE_VARS, LINE_PATH } from '../../src/anthropic/launch.ts';
import {
  FAKE_TOKEN, LINE_ARGS, LINE_ENV, fakeClaudeSpawn, readReport, sha256, translateLine, writeScenario, type Report, type Scenario,
} from '../helpers/fake-claude.ts';
import { SpyMeter, advance, rig, sleep, storeDump, tokenSweep, waitFor, waitReport, type Rig } from './claude-rig.ts';

// ---- the world ---------------------------------------------------------------------------------------------

class HaikuSpy extends SpyMeter implements HaikuMeter {
  answer: { ok: true } | { ok: false; reason: string; until?: number } = { ok: true };
  readonly starts: AccountName[] = [];
  canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number } {
    this.starts.push(account);
    return this.answer;
  }
}

interface Call {
  argv: string[]; payload: Buffer; command: string[]; env: Record<string, string>; secretKeys: string[]; cwd: string;
  spawnCwd: string; promptFile: string; promptText: string; cwdListing: string[]; configDir: string; configListing: string[];
  reportPath: string; scenario: Scenario;
}

interface World {
  r: Rig; meter: HaikuSpy; deps: HaikuDeps; calls: Call[];
  /** Scenarios for the next spawns, in order; empty → a plain "ok". */
  queue: Scenario[];
  /** Scenario by the prompt file's text (wins over the queue). */
  byPrompt: Map<string, Scenario>;
  /** The next spawn throws this. */
  spawnThrow: Error | undefined;
  haikuDir: string;
  /** FakeClock.pending before the first haiku() of the test (H12: every timer is cleared). */
  pendingBefore: number | undefined;
}

/** The base expectations every Haiku scenario carries: the fake exits 2 on a line that misses them. */
function haikuExpect(model = 'haiku'): NonNullable<Scenario['expect']> {
  return {
    args: [...LINE_ARGS, ['--tools', ''], ['--max-turns', '1'], ['--model', model]],
    forbid: ['--bare', '--dangerously-skip-permissions', '--resume', '--debug-file', '--plugin-dir', '--mcp-config'],
    env: LINE_ENV,
    envAbsent: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'NO_PROXY', 'no_proxy', 'GIT_DIR', 'GIT_WORK_TREE'],
  };
}
const hs = (s: Scenario = {}, model?: string): Scenario => ({ tokenSha256: sha256(FAKE_TOKEN), expect: haikuExpect(model), ...s });

const flagAfter = (cmd: string[], f: string): string | undefined => { const i = cmd.indexOf(f); return i >= 0 ? cmd[i + 1] : undefined; };

let w: World | undefined;
afterEach(async () => { await w?.r.close(); w = undefined; });

function world(o: { token?: false; mode?: number; newId?: false } = {}): World {
  const r = rig(o);
  const meter = new HaikuSpy();
  const calls: Call[] = [];
  let n = 0;
  let id = 0;
  const ww = { r, meter, calls, queue: [] as Scenario[], byPrompt: new Map<string, Scenario>(), spawnThrow: undefined as Error | undefined,
    haikuDir: path.join(r.p.workers, 'haiku'), pendingBefore: undefined as number | undefined } as Omit<World, 'deps'> as World;
  const spawn: HaikuSpawn = (argv, payload, so) => {
    if (ww.spawnThrow !== undefined) { const e = ww.spawnThrow; ww.spawnThrow = undefined; throw e; }
    const t = translateLine(argv, payload);
    const promptFile = flagAfter(t.command, '--system-prompt-file') ?? '';
    let promptText = '';
    try { promptText = fs.readFileSync(promptFile, 'utf8'); } catch { /* asserted by the tests */ }
    const ls = (d: string): string[] => { try { return fs.readdirSync(d); } catch { return ['<missing>']; } };
    const configDir = t.env.CLAUDE_CONFIG_DIR ?? '';
    const sc = ww.byPrompt.get(promptText) ?? ww.queue.shift() ?? hs();
    const files = writeScenario(r.dirs.scratch, sc, `haiku-fake-${++n}`);
    const child = fakeClaudeSpawn(files.scenarioPath)(argv, payload, so);
    calls.push({ argv: [...argv], payload, command: t.command, env: t.env, secretKeys: t.secretKeys, cwd: t.cwd, spawnCwd: so.cwd,
      promptFile, promptText, cwdListing: ls(t.cwd), configDir, configListing: ls(configDir), reportPath: files.reportPath, scenario: sc });
    r.spawned.push({ argv: [...argv], payloadKeys: t.secretKeys, cwd: so.cwd, scenario: sc, reportPath: files.reportPath, child });
    return child;
  };
  ww.deps = {
    paths: r.p, config: () => r.h.cfg, clock: r.h.clock, egress: r.egress, meter, claudeBin: r.claudeBin,
    down: (account, why) => { r.downs.push({ account, why: { ...why } }); },
    spawn, home: r.home,
    log: (level, msg, fields) => { r.logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
    ...(o.newId === false ? {} : { newId: () => `call-${++id}` }),
  };
  w = ww;
  return ww;
}

const INPUT: HaikuInput = { account: 'owner', purpose: 'digest', system: 'You write digests.\n\nState changes: none.', user: 'Write the digest.' };

/** haiku(), failing the test (not hanging it) if it rejects or takes longer than `ms` of real time. */
async function call(ww: World, over: Partial<HaikuInput> = {}, ms = 10_000): Promise<HaikuResult> {
  let timer: NodeJS.Timeout | undefined;
  ww.pendingBefore ??= ww.r.h.clock.pending;
  const p = haiku(ww.deps, { ...INPUT, ...over }).then((v) => v, (e: unknown) => {
    assert.fail(`haiku() rejected: ${e instanceof Error ? e.message : String(e)}`);
  });
  const t = new Promise<never>((_res, rej) => { timer = setTimeout(() => rej(new Error(`haiku() did not resolve in ${ms} ms`)), ms); });
  try { return await Promise.race([p, t]); } finally { clearTimeout(timer); }
}

/** Starts a call without awaiting it; `settled` tracks it. */
function start(ww: World, over: Partial<HaikuInput> = {}): { p: Promise<HaikuResult>; settled: () => boolean } {
  let done = false;
  ww.pendingBefore ??= ww.r.h.clock.pending;
  const p = haiku(ww.deps, { ...INPUT, ...over }).then((v) => { done = true; return v; }, (e: unknown) => {
    done = true;
    return { ok: false, error: 'harness', reason: `REJECTED: ${e instanceof Error ? e.message : String(e)}` } as HaikuResult;
  });
  return { p, settled: () => done };
}

const rep = (ww: World, i = -1): Report => { const c = ww.calls.at(i); assert.ok(c, 'a spawn happened'); return readReport(c.reportPath); };
const notRejected = (res: HaikuResult): void => { if (!res.ok) assert.ok(!res.reason.startsWith('REJECTED'), res.reason); };

/** H5, H12: the box is closed, the call's dir and the transcript are gone. */
function cleanedUp(ww: World, i = -1): void {
  const c = ww.calls.at(i);
  if (c !== undefined) {
    const id = path.relative(ww.haikuDir, c.configDir).split(path.sep)[0]!;
    assert.ok(ww.r.egress.closed.includes(`haiku-${id}`), `the egress box haiku-${id} is closed`);
    assert.equal(fs.existsSync(c.configDir), false, 'the config dir is removed');
    assert.equal(fs.existsSync(c.promptFile), false, 'the prompt file is removed');
    assert.equal(fs.existsSync(c.cwd), false, 'the cwd is removed');
    const t = readReport(c.reportPath).transcript;
    if (t !== null) assert.equal(fs.existsSync(t), false, 'the transcript is removed');
    assert.equal(fs.existsSync(path.join(ww.haikuDir, id)), false, 'the call dir is removed');
  }
  const left = fs.existsSync(ww.haikuDir) ? fs.readdirSync(ww.haikuDir) : [];
  assert.deepEqual(left, [], `<workers>/haiku/ is empty: ${left.join(', ')}`);
  for (const o of ww.r.egress.opened) assert.ok(ww.r.egress.closed.includes(o.id), `egress box ${o.id} closed`);
  for (const sp of ww.r.spawned) assert.ok(sp.child.exitCode !== null || sp.child.signalCode !== null, 'every spawned child is gone');
  timersBack(ww);
}

/** H12: the clock's pending timers are back to their count before the call (no timeout, kill or initialize timer left). */
function timersBack(ww: World): void {
  assert.ok(ww.pendingBefore !== undefined, 'a call was made');
  assert.equal(ww.r.h.clock.pending, ww.pendingBefore, 'every timer of the call is cleared');
}

/** Nothing opened, spawned or written. */
function nothingRan(ww: World): void {
  assert.equal(ww.r.egress.opened.length, 0, 'no egress box');
  assert.equal(ww.calls.length, 0, 'no spawn');
  assert.equal(fs.existsSync(ww.haikuDir) ? fs.readdirSync(ww.haikuDir).length : 0, 0, 'no call dir');
  timersBack(ww);
}

function bindsOf(argv: string[]): { flag: string; src: string; dest: string }[] {
  const out: { flag: string; src: string; dest: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--new-session') break;
    if (['--ro-bind', '--bind', '--ro-bind-try', '--bind-try'].includes(argv[i]!)) {
      out.push({ flag: argv[i]!, src: argv[i + 1]!, dest: argv[i + 2]! });
      i += 2;
    }
  }
  return out;
}
const roDests = (argv: string[]) => bindsOf(argv).filter((b) => b.flag.startsWith('--ro-bind')).map((b) => b.dest);
const rwDests = (argv: string[]) => bindsOf(argv).filter((b) => !b.flag.startsWith('--ro-bind')).map((b) => b.dest);
function tmpfsOf(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--new-session') break;
    if (argv[i] === '--tmpfs') out.push(argv[i + 1]!);
  }
  return out;
}
const within = (p: string, root: string): boolean => p === root || p.startsWith(root + path.sep);
const noToken = (s: string): boolean => !secretForms(FAKE_TOKEN).some((f) => s.includes(f));

// ---- H1–H4: the line and the protocol --------------------------------------------------------------------------

describe('haiku: the line (H1–H3)', () => {
  it('H1: exactly §11a minus --plugin-dir and pluginConfigs, with --tools "" and --max-turns 1', async () => {
    const ww = world();
    const res = await call(ww);
    assert.equal(ww.calls.length, 1);
    const c = ww.calls[0]!;
    const settingsAt = c.command.indexOf('--settings');
    assert.ok(settingsAt > 0, '--settings is given');
    assert.deepEqual(JSON.parse(c.command[settingsAt + 1]!), { attribution: false, totalTokensReminder: 'off' }, 'no pluginConfigs');
    const shown = c.command.map((a, i) => (i === settingsAt + 1 ? '<settings>' : a));
    assert.deepEqual(shown, [
      ww.r.claudeBin, '-p', '--setting-sources', '', '--model', 'haiku', '--system-prompt-file', c.promptFile, '--tools', '',
      '--permission-mode', 'dontAsk', '--max-turns', '1', '--strict-mcp-config', '--settings', '<settings>',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    ]);
    const report = rep(ww);
    assert.deepEqual(report.argvErrors, [], 'the fake found the line as expected');
    assert.deepEqual(report.envErrors, []);
    assert.equal(report.flags.tools, '');
    assert.equal(report.flags.maxTurns, 1);
    assert.equal(report.flags.pluginDir, undefined);
    assert.equal(res.ok, true, JSON.stringify(res));
    tokenSweep(ww.r);
  });

  it("H1: --model is the `haiku` type's model, and \"haiku\" when the config has no such type", async () => {
    const ww = world();
    const agents = ww.r.h.cfg.agents as Map<string, AgentType>;
    const t = agents.get('haiku');
    assert.ok(t, 'the basic tree has a haiku type');
    agents.set('haiku', { ...t, model: 'claude-haiku-5-5' });
    ww.queue.push(hs({}, 'claude-haiku-5-5'));
    const a = await call(ww);
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(flagAfter(ww.calls[0]!.command, '--model'), 'claude-haiku-5-5');
    agents.delete('haiku');
    const b = await call(ww);
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(flagAfter(ww.calls[1]!.command, '--model'), 'haiku');
    assert.ok(!ww.calls[1]!.command.includes('--effort'), 'no --effort when the type declares none');
    // §11a: --effort when the type declares it, placed as buildLine places it (after the stream-json flags).
    agents.set('haiku', { ...t, effort: 'low' });
    const c3 = await call(ww);
    assert.equal(c3.ok, true, JSON.stringify(c3));
    const cmd = ww.calls[2]!.command;
    assert.deepEqual(cmd.slice(cmd.indexOf('--verbose')), ['--verbose', '--effort', 'low']);
    tokenSweep(ww.r);
  });

  it('H2: the env from scratch, the token only in the fd-3 payload, no git env', async () => {
    const ww = world();
    const prev = { k: process.env.ANTHROPIC_API_KEY, g: process.env.GIT_DIR };
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api-from-fleetd-env';
    process.env.GIT_DIR = '/nowhere/.git';
    try {
      const res = await call(ww);
      assert.equal(res.ok, true, JSON.stringify(res));
    } finally {
      if (prev.k === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev.k;
      if (prev.g === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prev.g;
    }
    const c = ww.calls[0]!;
    assert.deepEqual(c.secretKeys, ['CLAUDE_CODE_OAUTH_TOKEN']);
    assert.deepEqual(c.payload.toString('utf8'), `--setenv\0CLAUDE_CODE_OAUTH_TOKEN\0${FAKE_TOKEN}\0`);
    assert.deepEqual(Object.keys(c.env).sort(), [
      'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', ...DISABLE_VARS, 'HOME', 'PATH', 'LANG', 'TERM',
      'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
    ].sort());
    for (const k of DISABLE_VARS) assert.equal(c.env[k], '1', k);
    assert.equal(c.env.PATH, LINE_PATH);
    assert.equal(c.env.TERM, 'dumb');
    assert.equal(c.env.HOME, ww.r.home);
    assert.ok(c.argv.every(noToken), 'the token is on no bwrap argument');
    const report = rep(ww);
    assert.equal(report.token.matches, true);
    assert.equal(report.argvHasToken, false);
    assert.ok(!report.envKeys.includes('GIT_DIR') && !report.envKeys.includes('GIT_WORK_TREE') && !report.envKeys.includes('ANTHROPIC_API_KEY'));
    tokenSweep(ww.r);
  });

  it('H3: the call dir under <workers>/haiku/<id>/: config dir rw and empty, prompt file ro holding `system`, an empty ro cwd', async () => {
    const ww = world();
    const res = await call(ww, { system: 'ASSEMBLED INPUT: stable first, then the changes.' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const c = ww.calls[0]!;
    const callDir = path.join(ww.haikuDir, 'call-1');
    for (const [what, p] of [['config dir', c.configDir], ['prompt file', c.promptFile], ['cwd', c.cwd]] as const) {
      assert.ok(path.isAbsolute(p) && within(p, callDir) && p !== callDir, `the ${what} ${p} is inside ${callDir}`);
    }
    assert.equal(c.promptText, 'ASSEMBLED INPUT: stable first, then the changes.', 'the prompt file holds `system` exactly');
    assert.ok(!within(c.promptFile, c.configDir), 'the prompt file is outside the writable config dir');
    assert.ok(!within(c.cwd, c.configDir) && !within(c.configDir, c.cwd), 'the cwd and the config dir are apart');
    assert.equal(c.cwd, c.spawnCwd);
    assert.deepEqual(c.cwdListing, [], 'the cwd is empty at spawn');
    assert.deepEqual(c.configListing, [], 'the config dir is empty at spawn');
    const ro = roDests(c.argv);
    const rw = rwDests(c.argv);
    assert.ok(ro.includes(c.cwd), 'the cwd is bound read-only');
    assert.ok(ro.includes(c.promptFile), 'the prompt file is bound read-only');
    assert.ok(rw.includes(c.configDir), 'the config dir is bound writable');
    assert.ok(!rw.includes(c.cwd) && !rw.includes(c.promptFile));
    for (const d of [ww.r.modDir, ww.r.dirs.worktree, ww.r.dirs.gitDir, ww.r.dirs.common]) {
      assert.ok(![...ro, ...rw].includes(d), `${d} is not bound`);
    }
    const tmpfs = tmpfsOf(c.argv);
    assert.ok(tmpfs.includes(ww.r.p.configDir) && tmpfs.includes(ww.r.p.socketDir), "fleetd's config and socket dirs are masked");
    assert.deepEqual(ww.r.egress.opened.map((o) => ({ id: o.id, allow: o.allow })), [{ id: 'haiku-call-1', allow: ['api.anthropic.com:443'] }]);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });
});

describe('haiku: the protocol (H4)', () => {
  it('initialize first with the PreToolUse registration, then `user` as the one turn at next', async () => {
    const ww = world();
    const res = await call(ww, { user: 'Pick one: implementer or fixer.' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const report = rep(ww);
    assert.deepEqual(report.protocolErrors, []);
    assert.ok(report.initialize !== null, 'initialize was sent');
    assert.equal(report.received[0]?.subtype, 'initialize', 'initialize is the first frame');
    assert.deepEqual(report.hooks, [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }]);
    assert.deepEqual(report.turns.map((t) => ({ text: t.text, priority: t.priority })), [{ text: 'Pick one: implementer or fixer.', priority: 'next' }]);
    assert.equal(report.exit?.why, 'eof', 'stdin was closed after the result and the fake exited on EOF');
    tokenSweep(ww.r);
  });

  it("every hook_callback is denied at once, with no gate; the model's second request hits --max-turns 1 → 'harness'", async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ tool: 'Read', input: { file_path: '/etc/hostname' }, output: 'host' }, { text: 'never sent' }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    const report = rep(ww);
    assert.equal(report.hookCalls.length, 1);
    assert.equal(report.hookCalls[0]!.decision, 'deny');
    assert.ok((report.hookCalls[0]!.reason ?? '').length > 0, 'the deny carries a reason');
    assert.equal(report.results.at(-1)?.subtype, 'error_max_turns');
    assert.deepEqual(ww.r.downs, []);
    assert.ok(ww.r.logs.some((l) => l.level === 'warn'), 'a hook_callback on this line is logged at warn');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("a tool_result with no tool_use_id trips G432's guard → 'config', down config (owner, 2026-11-06)", async () => {
    const ww = world();
    const noId = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] },
      parent_tool_use_id: null, session_id: 'fake', uuid: 'u-noid' });
    ww.queue.push(hs({ turns: [{ steps: [{ raw: noId }, { sleepMs: 2000 }, { text: 'never sent' }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'config');
    assert.deepEqual(ww.r.downs.map((d) => d.why.kind), ['config']);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });
});

// ---- H5, H6: success, usage ---------------------------------------------------------------------------------

describe('haiku: success and the meter (H5, H6)', () => {
  it('H5: the text is the result frame\'s, with its per-model usage; resolves once the process is gone and the dir removed', async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ text: 'a draft the model wrote', usage: { input: 100, output: 20 } }], result: 'Two cards merged; one waits on review.' }] }));
    const res = await call(ww);
    assert.ok(res.ok, JSON.stringify(res));
    assert.equal(res.text, 'Two cards merged; one waits on review.');
    assert.equal(res.usage.length, 1);
    assert.equal(res.usage[0]!.model, 'claude-haiku-5-5');
    assert.equal(res.usage[0]!.input, 100);
    assert.equal(res.usage[0]!.output, 20);
    const child = ww.r.spawned.at(-1)!.child;
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'the process has exited when haiku() resolves');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it('H6: record per message, rate per event, cost once for the turn; canStart once; the purpose is logged', async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ text: 'digest', usage: { input: 100, output: 20 } }], result: 'digest' }] }));
    const res = await call(ww, { purpose: 'summarize' });
    assert.ok(ww.r.logs.some((l) => `${l.msg} ${JSON.stringify(l.fields ?? {})}`.includes('summarize')), 'a log line names the purpose');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(ww.meter.starts, ['owner']);
    assert.equal(ww.meter.records.length, 1);
    assert.equal(ww.meter.records[0]!.account, 'owner');
    assert.equal(ww.meter.records[0]!.u.model, 'claude-haiku-5-5');
    assert.equal(ww.meter.records[0]!.u.input, 100);
    assert.ok(ww.meter.rates.length >= 1 && ww.meter.rates.every((x) => x.account === 'owner' && x.r.status === 'allowed'));
    assert.equal(ww.meter.costs.length, 1);
    assert.equal(ww.meter.costs[0]!.account, 'owner');
    assert.ok(Math.abs(ww.meter.costs[0]!.usd - 120e-7) < 1e-12, `cost ${ww.meter.costs[0]!.usd}`);
    tokenSweep(ww.r);
  });

  it('H6/G464: with no model_usage_since_last_result the one turn\'s cumulative cost is charged once', async () => {
    const ww = world();
    ww.queue.push(hs({ omitSinceLastResult: true, turns: [{ steps: [{ text: 'x', usage: { input: 30, output: 10 } }], result: 'x' }] }));
    const res = await call(ww);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(ww.meter.costs.length, 1);
    assert.ok(Math.abs(ww.meter.costs[0]!.usd - 40e-7) < 1e-12, `cost ${ww.meter.costs[0]!.usd}`);
    tokenSweep(ww.r);
  });
});

// ---- H7: refusals before spawn --------------------------------------------------------------------------------

describe('haiku: refusals before spawn (H7)', () => {
  it("no token file → 'no-token' naming `fleet token set owner`; canStart never asked; nothing ran", async () => {
    const ww = world({ token: false });
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'no-token');
    assert.match(res.reason, /fleet token set owner/);
    assert.deepEqual(ww.meter.starts, []);
    nothingRan(ww);
    tokenSweep(ww.r, { spawnedExpected: false });
  });

  it("a refused token file (0644) → 'no-token'; nothing ran", async () => {
    const ww = world({ mode: 0o644 });
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'no-token');
    assert.ok(noToken(res.reason));
    assert.deepEqual(ww.meter.starts, []);
    nothingRan(ww);
    tokenSweep(ww.r, { spawnedExpected: false });
  });

  it("canStart refused → 'refused' with its reason and until; nothing ran", async () => {
    const ww = world();
    ww.meter.answer = { ok: false, reason: 'account owner has spent its usd_per_day for today', until: 86_400_000 };
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'refused');
    assert.match(res.reason, /usd_per_day/);
    assert.equal(res.until, 86_400_000);
    assert.deepEqual(ww.meter.starts, ['owner']);
    nothingRan(ww);
    assert.equal(ww.meter.costs.length, 0);
    tokenSweep(ww.r, { spawnedExpected: false });
  });
});

// ---- H8: G432 -------------------------------------------------------------------------------------------------

describe('haiku: the launch checks (H8, G432)', () => {
  for (const [name, init] of [
    ['hooks_applied false', { hooksApplied: false }],
    ['tokenSource ANTHROPIC_API_KEY', { tokenSource: 'ANTHROPIC_API_KEY' }],
    ['apiProvider bedrock', { apiProvider: 'bedrock' }],
  ] as const) {
    it(`${name} → 'config', down config, killed before any turn`, async () => {
      const ww = world();
      ww.queue.push(hs({ initialize: { ...init } }));
      const res = await call(ww);
      assert.ok(!res.ok);
      assert.equal(res.error, 'config');
      assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
      assert.equal(ww.r.downs.length, 1);
      assert.equal(ww.r.downs[0]!.account, 'owner');
      assert.equal(ww.r.downs[0]!.why.kind, 'config');
      const report = rep(ww);
      assert.deepEqual(report.turns, [], 'no turn was written');
      const child = ww.r.spawned.at(-1)!.child;
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'the process is gone');
      cleanedUp(ww);
      tokenSweep(ww.r);
    });
  }

  it("no initialize answer within 30 s → 'harness'", async () => {
    const ww = world();
    ww.queue.push(hs({ initialize: { respond: false } }));
    const s = start(ww);
    await waitFor(() => ww.calls.length === 1, 'the spawn');
    await waitReport(ww.r, (x) => x.initialize !== null, 'initialize to reach the fake');
    await advance(ww.r, 29_999);
    assert.equal(s.settled(), false, 'still waiting at 29.999 s');
    await advance(ww.r, 1);
    await waitFor(s.settled, 'the call to end');
    const res = await s.p;
    notRejected(res);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });
});

// ---- H9: G436's map -------------------------------------------------------------------------------------------

describe("haiku: failures from is_error (H9, G436)", () => {
  it("api_retry then a <synthetic> server_error → 'outage', down api", async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ apiRetry: 3 }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'outage');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.deepEqual(ww.r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'api']]);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("an authentication refusal (401, OAuth) → 'auth', down auth", async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ synthetic: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
      error: 'authentication_failed', apiErrorStatus: 401 }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'auth');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.deepEqual(ww.r.downs.map((d) => [d.account, d.why.kind]), [['owner', 'auth']]);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("a rejected rate limit → 'rate', down rate until resetsAt, the rate to the meter", async () => {
    const ww = world();
    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    ww.queue.push(hs({ turns: [{ steps: [{ rateLimit: { status: 'rejected', resetsAt } }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'rate');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.equal(res.until, resetsAt * 1000);
    assert.equal(ww.r.downs.length, 1);
    assert.deepEqual(ww.r.downs[0]!.why, { kind: 'rate', until: resetsAt * 1000 });
    assert.ok(ww.meter.rates.some((x) => x.r.status === 'rejected'), 'the rejection reached the meter');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  // G460: `until` from the windows when the event has no top-level resetsAt, else the end of the account's longest
  // local window on deps.clock. The rejection is a raw rate_limit_event, then an is_error 429 result.
  const rawRejected = (windows: Record<string, unknown>): string => JSON.stringify({ type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', overageStatus: 'rejected', isUsingOverage: false, unifiedWindows: windows },
    uuid: 'rl-raw-1', session_id: 'raw' });
  const reject429 = { synthetic: 'API Error: 429 rate limited', error: 'rate_limit', apiError: 'rate_limit', apiErrorStatus: 429 };

  it("G460 (a): a rejection with no top-level resetsAt → until = the latest window's resetsAt × 1000", async () => {
    const ww = world();
    const base = Math.floor(Date.now() / 1000);
    const early = base + 600;
    const late = base + 9000;
    ww.queue.push(hs({ rateLimitPerTurn: false, turns: [{ steps: [
      { raw: rawRejected({ five_hour: { utilization: 1, resetsAt: early, status: 'rejected' }, seven_day: { utilization: 0.4, resetsAt: late, status: 'allowed' } }) },
      reject429] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'rate');
    assert.equal(res.until, late * 1000);
    assert.deepEqual(ww.r.downs.map((d) => d.why), [{ kind: 'rate', until: late * 1000 }]);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("G460 (b): a rejection with no resetsAt anywhere → until = the end of owner's longest local window on deps.clock", async () => {
    const ww = world();
    ww.queue.push(hs({ rateLimitPerTurn: false, turns: [{ steps: [
      { raw: rawRejected({ seven_day: { utilization: 1, status: 'rejected' } }) }, reject429] }] }));
    const res = await call(ww);
    const span = 604_800;   // the basic tree's owner: windows of 18000 s and 604800 s
    const nowS = Math.floor(ww.r.h.clock.now() / 1000);
    const want = (Math.floor(nowS / span) * span + span) * 1000;
    assert.ok(!res.ok);
    assert.equal(res.error, 'rate');
    assert.equal(res.until, want);
    assert.deepEqual(ww.r.downs.map((d) => d.why), [{ kind: 'rate', until: want }]);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("an exit with no result → 'harness', no down", async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ crash: { code: 3, stderr: 'engine fell over' } }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.deepEqual(ww.r.downs, []);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("an is_error result outside the map (error_max_turns) → 'harness'", async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ end: 'max_turns' }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.deepEqual(ww.r.downs, []);
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it("a spawn that throws → 'harness', the box closed, the dir removed", async () => {
    const ww = world();
    ww.spawnThrow = new Error('bwrap: no such file');
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.equal(ww.r.egress.opened.length, 1);
    cleanedUp(ww);
    tokenSweep(ww.r, { spawnedExpected: false });
  });

  it("an egress box that will not open → 'harness', nothing spawned, no dir left", async () => {
    const ww = world();
    ww.r.egress.openError = new Error('proxy: listen failed');
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.equal(ww.calls.length, 0);
    cleanedUp(ww);
    tokenSweep(ww.r, { spawnedExpected: false });
  });
});

// ---- H10: the timeout -----------------------------------------------------------------------------------------

describe('haiku: the timeout (H10)', () => {
  it(`SIGTERM at the default ${HAIKU_TIMEOUT_MS} ms on deps.clock → 'timeout'`, async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ sleepMs: 30_000 }, { text: 'late' }] }] }));
    const s = start(ww);
    await waitReport(ww.r, (x) => x.turns.length === 1, 'the turn to reach the fake');
    await advance(ww.r, HAIKU_TIMEOUT_MS - 1);
    assert.deepEqual(rep(ww).signals, [], 'no signal before the timeout');
    assert.equal(s.settled(), false);
    await advance(ww.r, 1);
    await waitFor(s.settled, 'the call to end');
    const res = await s.p;
    notRejected(res);
    assert.ok(!res.ok);
    assert.equal(res.error, 'timeout');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.ok(rep(ww).signals.some((x) => x.signal === 'SIGTERM'), 'SIGTERM sent');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it('a given timeoutMs bounds the call; SIGKILL 5 s after a SIGTERM that is ignored', async () => {
    const ww = world();
    ww.queue.push(hs({ ignoreSigterm: true, turns: [{ steps: [{ sleepMs: 30_000 }] }] }));
    const s = start(ww, { timeoutMs: 5_000 });
    await waitReport(ww.r, (x) => x.turns.length === 1, 'the turn to reach the fake');
    await advance(ww.r, 4_999);
    assert.deepEqual(rep(ww).signals, []);
    await advance(ww.r, 1);
    await waitReport(ww.r, (x) => x.signals.some((y) => y.signal === 'SIGTERM'), 'SIGTERM');
    await sleep(50);
    assert.equal(s.settled(), false, 'the call waits for the process to be gone');
    await advance(ww.r, HAIKU_KILL_AFTER_MS);
    await waitFor(s.settled, 'the call to end');
    const res = await s.p;
    notRejected(res);
    assert.ok(!res.ok);
    assert.equal(res.error, 'timeout');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.equal(ww.r.spawned.at(-1)!.child.signalCode, 'SIGKILL');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it('a process that gives its result but lingers after EOF is killed by the bound, and the call keeps its result', async () => {
    const ww = world();
    ww.queue.push(hs({ lingerAfterEof: true, turns: [{ steps: [{ text: 'kept' }], result: 'kept' }] }));
    const s = start(ww);
    await waitReport(ww.r, (x) => x.results.length === 1, 'the result');
    await sleep(100);
    assert.equal(ww.r.spawned.at(-1)!.child.exitCode, null, 'the process lingers');
    assert.equal(s.settled(), false, 'the call waits for the process to be gone');
    assert.equal(fs.existsSync(ww.calls[0]!.configDir), true, 'the config dir is kept while the process lives');
    await advance(ww.r, HAIKU_TIMEOUT_MS);
    await waitFor(s.settled, 'the call to end');
    const res = await s.p;
    notRejected(res);
    assert.deepEqual(res.ok ? res.text : res, 'kept');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });
});

// ---- H11: not an attempt --------------------------------------------------------------------------------------

describe('haiku: a call is not an attempt (H11)', () => {
  it('no store row changes, no engine event, no WorkerEvent; the meter is the only sink', async () => {
    const ww = world();
    const before = storeDump(ww.r);
    ww.queue.push(hs({ turns: [{ steps: [{ text: 'done' }], result: 'done' }] }));
    const res = await call(ww);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(storeDump(ww.r), before, 'the store is unchanged');
    assert.deepEqual(ww.r.handled, [], 'no engine event');
    assert.deepEqual(ww.r.worker, [], 'no WorkerEvent');
    assert.ok(ww.meter.records.length > 0 && ww.meter.costs.length === 1);
    tokenSweep(ww.r);
  });
});

// ---- H13: concurrency -----------------------------------------------------------------------------------------

describe('haiku: concurrent calls (H13)', () => {
  it('two calls at once: their own ids, dirs, boxes, turns and answers', async () => {
    const ww = world({ newId: false });
    ww.byPrompt.set('SYS-A', hs({ turns: [{ steps: [{ text: 'A', delayMs: 40, usage: { input: 100, output: 20 } }], result: 'answer A' }] }));
    ww.byPrompt.set('SYS-B', hs({ turns: [{ steps: [{ text: 'B', usage: { input: 7, output: 3 } }], result: 'answer B' }] }));
    const [a, b] = await Promise.all([
      call(ww, { system: 'SYS-A', user: 'user A', purpose: 'digest' }),
      call(ww, { system: 'SYS-B', user: 'user B', purpose: 'choose' }),
    ]);
    assert.deepEqual(a.ok ? a.text : a, 'answer A');
    assert.deepEqual(b.ok ? b.text : b, 'answer B');
    assert.equal(ww.calls.length, 2);
    const [c1, c2] = ww.calls as [Call, Call];
    assert.notEqual(c1.configDir, c2.configDir);
    assert.notEqual(c1.cwd, c2.cwd);
    assert.notEqual(c1.promptFile, c2.promptFile);
    for (const c of [c1, c2]) assert.ok(within(c.configDir, ww.haikuDir), 'under <workers>/haiku/');
    const ids = ww.r.egress.opened.map((o) => o.id);
    assert.equal(new Set(ids).size, 2, `distinct egress boxes: ${ids.join(', ')}`);
    assert.ok(ids.every((x) => x.startsWith('haiku-')));
    const turnsOf = (c: Call) => readReport(c.reportPath).turns.map((t) => t.text);
    const byText = new Map(ww.calls.map((c) => [c.promptText, turnsOf(c)]));
    assert.deepEqual(byText.get('SYS-A'), ['user A']);
    assert.deepEqual(byText.get('SYS-B'), ['user B']);
    assert.deepEqual(ww.meter.records.map((x) => x.u.input).sort((x, y) => x - y), [7, 100], "each call's usage reaches the meter");
    const costs = ww.meter.costs.map((x) => x.usd).sort((x, y) => x - y);
    assert.equal(costs.length, 2, 'one cost per call');
    assert.ok(Math.abs(costs[0]! - 10e-7) < 1e-12 && Math.abs(costs[1]! - 120e-7) < 1e-12, `costs ${costs.join(', ')}`);
    assert.deepEqual(ww.meter.starts, ['owner', 'owner']);
    cleanedUp(ww, 0);
    cleanedUp(ww, 1);
    tokenSweep(ww.r);
  });
});

// ---- H14: no token anywhere -----------------------------------------------------------------------------------

describe('haiku: no token anywhere (H14)', () => {
  it('a leak in a text block, a raw line and stderr is cut from the result, logs and stderr', async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ leak: 'text' }, { leak: 'raw' }, { leak: 'stderr' }, { text: 'fine' }], result: 'fine' }] }));
    const res = await call(ww);
    assert.ok(noToken(JSON.stringify(res)), 'the result carries no token');
    assert.deepEqual(res.ok ? res.text : res, 'fine');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it('a crash after a stderr leak: the harness reason carries no token', async () => {
    const ww = world();
    ww.queue.push(hs({ turns: [{ steps: [{ leak: 'stderr' }, { leak: 'raw' }, { crash: { code: 1, stderr: 'fatal' } }] }] }));
    const res = await call(ww);
    assert.ok(!res.ok);
    assert.equal(res.error, 'harness');
    assert.deepEqual(ww.meter.starts, ['owner'], 'canStart asked exactly once');
    assert.ok(noToken(JSON.stringify(res)), 'the result carries no token');
    cleanedUp(ww);
    tokenSweep(ww.r);
  });

  it('every failure result is token-free', async () => {
    const ww = world();
    ww.queue.push(
      hs({ turns: [{ steps: [{ leak: 'stderr' }, { apiRetry: 1 }] }] }),
      hs({ turns: [{ steps: [{ leak: 'text' }, { synthetic: 'API Error: 401 OAuth authentication failed', error: 'authentication_failed', apiErrorStatus: 401 }] }] }),
      hs({ initialize: { hooksApplied: false } }),
    );
    for (let i = 0; i < 3; i++) {
      const res = await call(ww);
      assert.ok(!res.ok, `call ${i} failed as scripted`);
      assert.ok(noToken(JSON.stringify(res)), `call ${i}'s result carries no token`);
    }
    cleanedUp(ww);
    tokenSweep(ww.r);
  });
});
