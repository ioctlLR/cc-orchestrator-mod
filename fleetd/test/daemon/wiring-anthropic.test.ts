// Sub-item 4k: the Anthropic half wired into fleetd (STEP-2-PLAN §1 "Anthropic seams", §3 Item 4 → 4k; DESIGN §3
// Accounts, §5 Anthropic and Endpoint outage, §11a, §12; G438, G439, G440, G442, G444, G460, G467). In process, on
// 9b's world (wiring-rig.ts: the stack config, a RouterFake, a bare clone of the scratch repo, the real ESA engine
// with no job run). Never spawns main.ts. Anthropic processes are 4c's fake `claude` through WireDeps.claudeSpawn
// (fakeClaudeSpawn, no bwrap), or a StopHandle through fakeClaudeLaunch.
//
// Seam (4k's; typed stubs where named):
//   src/daemon/args.ts   Args gains claudeBin and modDir; parseArgs takes `--claude-bin <path>` and
//                        `--mod-dir <dir>` (taken as given), defaults `<home>/.local/bin/claude` and the repo's
//                        `mod/` (resolved from fleetd's own path, not the cwd); USAGE names both (G442).
//   src/anthropic/version.ts (stub)  MEASURED_CLAUDE_VERSION, MIN_CLAUDE_VERSION ('2.1.318'), VERSION_ISSUE_KEY
//                        ('claude-version'), parseClaudeVersion, compareVersions, checkClaudeVersion(bin, { timeoutMs }).
//   src/anthropic/down.ts (stub)     AnthropicDowns, checkTokenExpiry, startTokenExpiryChecks (test/anthropic/down.test.ts).
//   src/daemon/wire.ts   WireDeps gains claudeSpawn? (tests only); FleetdParts gains meter (AnthropicMeter), claude
//                        (ClaudeBackend), downs (AnthropicDowns), claudeVersion (ClaudeVersionCheck), haikuDeps
//                        (HaikuDeps: 4i's haiku() bound for step 3, called by nothing in step 2).
//   src/socket/protocol.ts  `token` leaves LATER_CALLS in the same commit that registers 4f's tokenCall.
//   The Scheduler and the `jobs` component read parts.claude's launch and live at call time, never bound at
//   construction (fakeClaudeLaunch replaces them on the instance when Scheduler.start runs, as fakeEsaLaunch does).
//
// Rules pinned here [sources]:
//   V1 parseArgs: the two flags and their defaults (above); a flag with no value is an error.
//   V2 parseClaudeVersion reads the first <n>.<n>.<n> (`2.1.318 (Claude Code)` → '2.1.318'); compareVersions is
//      numeric per part. checkClaudeVersion runs `<bin> --version` (exactly that one argument) under an empty
//      environment: nothing of fleetd's (a marker variable, CLAUDE_CODE_OAUTH_TOKEN, ESA_*) reaches it. Below
//      2.1.318 → { ok: false } with a reason naming the version found and 2.1.318; 2.1.318 → { ok, measured };
//      above → { ok, measured: false }; no binary, a non-zero exit, unparsable output or a timeout → { ok: false }.
//      Never rejects. [G442]
//   V3 At start fleetd checks the realpath of --claude-bin once (parts.claudeVersion). Refused: the engineer's
//      issue standalone_key 'claude-version', and an Anthropic task with a token waits `ready` with a reason
//      naming the version, ClaudeBackend.launch never called; start() still resolves. Allowed but not 2.1.318: a
//      log line saying "re-check DESIGN §13". [G442] Where a refusal ranks (proposed, 4k test review): right after
//      the token check, folded into the scheduler's anthropicDown: with no token the no-token reason shows; with a
//      token, the version reason, ahead of any other down state and canStart.
//      3b, G523 (orchestrator's ruling): while refused, `status`'s `anthropic` lists every account whose config has
//      `anthropic`, each down { kind: 'config', reason } with no `until`, the reason the same text the scheduler
//      shows (naming the version found and 2.1.318); an allowed version shows no down.
//   K1 parts: one AnthropicMeter, one ClaudeBackend, one AnthropicDowns; haikuDeps is built from the same parts:
//      paths, meter and egress are parts' own, claudeBin is the realpath of --claude-bin, spawn is claudeSpawn when
//      given, down reports into parts.downs, config is the live config. [§3 4k bullet 1; 4i "exported for step 3"]
//   K2 The TemplateEngine's `steering` dep is the meter's steering (G438): assigning work asks meter.steering for
//      the pipeline's account.
//   K3 Backend choice, end to end (loop-anthropic.test.ts has the rules): with accounts/owner.token and no --dev,
//      a card's facts (fact-gatherer, Anthropic) launches on the ClaudeBackend, its attempts row endpoint
//      'anthropic' and model 'opus'; under --dev a token still wins over the ScriptedBackend. With no token and no
//      --dev: wiring.test.ts W2 (the no-token reason).
//   K4 Token expiry at start (G440): a token whose mtime is past 365 d − token_expiry_warn_days raises the
//      engineer's issue standalone_key 'token-expiry:owner' once fleetd has started; a fresh token raises none.
//      The daily repeat is down.test.ts E1 (startTokenExpiryChecks on wire's clock).
//   K5 The socket `token` call is served under its name (not 501): the engineer's attachment gets every account's
//      TokenStatus (owner present, second not), never the token; `token` is not in LATER_CALLS. [4f; §8]
//   K6 An outage through the real ClaudeBackend (fake claude: api_retry frames then an is_error result): the
//      backend's `down` reaches parts.downs (the account down `api`), the task is requeued with no attempt used,
//      and waits `ready` with downs.reason('owner') as its state_reason; the attempts row stays running with G445's
//      transcript handoff [G436, G439].
//   K8 A success clears an api down (G439 "success clears it"): the API answering for the account (a usage fact)
//      calls AnthropicDowns.up(account) (orchestrator's ruling, 4k test review).
//   K7 Shutdown (G444, §11a "dies with fleetd … replaced from its handoff"): after the scheduler closes, the `jobs`
//      component stops each live Claude handle through 5a's stopAttempt with resident () => false, so 'file'
//      (not 'model'), before any other component begins stopping; its attempts row is left running with the
//      handoff (here, with the real backend: G445's transcript handoff); the Claude process is signalled and gone
//      and its egress box's socket removed by the time stop() resolves.
//   T  After every case that writes a token: FAKE_TOKEN appears in no file under the state dir and in no line
//      fleetd wrote to stderr; the fake saw it only in CLAUDE_CODE_OAUTH_TOKEN, never on its argv or cmdline.
//
// Not observed here: the hard-cap
// issue (loop-anthropic.test.ts B4); the restart replacement (test/esa/replace.test.ts R2).

import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ClaudeBackend } from '../../src/anthropic/backend.ts';
import { AnthropicDowns } from '../../src/anthropic/down.ts';
import { HANDOFF_HEADER } from '../../src/anthropic/handoff.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { AnthropicMeter } from '../../src/anthropic/usage.ts';
import {
  MEASURED_CLAUDE_VERSION, MIN_CLAUDE_VERSION, VERSION_ISSUE_KEY, checkClaudeVersion, compareVersions, parseClaudeVersion,
} from '../../src/anthropic/version.ts';
import { parseArgs, USAGE } from '../../src/daemon/args.ts';
import { Scheduler } from '../../src/scheduler/loop.ts';
import { LATER_CALLS, PROTOCOL } from '../../src/socket/protocol.ts';
import type { Store } from '../../src/store/store.ts';
import { FAKE_TOKEN, fakeClaudeSpawn, readReport, sha256, writeScenario, type Report, type Scenario } from '../helpers/fake-claude.ts';
import { call } from '../helpers/socket-client.ts';
import { CARD } from '../helpers/stack-config.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';
import { KEY, MOD_DIR, closeWorlds, fakeClaudeLaunch, part, spy, until, world, type W } from './wiring-rig.ts';

const DAY = 24 * 60 * 60 * 1000;
const MARKER = 'FLEET_4K_ENV_MARKER';
const SECRETS = secretForms(FAKE_TOKEN);

// ---- stderr capture (fleetd's log lines) -----------------------------------------------------------------------
let stderr: string[] = [];
let restoreStderr: (() => void) | undefined;
beforeEach(() => {
  stderr = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  restoreStderr = () => { process.stderr.write = orig; };
  process.env[MARKER] = 'leaked';
});
afterEach(async () => {
  delete process.env[MARKER];
  await closeWorlds();
  restoreStderr?.();
  restoreStderr = undefined;
});

/** Rule T: the token in no file under the state dir and in no stderr line. */
function tokenSweep(w: W): void {
  const hits: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) {
        const b = fs.readFileSync(f);
        if (SECRETS.some((s) => b.includes(s))) hits.push(path.relative(w.p.stateDir, f));
      }
    }
  };
  walk(w.p.stateDir);
  assert.deepEqual(hits, [], 'the token under the state dir');
  const lines = stderr.join('').split('\n').filter((l) => SECRETS.some((s) => l.includes(s)));
  assert.deepEqual(lines, [], 'the token in a log line');
}

function assertFakeSawToken(rep: Report): void {
  assert.equal(rep.token.present, true);
  assert.equal(rep.token.matches, true, 'CLAUDE_CODE_OAUTH_TOKEN held the token');
  assert.equal(rep.argvHasToken, false);
  assert.equal(rep.cmdlineHasToken, false);
}

const open = (store: Store, account: string, key: string) =>
  store.issues.open(account).filter((i) => i.standalone_key === key);

const assignCard = (w: W): number =>
  part(w, 'engine').assign({ account: 'owner', project: KEY, template: 'software', input: CARD, created_by: 'chat' });

const factsOf = (w: W, root: number) => (part(w, 'store') as Store).tasks.byRoot(root).find((t) => t.node === 'facts');

/** A shim at <dir>/<name> that prints `out` (or runs `body`), recording its args and environment. */
function shim(dir: string, name: string, o: { out?: string; body?: string; exit?: number }) {
  const f = path.join(dir, name);
  const args = `${f}.args`;
  const env = `${f}.env`;
  const q = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;
  const body = o.body ?? `printf '%s\\n' ${q(o.out ?? '')}`;
  fs.writeFileSync(f, `#!/bin/sh\nprintf '%s\\n' "$@" > ${q(args)}\n/usr/bin/env > ${q(env)}\n${body}\nexit ${o.exit ?? 0}\n`);
  fs.chmodSync(f, 0o755);
  return { bin: f, args, env };
}

// =================================================================================================================
describe('V1: --claude-bin and --mod-dir (G442)', () => {
  const env = { home: '/home/someone' };

  it('defaults: <home>/.local/bin/claude and the repo\'s mod/ (from fleetd\'s path, not the cwd)', () => {
    const a = parseArgs([], env);
    if ('error' in a) assert.fail(a.error);
    assert.equal(a.claudeBin, '/home/someone/.local/bin/claude');
    assert.equal(a.modDir, MOD_DIR);
    const cwd = process.cwd();
    try {
      process.chdir(os.tmpdir());
      const b = parseArgs([], env);
      if ('error' in b) assert.fail(b.error);
      assert.equal(b.modDir, MOD_DIR);
    } finally {
      process.chdir(cwd);
    }
  });

  it('taken as given; a flag with no value is an error; USAGE names both', () => {
    const a = parseArgs(['--claude-bin', '/opt/claude/bin/claude', '--mod-dir', '/srv/fleet/mod', '--dev'], env);
    if ('error' in a) assert.fail(a.error);
    assert.deepEqual([a.claudeBin, a.modDir, a.dev], ['/opt/claude/bin/claude', '/srv/fleet/mod', true]);
    for (const flag of ['--claude-bin', '--mod-dir']) {
      const r = parseArgs([flag], env);
      assert.ok('error' in r, `${flag} with no value`);
      assert.ok('error' in parseArgs([flag, ''], env), `${flag} with an empty value`);
    }
    assert.match(USAGE, /--claude-bin/);
    assert.match(USAGE, /--mod-dir/);
  });
});

// =================================================================================================================
describe('V2: the version check (G442)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) removeTree(d); });
  const dir = (): string => { const d = fs.realpathSync(tmpDir('fleetd-4k-version-')); dirs.push(d); return d; };

  it('parseClaudeVersion and compareVersions', () => {
    assert.equal(MIN_CLAUDE_VERSION, '2.1.318');
    assert.equal(MEASURED_CLAUDE_VERSION, '2.1.318');
    assert.equal(VERSION_ISSUE_KEY, 'claude-version');
    assert.equal(parseClaudeVersion('2.1.318 (Claude Code)\n'), '2.1.318');
    assert.equal(parseClaudeVersion('claude 2.10.4\n'), '2.10.4');
    assert.equal(parseClaudeVersion('garbage\n'), undefined);
    assert.equal(parseClaudeVersion(''), undefined);
    assert.ok(compareVersions('2.1.318', '2.1.300') > 0);
    assert.equal(compareVersions('2.1.318', '2.1.318'), 0);
    assert.ok(compareVersions('2.1.99', '2.1.318') < 0, 'numeric, not lexical');
    assert.ok(compareVersions('2.2.0', '2.1.999') > 0);
    assert.ok(compareVersions('3.0.0', '2.99.99') > 0);
  });

  it('runs `<bin> --version` with exactly that argument under an empty environment', async () => {
    const d = dir();
    const s = shim(d, 'claude', { out: '2.1.318 (Claude Code)' });
    process.env.CLAUDE_CODE_OAUTH_TOKEN = FAKE_TOKEN;
    try {
      assert.deepEqual(await checkClaudeVersion(s.bin), { ok: true, version: '2.1.318', measured: true });
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    assert.equal(fs.readFileSync(s.args, 'utf8'), '--version\n');
    const env = fs.readFileSync(s.env, 'utf8');
    assert.ok(!env.includes(MARKER), 'nothing of fleetd\'s environment');
    assert.ok(!env.includes('CLAUDE_CODE_OAUTH_TOKEN') && !env.includes(FAKE_TOKEN), 'no token');
    assert.doesNotMatch(env, /^ESA_/m);
  });

  const cases: [string, Parameters<typeof shim>[2], (r: Awaited<ReturnType<typeof checkClaudeVersion>>) => void][] = [
    ['below 2.1.318: refused, naming both versions', { out: '2.1.300 (Claude Code)' }, (r) => {
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.version, '2.1.300');
      assert.match(r.reason, /2\.1\.300/);
      assert.match(r.reason, /2\.1\.318/);
    }],
    ['above 2.1.318: allowed, not the measured one', { out: '2.1.320 (Claude Code)' }, (r) => {
      assert.deepEqual(r, { ok: true, version: '2.1.320', measured: false });
    }],
    ['unparsable output: refused', { out: 'Claude Code' }, (r) => { assert.equal(r.ok, false); }],
    ['a non-zero exit: refused', { out: '2.1.318 (Claude Code)', exit: 3 }, (r) => { assert.equal(r.ok, false); }],
  ];
  for (const [name, o, check] of cases) {
    it(name, async () => {
      const s = shim(dir(), 'claude', o);
      check(await checkClaudeVersion(s.bin));
    });
  }

  it('no binary, or one that hangs past the timeout: refused, never rejects', async () => {
    const d = dir();
    const r = await checkClaudeVersion(path.join(d, 'no-such-claude'));
    assert.equal(r.ok, false);
    const s = shim(d, 'slow', { body: 'sleep 20' });
    const t0 = Date.now();
    const r2 = await checkClaudeVersion(s.bin, { timeoutMs: 300 });
    assert.equal(r2.ok, false);
    assert.ok(Date.now() - t0 < 5000, 'bounded by the timeout');
  });
});

// =================================================================================================================
/** G523: the `anthropic` list of `status`, as the owner's chat sees it. */
async function statusAnthropic(w: W): Promise<{ account: string; down?: { kind?: unknown; reason?: unknown } }[]> {
  const a = await call(w.p.socket, 'attach', { session_id: `wiring-3b-status-${Math.random()}`, cwd: w.root, account: 'owner', protocol: PROTOCOL });
  assert.equal(a.status, 200, a.text);
  const r = await call(w.p.socket, 'status', { attachment: a.json.data.attachment });
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.json.data.anthropic), `status has anthropic: ${r.text}`);
  return r.json.data.anthropic;
}

describe('V3: the version at start (G442)', () => {
  it('2.1.318: checked once at start on the realpath of --claude-bin, under an empty environment', async () => {
    const w = await world();
    await w.d.start();
    assert.deepEqual(part(w, 'claudeVersion'), { ok: true, version: '2.1.318', measured: true });
    assert.equal(fs.readFileSync(w.versionLog.args, 'utf8'), '--version\n', 'one --version run');
    const env = fs.readFileSync(w.versionLog.env, 'utf8');
    assert.ok(!env.includes(MARKER), 'env -i: nothing of fleetd\'s environment');
    assert.ok(!env.includes(FAKE_TOKEN) && !env.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  });

  it('below 2.1.318: the engineer\'s issue, and an Anthropic task waits with a reason naming the version', async () => {
    const w = await world({ dev: false, token: true, version: '2.1.300 (Claude Code)' });
    const launches: string[] = [];
    spy(launches, ClaudeBackend.prototype, 'launch', 'ClaudeBackend.launch');
    await w.d.start();
    const v = part(w, 'claudeVersion');
    assert.equal(v.ok, false);
    const store: Store = part(w, 'store');
    assert.equal(open(store, 'owner', VERSION_ISSUE_KEY).length, 1, 'the engineer\'s issue');
    const root = assignCard(w);
    part(w, 'scheduler').kick();
    const facts = await until('facts waiting with the version reason', () => {
      const t = factsOf(w, root);
      return t?.state === 'ready' && /2\.1\.300/.test(t.state_reason ?? '') ? t : undefined;
    }, 10_000);
    assert.match(facts.state_reason ?? '', /2\.1\.318/);
    await part(w, 'scheduler').idle();
    assert.deepEqual(launches, [], 'ClaudeBackend.launch never called');
    assert.deepEqual(store.attempts.byTask(facts.id), []);
    tokenSweep(w);
  });

  it('G523 (3b): status shows the refusal as every Anthropic account\'s config down, with the scheduler\'s text', async () => {
    // --dev only so the test's uid (fleetd's own here) may attach; the stack config's scripted facts file goes, so
    // the token path runs (loop-anthropic B6, as K3 does).
    const w = await world({ dev: true, token: true, version: '2.1.300 (Claude Code)' });
    fs.rmSync(path.join(w.args.configDir, 'scripted', 'fact-gatherer.json'));
    await w.d.start();
    const root = assignCard(w);
    part(w, 'scheduler').kick();
    const facts = await until('facts waiting with the version reason', () => {
      const t = factsOf(w, root);
      return t?.state === 'ready' && /2\.1\.300/.test(t.state_reason ?? '') ? t : undefined;
    }, 10_000);
    const want = [...part(w, 'haikuDeps').config().accounts.values()].filter((a) => a.anthropic != null)   // the live config (K1)
      .map((a) => a.name).sort();
    assert.ok(want.length > 0, 'harness: the stack config has Anthropic accounts');
    const anthropic = await statusAnthropic(w);
    assert.deepEqual(anthropic.map((x) => x.account), want);
    for (const x of anthropic) {
      assert.deepEqual(Object.keys(x.down ?? {}).sort(), ['kind', 'reason'], JSON.stringify(x));
      assert.equal(x.down?.kind, 'config');
      assert.match(String(x.down?.reason), /2\.1\.300/);
      assert.match(String(x.down?.reason), /2\.1\.318/);
      assert.equal(x.down?.reason, facts.state_reason, 'the same text the scheduler shows');
    }
    tokenSweep(w);
  });

  it('a version other than 2.1.318 is allowed and logged "re-check DESIGN §13"', async () => {
    const w = await world({ dev: true, version: '2.1.320 (Claude Code)' });   // --dev: the test's uid may attach
    await w.d.start();
    assert.deepEqual(part(w, 'claudeVersion'), { ok: true, version: '2.1.320', measured: false });
    const anthropic = await statusAnthropic(w);   // G523's control: an allowed version is no down
    assert.ok(anthropic.length > 0, 'harness: Anthropic accounts listed');
    assert.ok(anthropic.every((x) => x.down === undefined), JSON.stringify(anthropic));
    assert.ok(stderr.some((l) => l.includes('re-check DESIGN §13') && l.includes('2.1.320')), 'the log line');
    assert.equal(open(part(w, 'store'), 'owner', VERSION_ISSUE_KEY).length, 0);
  });

  it('a refusal ranks after the token check: with no token the no-token reason shows', async () => {
    const w = await world({ dev: false, version: '2.1.300 (Claude Code)' });
    await w.d.start();
    const root = assignCard(w);
    part(w, 'scheduler').kick();
    await until('facts waiting with the no-token reason', () => {
      const t = factsOf(w, root);
      return t?.state === 'ready' && t.state_reason === 'no Anthropic token for account owner: run `fleet token set owner`' ? t : undefined;
    }, 10_000);
  });

  it('no binary at --claude-bin: start still resolves, the check refuses', async () => {
    const w = await world({ version: null });
    await w.d.start();
    assert.equal(part(w, 'claudeVersion').ok, false);
    assert.equal(open(part(w, 'store'), 'owner', VERSION_ISSUE_KEY).length, 1);
  });
});

// =================================================================================================================
describe('K1, K2: the parts', () => {
  it('K1: one meter, one ClaudeBackend, one AnthropicDowns; haikuDeps built from the same parts', async () => {
    const spawn = fakeClaudeSpawn('/nonexistent/never-run.json');
    const w = await world({ token: true, claudeSpawn: spawn });
    await w.d.start();
    const meter = part(w, 'meter');
    assert.ok(meter instanceof AnthropicMeter);
    assert.ok(part(w, 'claude') instanceof ClaudeBackend);
    const downs = part(w, 'downs');
    assert.ok(downs instanceof AnthropicDowns);
    const h = part(w, 'haikuDeps');
    assert.equal(h.paths, w.p);
    assert.equal(h.meter, meter, 'the meter itself (usage and cost on the account)');
    assert.equal(h.egress, part(w, 'egress'));
    assert.equal(h.claudeBin, fs.realpathSync(w.args.claudeBin!), 'the realpath of --claude-bin');
    assert.equal(h.spawn, spawn, 'the test seam reaches Haiku too');
    assert.equal(h.config().accounts.has('owner'), true, 'the live config');
    assert.equal(downs.reason('owner'), undefined);
    h.down('owner', { kind: 'api', reason: 'probe from the test' });
    assert.match(downs.reason('owner') ?? '', /owner/, 'Haiku\'s down reports into parts.downs');
    tokenSweep(w);
  });

  it('K2: the engine\'s steering is the meter\'s', async () => {
    const asked: string[] = [];
    const w = await world();
    const orig = AnthropicMeter.prototype.steering;
    AnthropicMeter.prototype.steering = function (this: AnthropicMeter, account: string) { asked.push(account); return orig.call(this, account); };
    try {
      await w.d.start();
      assignCard(w);
      assert.ok(asked.includes('owner'), `meter.steering asked for the pipeline's account: ${JSON.stringify(asked)}`);
    } finally {
      AnthropicMeter.prototype.steering = orig;
    }
  });
});

// =================================================================================================================
describe('K3: backend choice end to end', () => {
  for (const dev of [false, true]) {
    it(`a token${dev ? ' under --dev' : ''}: facts launches on the ClaudeBackend`, async () => {
      const w = await world({ dev, token: true });
      // 3a B6: under --dev a scripted file listing facts would win over the token; the stack config ships one.
      // Without --dev it stays, proving production ignores it.
      if (dev) fs.rmSync(path.join(w.args.configDir, 'scripted', 'fact-gatherer.json'));
      const { launched } = fakeClaudeLaunch(w);
      await w.d.start();
      const store: Store = part(w, 'store');
      const root = assignCard(w);
      part(w, 'scheduler').kick();
      const spec = await until('facts launched on the ClaudeBackend', () => launched.find((s) => s.task.node === 'facts'), 30_000);
      assert.equal(spec.task.root, root);
      assert.equal(spec.type.name, 'fact-gatherer');
      assert.equal(spec.account, 'owner');
      const row = store.attempts.get(spec.attemptId)!;
      assert.deepEqual([row.state, row.endpoint, row.model, row.account], ['running', 'anthropic', 'opus', 'owner']);
      assert.equal(factsOf(w, root)?.state, 'running', 'not answered by the ScriptedBackend');
      tokenSweep(w);
    });
  }
});

// =================================================================================================================
describe('K4: token expiry at start (G440)', () => {
  it('an expiring token raises the engineer\'s token-expiry issue', async () => {
    const w = await world({ token: { mtimeMs: Date.now() - 350 * DAY } });
    await w.d.start();
    await until('the token-expiry issue', () => open(part(w, 'store'), 'owner', 'token-expiry:owner').length === 1, 5000);
    tokenSweep(w);
  });

  it('a fresh token raises none', async () => {
    const w = await world({ token: true });
    await w.d.start();
    await part(w, 'scheduler').idle();
    assert.equal(open(part(w, 'store'), 'owner', 'token-expiry:owner').length, 0);
  });
});

// =================================================================================================================
describe('K5: the socket token call (4f, registered by 4k)', () => {
  it('token is not a later call', () => {
    assert.equal(Object.hasOwn(LATER_CALLS, 'token'), false);
  });

  it('served under its name: every account\'s status for the engineer, never the token', async () => {
    const w = await world({ dev: true, token: true });
    await w.d.start();
    const a = await call(w.p.socket, 'attach', {
      session_id: 'wiring-4k-token', cwd: w.root, account: 'owner', protocol: PROTOCOL,
    });
    assert.equal(a.status, 200, a.text);
    const attachment = a.json.data.attachment as string;
    const r = await call(w.p.socket, 'token', { attachment });
    assert.equal(r.status, 200, `not 501: ${r.text}`);
    const accounts = r.json.data.accounts as { account: string; present: boolean; expiresAt?: number; down?: unknown }[];
    assert.deepEqual(accounts.map((x) => [x.account, x.present]), [['owner', true], ['second', false]]);
    assert.equal(typeof accounts[0]!.expiresAt, 'number');
    assert.ok(!SECRETS.some((s) => r.text.includes(s)), 'never the token');
    const bad = await call(w.p.socket, 'token', { attachment, token: FAKE_TOKEN });
    assert.equal(bad.status, 400, 'a body carrying a token is refused');
    assert.ok(!bad.text.includes(FAKE_TOKEN), 'without echo');
    tokenSweep(w);
  });

  it('a down account shows its reason as text', async () => {
    const w = await world({ dev: true, token: true });
    await w.d.start();
    part(w, 'downs').report('owner', { kind: 'rate', until: Infinity });
    const a = await call(w.p.socket, 'attach', { session_id: 'wiring-4k-down', cwd: w.root, account: 'owner', protocol: PROTOCOL });
    const r = await call(w.p.socket, 'token', { attachment: a.json.data.attachment });
    assert.equal(r.status, 200, r.text);
    const owner = (r.json.data.accounts as { account: string; down?: unknown }[]).find((x) => x.account === 'owner')!;
    assert.equal(typeof owner.down, 'string', 'the reason, as text');
    assert.doesNotMatch(owner.down as string, /Infinity|null/, 'an Infinity until is never serialised (G467)');
  });
});

// =================================================================================================================
describe('K6, K7: the real ClaudeBackend on the fake claude', () => {
  /** A world whose every Anthropic spawn runs `s` (written before wireFleetd, so the spawn seam can name it). */
  async function claudeWorld(s: Scenario): Promise<{ w: W; report: () => Report | undefined }> {
    const tmp = fs.realpathSync(tmpDir('fleetd-4k-fake-'));
    const files = writeScenario(tmp, { tokenSha256: sha256(FAKE_TOKEN), ...s });
    const w = await world({ dev: false, token: true, claudeSpawn: fakeClaudeSpawn(files.scenarioPath) });
    const report = (): Report | undefined => { try { return readReport(files.reportPath); } catch { return undefined; } };
    after.push(() => removeTree(tmp));
    return { w, report };
  }
  const after: (() => void)[] = [];
  afterEach(() => { for (const f of after.splice(0)) f(); });

  it('K6: an outage downs the account (api), requeues with no attempt used, and the task waits with that reason', async () => {
    const { w, report } = await claudeWorld({ turns: [{ steps: [{ text: 'began reading the card' }, { apiRetry: 2 }] }] });
    await w.d.start();
    const store: Store = part(w, 'store');
    const root = assignCard(w);
    part(w, 'scheduler').kick();
    const downs = part(w, 'downs');
    await until('the account down', () => downs.state('owner')?.kind === 'api', 30_000);
    const facts = await until('facts waiting on the down account', () => {
      const t = factsOf(w, root);
      const why = downs.reason('owner');
      return t?.state === 'ready' && why !== undefined && t.state_reason === why ? t : undefined;
    }, 15_000);
    assert.equal(facts.failed_attempts, 0, 'no attempt used');
    const rows = store.attempts.byTask(facts.id);
    assert.ok(rows.length >= 1 && rows.every((a) => a.state === 'running'), 'the row stays running for the replacement');
    const h = rows.at(-1)!.handoff;
    assert.equal(typeof h, 'string', 'G445\'s transcript handoff on the row');
    assert.ok((h as string).startsWith(HANDOFF_HEADER), h as string);
    assert.match(h as string, /began reading the card/);
    const rep = report();
    assert.ok(rep, 'the fake ran');
    assertFakeSawToken(rep);
    tokenSweep(w);
  });

  it('K8: the API answering (a usage fact) calls AnthropicDowns.up for the account', async () => {
    const ups: string[] = [];
    const orig = AnthropicDowns.prototype.up;
    AnthropicDowns.prototype.up = function (this: AnthropicDowns, account: string) { ups.push(account); return orig.call(this, account); };
    after.push(() => { AnthropicDowns.prototype.up = orig; });
    const { w, report } = await claudeWorld({
      turns: [{ steps: [{ text: 'the facts are gathered', usage: { input: 1200, output: 300 } }] }],
    });
    await w.d.start();
    assignCard(w);
    part(w, 'scheduler').kick();
    await until('the first turn reached the fake', () => (report()?.turns.length ?? 0) >= 1, 30_000);
    await until('AnthropicDowns.up(owner)', () => ups.includes('owner'), 15_000);
    assertFakeSawToken(report()!);
    tokenSweep(w);
  });

  it('K7: shutdown stops the live Claude process with the file handoff, closes its egress box, leaves the row running', async () => {
    const { w, report } = await claudeWorld({ turns: [{ steps: [{ text: 'SHUTDOWN-TEXT: two facts found' }, { sleepMs: 120_000 }] }] });
    await w.d.start();
    const root = assignCard(w);
    part(w, 'scheduler').kick();
    await until('the first turn reached the fake', () => (report()?.turns.length ?? 0) >= 1, 30_000);
    await new Promise((r) => setTimeout(r, 200));
    const claude = part(w, 'claude');
    assert.equal(claude.live().length, 1, 'one live Claude handle');
    const attemptId = claude.live()[0]!.attemptId;
    const boxes = (): string[] => {
      const d = path.join(w.p.egressRun, 'egress');
      return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.startsWith('claude-')) : [];
    };
    assert.ok(boxes().length >= 1, 'harness: the Claude line\'s egress box is open');
    const t0 = Date.now();
    await w.d.stop();
    assert.ok(Date.now() - t0 < 20_000, `stop() resolves promptly (${Date.now() - t0} ms)`);
    const rep = report()!;
    assert.ok(rep.signals.some((s) => s.signal === 'SIGTERM') || rep.exit !== null, 'the process was ended');
    assert.equal(rep.turns.filter((t) => t.priority === 'now').length, 0, 'no model handoff turn: a file stop');
    assert.deepEqual(boxes(), [], 'its egress box closed');
    const db = new DatabaseSync(w.p.db, { readOnly: true });
    try {
      const row = db.prepare('SELECT state, handoff FROM attempts WHERE id = ?').get(attemptId) as { state: string; handoff: string };
      assert.equal(row.state, 'running', 'left for the next start\'s replacement (G59)');
      const h = JSON.parse(row.handoff) as string;
      assert.ok(h.startsWith(HANDOFF_HEADER), h);
      assert.match(h, /SHUTDOWN-TEXT/);
      const facts = db.prepare('SELECT state FROM tasks WHERE root = ? AND node = ?').get(root, 'facts') as { state: string };
      assert.equal(facts.state, 'running', 'read from the db: the store closed with fleetd');
    } finally {
      db.close();
    }
    assertFakeSawToken(rep);
    tokenSweep(w);
  });

  it('K7: the order: the scheduler closes, then the Claude handle stops (file), before any other component', async () => {
    const w = await world({ dev: false, token: true });
    const { launched } = fakeClaudeLaunch(w);
    spy(w.log, Scheduler.prototype, 'close', 'scheduler.close');
    await w.d.start();
    assignCard(w);
    part(w, 'scheduler').kick();
    const spec = await until('facts launched on the ClaudeBackend', () => launched[0], 30_000);
    const starts = w.log.filter((l) => l.startsWith('start:')).map((l) => l.slice(6));
    await w.d.stop();
    const at = w.log.findIndex((l) => l.startsWith('handle.stop:'));
    assert.ok(at >= 0, `the Claude handle was stopped: ${JSON.stringify(w.log)}`);
    assert.deepEqual(w.log.filter((l) => l.startsWith('handle.stop:')), ['handle.stop:file'], 'file, never model (G444)');
    assert.ok(w.log.indexOf('scheduler.close') >= 0 && w.log.indexOf('scheduler.close') < at, 'the scheduler is closed first');
    assert.deepEqual(w.log.slice(0, at).filter((l) => l.startsWith('begin:')), [`begin:${starts.at(-1)}`, `begin:${starts.at(-2)}`],
      `only the scheduler's component and the jobs' had begun: ${JSON.stringify(w.log)}`);
    const db = new DatabaseSync(w.p.db, { readOnly: true });
    try {
      const r = db.prepare('SELECT state, handoff FROM attempts WHERE id = ?').get(spec.attemptId) as { state: string; handoff: string };
      assert.equal(r.state, 'running');
      assert.equal(JSON.parse(r.handoff), 'the shutdown handoff');
    } finally {
      db.close();
    }
  });
});
