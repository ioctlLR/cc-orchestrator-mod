// Sub-item 4h: the Anthropic agent's launch line (src/anthropic/launch.ts; STEP-2-PLAN §2.8 4h, §3 Item 4 → 4h
// "line"; DESIGN §11a, §6 Sandboxes and Read-only types, §13's 2.1.318 block; SPIKE §14 items 1, 4, 5; G434, G441,
// G442, G443, G457; CLAUDE.md "never --bare and never --dangerously-skip-permissions").
//
// The line is read back with 4c's translateLine (the shape netLineSecret builds: mounts, `--new-session --chdir
// <cwd> --clearenv`, the plain `--setenv`s, `--args <fd>`, the forwarder, `--`, the command), so these tests run
// with no bwrap. The rules:
//
// L1  toolsFor (G434; D-P19(2): the fleet tools the type lists that classify.ts roleRefusal allows for the task, not
//     the fixed sets below): the type's built-ins, then the performer's stubs as `mcp__fleet__<name>` (check: fleet_verdict,
//     fleet_answer, fleet_escalate; produce: fleet_handoff, fleet_ask, fleet_escalate), then with `type.git` the four
//     git tools; 'none' (Haiku) is []. No name twice.
// L2  The command is `<claudeBin> -p` and exactly §11a's flags: `--setting-sources ""`, `--model <type.model>`,
//     `--system-prompt-file <promptFile>`, `--tools <toolsFor joined by ",">`, `--permission-mode dontAsk`,
//     `--max-turns <maxTurns>`, `--plugin-dir <modDir>`, `--strict-mcp-config`, `--settings <json>`, the stream-json
//     pair, `--include-partial-messages`, `--verbose`, and `--effort <e>` only when the type declares one. Never
//     `--bare`, `--resume`, `--dangerously-skip-permissions`, `--debug-file` (unless the test-only `debugFile` is
//     given), `--mcp-config`, `--system-prompt` or `--append-system-prompt`. `--settings` is exactly
//     `{ attribution: false, totalTokensReminder: "off", pluginConfigs: { fleet: { options: { role: "agent",
//     task: "<task id>", attempt: <n>, git: <bool> } } } }`.
// L3  The env inside is built from scratch (G443): exactly CLAUDE_CONFIG_DIR (the session's config dir), the six
//     CLAUDE_CODE_DISABLE_* = "1", HOME (the line's home), PATH=/usr/bin:/bin, LANG, TERM=dumb, netLine's four proxy
//     variables, GIT_DIR/GIT_WORK_TREE only with `type.git`, and CLAUDE_CODE_OAUTH_TOKEN only as the secret payload
//     (`--setenv\0CLAUDE_CODE_OAUTH_TOKEN\0<token>\0`, fd 3). No ANTHROPIC_*, NO_PROXY or fleetd variable leaks in,
//     whatever fleetd's own environment holds. The token (or any of its secretForms) is nowhere in argv.
// L4  egress: open('claude-<attemptId>-<session>', ['api.anthropic.com:443']) once; the box is the line's proxy and
//     its socket is what netLine binds at /run/fleet/egress.sock.
// L5  G441: configDir = <workers>/<task>/<n>/<seq>/, created empty, mode 0700; promptFile =
//     <workers>/<task>/<n>/<seq>.prompt.md holding the prompt exactly, outside the config dir; a second session (seq
//     2) gets a fresh dir and its own egress id.
// L6  G443 mounts: the worktree (also the cwd), the git dir and the clone's common dir (from the git dir's
//     `commondir`), the exchange dir, the prompt file, the claude binary and the mod dir read-only; the artifact dir
//     and the session config dir writable; the config dir and the socket dir masked; nothing writable but the two.
// L7  G457: a type with a non-empty `mcp` is refused (LineError 'mcp') before anything is opened or written.
//
// Gaps (proposed defaults, taken here): the proxy id uses the attempts row id (G441's "attempt is n" is for paths;
// the proxy's ids are global and n repeats across tasks); `egress` is Pick<EgressProxy, 'open'>; `home` and the
// test-only `debugFile` are added to buildLine's input; ClaudeLine gains `tools`; masks are pinned for the config
// and socket dirs only (`~/logins`, `~/run` exist only on a real home, and ESA's maskMounts skips a missing path);
// LANG is pinned present, not its value.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildLine, toolsFor, sessionPaths, LineError, SECRET_FD, type ClaudeLine } from '../../src/anthropic/launch.ts';
import type { FleetRole } from '../../src/policy/classify.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { SANDBOX_PROXY_SOCKET } from '../../src/sandbox/bwrap.ts';
import type { LaunchSpec } from '../../src/backends/types.ts';
import type { AgentType, FleetConfig } from '../../src/config/types.ts';
import { loadConfig } from '../../src/config/load.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { FAKE_TOKEN, translateLine } from '../helpers/fake-claude.ts';
import { FakeEgress } from './claude-rig.ts';

interface W {
  cfg: FleetConfig; p: Paths; egress: FakeEgress; claudeBin: string; modDir: string; home: string; root: string;
  dirs: { worktree: string; gitDir: string; common: string; artifacts: string; exchange: string };
}
let w: W;

/** `underHome`: production's layout, everything fleetd binds under the home (state ~/.cache/fleet, clones
 * ~/projects, the release ~/.local/share/fleet/current), as 7g's bwrap guard must allow (review-7g impl try 1). */
function world(o: { underHome?: boolean } = {}): W {
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, []);
  // mkdtemp, not tmpDir: tmpDir's `after` would attach to the beforeEach hook and remove the dir before the test.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-claude-line-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const base = o.underHome === true ? home : root;
  const state = o.underHome === true ? path.join(home, '.cache', 'fleet') : path.join(root, 'state');
  const common = o.underHome === true ? path.join(home, 'projects', 'clone') : path.join(root, 'clone');
  const dirs = {
    worktree: o.underHome === true ? path.join(state, 'worktrees', '7') : path.join(root, 'wt'), common,
    gitDir: path.join(common, 'worktrees', 'wt'),
    artifacts: path.join(state, 'tasks', '7', 'artifacts'), exchange: path.join(state, 'tasks', '7', 'exchange'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dirs.gitDir, 'commondir'), '../..\n');
  const configDir = o.underHome === true ? path.join(home, '.config', 'fleet') : path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const p = paths({ stateDir: state, configDir, socket: path.join(base, 'run', 'fleetd.sock'),
    ...(o.underHome === true ? { projects: path.join(home, 'projects') } : {}) });
  fs.mkdirSync(p.socketDir, { recursive: true });
  const release = o.underHome === true ? path.join(home, '.local', 'share', 'fleet', 'current') : root;
  const claudeBin = path.join(release, 'bin', 'claude');
  fs.mkdirSync(path.dirname(claudeBin), { recursive: true });
  fs.writeFileSync(claudeBin, '#!/bin/sh\n', { mode: 0o755 });
  const modDir = path.join(release, 'mod');
  fs.mkdirSync(modDir);
  return { cfg, p, egress: new FakeEgress(path.join(p.egressRun, 'egress')), claudeBin, modDir, home, root, dirs };
}

const type = (name: string): AgentType => {
  const t = w.cfg.agents.get(name);
  assert.ok(t, `the basic tree has ${name}`);
  return structuredClone(t);
};

function spec(t: AgentType, over: Partial<LaunchSpec> = {}): LaunchSpec {
  const task = { id: 7, root: 7, node: 'judge-tests', fn: 'check' } as unknown as TaskRow;
  return {
    task, attemptId: 41, attemptN: 2, type: t, account: 'owner', worktree: w.dirs.worktree, gitDir: w.dirs.gitDir,
    artifactDir: w.dirs.artifacts, exchangeDir: w.dirs.exchange, firstTurn: 'go', replacement: false, ...over,
  };
}

const PROMPT = 'You are the judge.\n\n# Skill: review\nRead carefully.\n';

function build(t: AgentType, o: { session?: number; maxTurns?: number; debugFile?: string; tools?: string[] } = {}): Promise<ClaudeLine> {
  return buildLine({
    spec: spec(t), tools: o.tools ?? toolsFor(t, JUDGE_CHECK), prompt: PROMPT, token: FAKE_TOKEN, paths: w.p,
    claudeBin: w.claudeBin, modDir: w.modDir, egress: w.egress, session: o.session ?? 1, maxTurns: o.maxTurns ?? 100,
    home: w.home, ...(o.debugFile !== undefined ? { debugFile: o.debugFile } : {}),
  });
}

/** The command's flags: `--x` → the value after it when it takes one, else true. */
const VALUED = new Set(['--setting-sources', '--model', '--system-prompt-file', '--tools', '--permission-mode', '--max-turns',
  '--plugin-dir', '--settings', '--input-format', '--output-format', '--effort', '--debug-file', '--mcp-config',
  '--system-prompt', '--append-system-prompt', '--resume']);
function flagsOf(command: string[]): Map<string, string | true> {
  const m = new Map<string, string | true>();
  for (let i = 1; i < command.length; i++) {
    const a = command[i]!;
    assert.ok(a.startsWith('-'), `a bare argument in the command: ${JSON.stringify(a)}`);
    assert.ok(!m.has(a), `${a} given twice`);
    if (VALUED.has(a)) { m.set(a, command[i + 1]!); i++; } else m.set(a, true);
  }
  return m;
}

/** bwrap's binds: [flag, src, dest]. */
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

beforeEach(() => { w = world(); });
afterEach(() => { fs.rmSync(w.root, { recursive: true, force: true }); });

/** D-P19(2): a judge's check and an agent's produce task (classify.ts FleetRole). */
const JUDGE_CHECK: FleetRole = { node: 'judge-tests', fn: 'check', performer: { kind: 'judge' } };
const PRODUCE: FleetRole = { node: 'facts', fn: 'produce', performer: { kind: 'agent' } };

describe('L1 toolsFor (G434; D-P19(2): from the type\'s list)', () => {
  const fleet = (names: string[]) => names.map((n) => `mcp__fleet__${n}`);
  const GIT = ['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status'];

  it('a judge (check, git): Read/Grep/Glob, the check stubs, the git tools', () => {
    const tools = toolsFor(type('judge'), JUDGE_CHECK);
    assert.deepEqual([...tools].sort(), ['Read', 'Grep', 'Glob', ...fleet(['fleet_verdict', 'fleet_escalate', ...GIT])].sort());
    assert.deepEqual(tools.slice(0, 3), ['Read', 'Grep', 'Glob'], 'the built-ins first, in the type\'s order');
    assert.equal(new Set(tools).size, tools.length, 'no name twice');
  });

  it('a producer (fact-gatherer, git): the produce stubs, never fleet_verdict or fleet_answer', () => {
    const tools = toolsFor(type('fact-gatherer'), PRODUCE);
    assert.deepEqual([...tools].sort(), ['Read', 'Grep', 'Glob', ...fleet(['fleet_handoff', 'fleet_ask', 'fleet_escalate', ...GIT])].sort());
  });

  it('D-P19(2): only the fleet tools the type lists, never a bare fleet name among the built-ins', () => {
    const t = type('judge');
    t.tools = t.tools.filter((n) => !GIT.includes(n));
    const tools = toolsFor(t, JUDGE_CHECK);
    assert.deepEqual([...tools].sort(), ['Read', 'Grep', 'Glob', ...fleet(['fleet_verdict', 'fleet_escalate'])].sort());
    assert.ok(!tools.some((n) => n.startsWith('fleet_')), tools.join(','));
  });

  it('D-P19(2): the role filters the list as the engine routes it (classify.ts roleRefusal)', () => {
    const t = type('judge');
    t.tools = [...t.tools, 'fleet_handoff', 'fleet_ask'];
    const offered = (r: FleetRole) => toolsFor(t, r).filter((n) => n.startsWith('mcp__') && !n.includes('_git_')).sort();
    assert.deepEqual(offered(PRODUCE), fleet(['fleet_handoff', 'fleet_ask', 'fleet_escalate']).sort(), 'a producer: never verdict or answer');
    assert.deepEqual(offered(JUDGE_CHECK), fleet(['fleet_verdict', 'fleet_ask', 'fleet_escalate']).sort(), 'a judge\'s check: no handoff, no answer');
    assert.deepEqual(offered({ node: 'review', fn: 'check', performer: { kind: 'agent' } }),
      fleet(['fleet_handoff', 'fleet_ask', 'fleet_escalate']).sort(), 'an agent\'s check (a reviewer): handoff with review, never verdict');
    assert.deepEqual(offered({ node: '@escalation', fn: 'check', performer: { kind: 'agent' } }),
      fleet(['fleet_verdict', 'fleet_ask', 'fleet_escalate']).sort(), 'an escalation rung (Fable): verdict, no handoff');
    assert.deepEqual(offered({ node: '@question', fn: 'check', performer: { kind: 'judge' } }),
      fleet(['fleet_answer', 'fleet_ask', 'fleet_escalate']).sort(), 'a question rung: answer, no verdict');
  });

  it('D-P19(2): fleet_ask is offered only when listed', () => {
    const t = type('fact-gatherer');
    t.tools = t.tools.filter((n) => n !== 'fleet_ask');
    assert.ok(!toolsFor(t, PRODUCE).includes('mcp__fleet__fleet_ask'));
  });

  it("'none' (Haiku) is []", () => {
    assert.deepEqual(toolsFor(type('haiku'), 'none'), []);
    assert.deepEqual(toolsFor(type('judge'), 'none'), [], 'none means none, whatever the type lists');
  });
});

describe('L2 the command and its flags (§11a)', () => {
  it('a judge: exactly §11a\'s flags, --effort as declared, the settings JSON', async () => {
    const t = type('judge');
    const line = await build(t);
    const tr = translateLine(line.argv, line.payload);
    assert.equal(tr.command[0], w.claudeBin);
    assert.equal(tr.command[1], '-p');
    const f = flagsOf(tr.command.slice(1));
    const want: [string, string | true][] = [
      ['--setting-sources', ''], ['--model', 'opus'], ['--system-prompt-file', line.promptFile],
      ['--tools', toolsFor(t, JUDGE_CHECK).join(',')], ['--permission-mode', 'dontAsk'], ['--max-turns', '100'],
      ['--plugin-dir', w.modDir], ['--strict-mcp-config', true], ['--input-format', 'stream-json'],
      ['--output-format', 'stream-json'], ['--include-partial-messages', true], ['--verbose', true], ['--effort', 'high'],
    ];
    for (const [k, v] of want) assert.equal(f.get(k), v, `${k}`);
    assert.ok(f.has('--settings'));
    const keys = [...f.keys()].sort();
    assert.deepEqual(keys, [...want.map(([k]) => k), '--settings'].sort(), 'no flag beyond §11a\'s');
    assert.deepEqual(JSON.parse(f.get('--settings') as string), {
      attribution: false, totalTokensReminder: 'off',
      pluginConfigs: { fleet: { options: { role: 'agent', task: '7', attempt: 2, git: true } } },
    });
    assert.deepEqual(line.tools, toolsFor(t, JUDGE_CHECK));
  });

  it('never --bare, --resume, --dangerously-skip-permissions, --debug-file, --mcp-config or a system prompt flag', async () => {
    const line = await build(type('judge'));
    const tr = translateLine(line.argv, line.payload);
    for (const bad of ['--bare', '--resume', '--dangerously-skip-permissions', '--debug-file', '--mcp-config',
      '--system-prompt', '--append-system-prompt', '--continue']) {
      assert.ok(!tr.command.includes(bad), `${bad} is on the line`);
    }
  });

  it('no --effort when the type declares none; git false in the settings without type.git; maxTurns passes through', async () => {
    const t = type('fable');
    delete t.git;
    const line = await build(t, { maxTurns: 7, tools: toolsFor(t, JUDGE_CHECK) });
    const f = flagsOf(translateLine(line.argv, line.payload).command.slice(1));
    assert.equal(f.has('--effort'), false);
    assert.equal(f.get('--model'), 'fable');
    assert.equal(f.get('--max-turns'), '7');
    assert.equal(JSON.parse(f.get('--settings') as string).pluginConfigs.fleet.options.git, false);
  });

  it('the test-only debugFile adds exactly --debug-file <path>', async () => {
    const dbg = path.join(w.p.workers, 'debug.log');
    const line = await build(type('judge'), { debugFile: dbg });
    const f = flagsOf(translateLine(line.argv, line.payload).command.slice(1));
    assert.equal(f.get('--debug-file'), dbg);
  });

  it('--tools "" when the tool list is empty (Haiku\'s shape, used by 4i)', async () => {
    const line = await build(type('judge'), { tools: [] });
    const f = flagsOf(translateLine(line.argv, line.payload).command.slice(1));
    assert.equal(f.get('--tools'), '');
  });
});

describe('L3 the environment and the token (§11a, G443, SPIKE §14 item 4)', () => {
  const saved: Record<string, string | undefined> = {};
  const POISON = { ANTHROPIC_API_KEY: 'sk-ant-api-POISON', ANTHROPIC_BASE_URL: 'http://evil', ANTHROPIC_CUSTOM_HEADERS: 'x: y',
    NO_PROXY: '*', no_proxy: '*', CLAUDE_CODE_SESSION_ID: 'leak', FLEETD_SECRET: 'leak' };
  beforeEach(() => { for (const [k, v] of Object.entries(POISON)) { saved[k] = process.env[k]; process.env[k] = v; } });
  afterEach(() => { for (const k of Object.keys(POISON)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('exactly §11a\'s and G443\'s variables, with git; the token only as the secret', async () => {
    const line = await build(type('judge'));
    const tr = translateLine(line.argv, line.payload);
    assert.deepEqual(tr.secretKeys, ['CLAUDE_CODE_OAUTH_TOKEN']);
    assert.equal(tr.fd, SECRET_FD);
    assert.deepEqual(line.payload, Buffer.from(`--setenv\0CLAUDE_CODE_OAUTH_TOKEN\0${FAKE_TOKEN}\0`, 'utf8'));
    const env = tr.env;
    assert.deepEqual(Object.keys(env).sort(), [
      'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy',
      'http_proxy', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS',
      'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'HOME', 'PATH', 'LANG', 'TERM',
    ].sort());
    assert.equal(env.CLAUDE_CONFIG_DIR, line.configDir);
    assert.equal(env.GIT_DIR, w.dirs.gitDir);
    assert.equal(env.GIT_WORK_TREE, w.dirs.worktree);
    for (const k of Object.keys(env).filter((x) => x.startsWith('CLAUDE_CODE_DISABLE_'))) assert.equal(env[k], '1', k);
    assert.equal(env.HOME, w.home);
    assert.equal(env.PATH, '/usr/bin:/bin');
    assert.equal(env.TERM, 'dumb');
    assert.ok(typeof env.LANG === 'string' && env.LANG.length > 0);
    assert.match(env.HTTPS_PROXY!, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, FAKE_TOKEN);
  });

  it('the token, in every form, is nowhere in argv; the plain env never holds it', async () => {
    const line = await build(type('judge'));
    for (const form of secretForms(FAKE_TOKEN)) {
      assert.ok(!line.argv.some((a) => a.includes(form)), `a form of the token is in argv: ${form}`);
    }
    const tr = translateLine(line.argv, line.payload);
    // translateLine merges the payload's env; the argv's own --setenv list must not name the key
    const i = line.argv.indexOf('--clearenv');
    const plainKeys: string[] = [];
    for (let j = i + 1; line.argv[j] === '--setenv'; j += 3) plainKeys.push(line.argv[j + 1]!);
    assert.ok(!plainKeys.includes('CLAUDE_CODE_OAUTH_TOKEN'));
    assert.ok(tr.env.CLAUDE_CODE_OAUTH_TOKEN === FAKE_TOKEN);
  });

  it('without type.git: no GIT_DIR, no GIT_WORK_TREE', async () => {
    const t = type('judge');
    delete t.git;
    const line = await build(t, { tools: toolsFor(t, JUDGE_CHECK) });
    const env = translateLine(line.argv, line.payload).env;
    assert.equal('GIT_DIR' in env, false);
    assert.equal('GIT_WORK_TREE' in env, false);
  });

  it('the token is in no file buildLine wrote (prompt, config dir)', async () => {
    const line = await build(type('judge'));
    assert.ok(!fs.readFileSync(line.promptFile, 'utf8').includes(FAKE_TOKEN));
    assert.deepEqual(fs.readdirSync(line.configDir), []);
  });
});

describe('L4 egress (A-S4)', () => {
  it('opens claude-<attemptId>-<session> allowing only api.anthropic.com:443; the box is the line\'s proxy, bound at the sandbox socket', async () => {
    const line = await build(type('judge'), { session: 3 });
    assert.deepEqual(w.egress.opened.map((o) => ({ id: o.id, allow: o.allow })), [{ id: 'claude-41-3', allow: ['api.anthropic.com:443'] }]);
    assert.equal(line.proxy.socket, w.egress.opened[0]!.socket);
    const b = bindsOf(line.argv).find((x) => x.dest === SANDBOX_PROXY_SOCKET);
    assert.ok(b, 'the proxy socket is bound in');
    assert.equal(b.src, fs.realpathSync(line.proxy.socket));
  });
});

describe('L5 paths (G441)', () => {
  it('config dir <workers>/<task>/<n>/<seq>/ (empty, 0700) and the prompt file beside it', async () => {
    const line = await build(type('judge'));
    const want = sessionPaths(w.p, 7, 2, 1);
    assert.deepEqual(want, { configDir: path.join(w.p.workers, '7', '2', '1'), promptFile: path.join(w.p.workers, '7', '2', '1.prompt.md') });
    assert.equal(line.configDir, want.configDir);
    assert.equal(line.promptFile, want.promptFile);
    assert.equal(fs.statSync(line.configDir).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(line.configDir), []);
    assert.equal(fs.readFileSync(line.promptFile, 'utf8'), PROMPT);
    assert.ok(!line.promptFile.startsWith(line.configDir + path.sep), 'the prompt file is outside the writable config dir');
  });

  it('a second session gets a fresh config dir and its own egress id', async () => {
    const a = await build(type('judge'), { session: 1 });
    const b = await build(type('judge'), { session: 2 });
    assert.notEqual(a.configDir, b.configDir);
    assert.equal(b.configDir, path.join(w.p.workers, '7', '2', '2'));
    assert.deepEqual(w.egress.opened.map((o) => o.id), ['claude-41-1', 'claude-41-2']);
  });
});

describe('L6 mounts (G443)', () => {
  it('read-only: worktree, git dir, common dir, exchange, prompt, binary, mod; writable: artifacts and the config dir only', async () => {
    const line = await build(type('judge'));
    const ro = roDests(line.argv);
    const rw = rwDests(line.argv);
    const real = (p: string) => fs.realpathSync(p);
    for (const p of [w.dirs.worktree, w.dirs.gitDir, w.dirs.common, w.dirs.exchange, line.promptFile, w.claudeBin, w.modDir]) {
      assert.ok(ro.includes(real(p)), `${p} is bound read-only`);
      assert.ok(!rw.includes(real(p)), `${p} is not writable`);
    }
    assert.deepEqual(rw.sort(), [real(w.dirs.artifacts), real(line.configDir)].sort(), 'nothing else writable');
    const tr = translateLine(line.argv, line.payload);
    assert.equal(tr.cwd, real(w.dirs.worktree));
  });

  it("production's layout, every fleetd bind under the home (~/.cache/fleet, ~/projects, the release): the line builds (review-7g impl try 1)", async () => {
    fs.rmSync(w.root, { recursive: true, force: true });
    w = world({ underHome: true });
    const line = await build(type('judge'));
    const ro = roDests(line.argv);
    for (const p of [w.dirs.worktree, w.dirs.gitDir, w.dirs.common, w.dirs.exchange, line.promptFile, w.claudeBin, w.modDir]) {
      assert.ok(ro.includes(fs.realpathSync(p)), `${p} is bound read-only`);
    }
    assert.deepEqual(rwDests(line.argv).sort(), [fs.realpathSync(w.dirs.artifacts), fs.realpathSync(line.configDir)].sort());
  });

  it('the config dir and the socket dir are masked', async () => {
    const line = await build(type('judge'));
    const t = tmpfsOf(line.argv);
    assert.ok(t.includes(fs.realpathSync(w.p.configDir)), 'the config dir is masked');
    assert.ok(t.includes(fs.realpathSync(w.p.socketDir)), 'the socket dir is masked');
  });
});

describe('L7 a type that declares mcp (G457)', () => {
  it('is refused before anything is opened or written', async () => {
    const t = type('judge');
    t.mcp = ['github:search'];
    await assert.rejects(build(t), (e: unknown) => e instanceof LineError && e.code === 'mcp');
    assert.deepEqual(w.egress.opened, []);
    assert.equal(fs.existsSync(path.join(w.p.workers, '7')), false);
  });
});
