// Step 2's exit run, the shared world (STEP-2-PLAN §3 9b "exit run", §6 G60; DESIGN §16 step 2). Not a test file.
// Used by test/integration/exit-run.int.test.ts (FakeRouter's scripted turns) and test/live/exit-run.live.test.ts
// (llama-router with Flash-Next).
//
// The world, in order:
//   1. A scratch repo (test/helpers/stack-config.ts SCRATCH_FILES: src/add.mjs and its node --test unit test).
//   2. A config dir from the stack (stackConfig: the real spec/software/qa templates and agent types, scripted/
//      for the Anthropic types, every local type on the flash profile, no project).
//   3. A dev fleetd spawned as test/daemon/fixtures/proc.ts does, on temp state, config and socket paths, with this
//      process's HOME (ESA finds pi at ~/.pi/agent/install; the jobs run in ESA's bwrap sandbox, as fleetd runs them).
//   4. `fleet project add <checkout> --account owner --source local --org exitrun --socket <sock>` as the owner
//      (2a's rework: the CLI calls project_add, then pushes main through git-remote-fleet), under a temp HOME.
//   5. projects/<key>.merge.json := EXIT_MERGE, written by the test (project_add writes none, G161), and an attach
//      from the checkout that answers project_target 'main' once the config watcher has loaded it.
//   With `anthropic` (4l, test/live/exit-run-anthropic.live.test.ts): every Anthropic type of the stack is put on
//      `--model haiku` with no effort and no skills, judge's and fact-gatherer's prompts are replaced by the test's,
//      the owner's token goes in by `fleet token set owner --config-dir <config>` with the given file on stdin (G454,
//      never argv), and fleetd starts with `--claude-bin` and `--mod-dir` (the repo's mod/). With a token on the
//      pipeline's account, scheduler/loop.ts's #launchAnthropic sends EVERY Anthropic node to ClaudeBackend (the
//      ScriptedBackend is reached only with no token), so facts runs on the real engine too: there is no way to keep
//      the hand-written fact sheet beside a real judge (gap reported by 4l; proposed: a per-type scripted override).
//      Since 3a (G501, G511) that override exists: under --dev a present <config>/scripted/<type>.json wins over the
//      token for the nodes it lists, so this default path keeps the stack's scripted fact-gatherer and judge files.
//   With `anthropic.realConfig` (3l, STEP-3-PLAN §3 3l; ruling 2026-11-05 evening "for L1, exit-run-world.ts must not
//      rewrite config.example's prompts and models"): agents/*.json and prompts/*.md stay exactly as the stack copied
//      them from config.example (models, effort, skills, max_turns, prompts); judgePrompt and factsPrompt are not
//      used. scripted/ keeps only the files named in `realConfig.keepScripted` (each type whose listed nodes stay
//      scripted, G501) plus `realConfig.scriptedFiles` (name → JSON text); every other type runs on the real engine.
//      G598: `realConfig.prompts` (file under prompts/ → text) and `realConfig.agents` (type → fields merged into its
//      agents/<type>.json, null deleting a field) override single files, so 4l's haiku run keeps a real engine.
//   G596 (the seam the implementer adds in src): fleetd logs ONE line per Anthropic attempt on the real engine, at the
//      attempt's end, a JSON log record carrying numeric fields `attempt` (the attempts row id) and `costUSD` (the
//      summed costUSD stand-in the meter was given for it, 0 when none). printUsage reads those lines from fleetd's
//      stdout and stderr, asserts one per real-engine attempt (ranOnEngine) and prints their sum (G507).
//      configureAnthropic is the config half alone (no CLI, no token), exported for the non-live test
//      exit-run-config.int.test.ts.
// Reads of fleetd's state are read-only sqlite connections on <state>/fleetd.sqlite (WAL), and plain git on the
// bare clone; the test never writes either.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import zlib from 'node:zlib';

import { secretForms } from '../../src/anthropic/redact.ts';
import { checkClaudeVersion } from '../../src/anthropic/version.ts';
import { PROTOCOL } from '../../src/socket/protocol.ts';
import { daemonDirs, pollUntil, startDaemon, waitExit, waitForSocket, type DaemonDirs, type Proc } from '../daemon/fixtures/proc.ts';
import { gitTry, scaf, testGitEnv } from '../helpers/git-repo.ts';
import { call } from '../helpers/socket-client.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import {
  CARD, EXIT_MERGE, FIX_MODEL, FLASH, IMPLEMENT_MODEL, SCRATCH_FILES, TEST_FILE, TEST_V1, TEST_V2, TEST_WRITER_MARK, lineCount, stackConfig,
} from '../helpers/stack-config.ts';
import { filesUnder, procFiles } from './claude-world.ts';

export const KEY = 'local/exitrun/scratch';
const FLEET = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'fleet.ts');
const TSX = import.meta.resolve('tsx');
const ROOT_PREFIX = path.join(os.tmpdir(), 'fexit-');
export const READY_MS = 30_000;

/** Why the exit run cannot run on this host, or false. */
export function preflight(): string | false {
  let name: string;
  try { name = os.userInfo().username; } catch (e) { return `os.userInfo() failed: ${(e as Error).message}`; }
  const r = spawnSync('getent', ['passwd', name], { encoding: 'utf8', timeout: 5000 });
  const uid = Number((r.stdout ?? '').split(':')[2]);
  if (r.status !== 0 || uid !== process.getuid!()) return `getent passwd ${name} does not give this process's uid`;
  if (Buffer.byteLength(path.join(`${ROOT_PREFIX}XXXXXX`, 'run', 'fleetd.sock')) >= 100) return `the socket path under ${os.tmpdir()} is too long`;
  const cur = path.join(os.homedir(), '.pi', 'agent', 'install', 'current-version');
  if (!fs.existsSync(cur)) return `pi is not installed (no ${cur}; the daemon resolves pi as ESA does, FLEET_PI_BIN is not read)`;
  const b = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  if (b.status !== 0) return `bwrap cannot run here (exit ${String(b.status)}): fleetd's ESA jobs run sandboxed`;
  return false;
}

export interface ExitWorld {
  root: string; dirs: DaemonDirs; proc: Proc; checkout: string; clone: string; attachment: string;
  /** The router key, so a test can assert it never appears. */
  key: string;
  /** With `anthropic`: the token as the world's config dir holds it, so a test can sweep for it. */
  token?: string;
}

/** startExitWorld's `anthropic` option: real Anthropic agents (see the header). */
export interface AnthropicExitOpts {
  /** The real claude (its --version must pass G442's check, or fleetd refuses every Anthropic launch). */
  claudeBin: string;
  /** A file holding the account's token, fed to `fleet token set` on stdin. */
  tokenFile: string;
  /** The judge's system prompt (replaces prompts/judge.md). Required without realConfig, unused with it. */
  judgePrompt?: string;
  /** The fact-gatherer's system prompt (replaces prompts/fact-gatherer.md). Required without realConfig, unused with it. */
  factsPrompt?: string;
  /** 3l: config.example's types and prompts as they are (see the header). */
  realConfig?: RealConfig;
  /** Called with the token as soon as it is stored, before fleetd starts (so a caller can redact its failures). */
  onToken?: (token: string) => void;
}

/** startExitWorld's `anthropic.realConfig` (3l). */
export interface RealConfig {
  /** Type names whose <config>/scripted/<type>.json is kept (e.g. ['fact-gatherer', 'judge'] for L3); [] for none. */
  keepScripted: string[];
  /** Extra scripted files written after the sweep: file name (e.g. 'fable.json') → its JSON text. */
  scriptedFiles?: Record<string, string>;
  /** G598: prompts/<name> → text, replacing config.example's file (e.g. { 'judge.md': ... }). */
  prompts?: Record<string, string>;
  /** G598: agent type → fields merged into agents/<type>.json; a null value deletes the field. */
  agents?: Record<string, Record<string, unknown>>;
}

const MOD_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'mod');

/** The config half of `anthropic` (see the header): the types and prompts, and scripted/ under realConfig. */
export function configureAnthropic(configDir: string, a: Pick<AnthropicExitOpts, 'judgePrompt' | 'factsPrompt' | 'realConfig'>): void {
  if (a.realConfig !== undefined) {
    const dir = path.join(configDir, 'scripted');
    const keep = new Set(a.realConfig.keepScripted.map((t) => `${t}.json`));
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (f.endsWith('.json') && !keep.has(f)) fs.rmSync(path.join(dir, f));   // cite files (fact-sheet.md) stay
    }
    for (const [name, text] of Object.entries(a.realConfig.scriptedFiles ?? {})) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    for (const [name, text] of Object.entries(a.realConfig.prompts ?? {})) fs.writeFileSync(path.join(configDir, 'prompts', name), text);
    for (const [type, fields] of Object.entries(a.realConfig.agents ?? {})) {
      const file = path.join(configDir, 'agents', `${type}.json`);
      const t = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [k, v] of Object.entries(fields)) { if (v === null) delete t[k]; else t[k] = v; }
      fs.writeFileSync(file, `${JSON.stringify(t, null, 2)}\n`);
    }
    return;
  }
  assert.ok(a.judgePrompt !== undefined && a.factsPrompt !== undefined, 'anthropic without realConfig needs judgePrompt and factsPrompt');
  const agents = path.join(configDir, 'agents');
  for (const f of fs.readdirSync(agents).filter((n) => n.endsWith('.json'))) {
    const file = path.join(agents, f);
    const t = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (typeof t.model !== 'string') continue;   // a local type (profile)
    t.model = 'haiku';
    delete t.effort;
    t.skills = [];
    fs.writeFileSync(file, `${JSON.stringify(t, null, 2)}\n`);
  }
  fs.writeFileSync(path.join(configDir, 'prompts', 'judge.md'), a.judgePrompt);
  fs.writeFileSync(path.join(configDir, 'prompts', 'fact-gatherer.md'), a.factsPrompt);
}

/** The world's config for real Anthropic agents; returns the token as stored (read back for the sweep). */
async function anthropicConfig(configDir: string, a: AnthropicExitOpts, home: string): Promise<string> {
  configureAnthropic(configDir, a);
  const fd = fs.openSync(a.tokenFile, 'r');
  let r: { code: number | null; out: string; err: string };
  try {
    r = await cli(['token', 'set', 'owner', '--config-dir', configDir], home, fd);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(r.code, 0, `fleet token set: ${r.err}`);
  const tf = path.join(configDir, 'accounts', 'owner.token');
  assert.equal(fs.statSync(tf).mode & 0o777, 0o600, 'owner.token is 0600');
  const token = fs.readFileSync(tf, 'utf8').trim();
  a.onToken?.(token);
  assert.ok(!`${r.out}${r.err}`.includes(token), 'fleet token set printed the token');
  return token;
}

/** A read-only look at fleetd's db. */
export function q<T>(w: ExitWorld, sql: string, ...args: (string | number)[]): T[] {
  const db = new DatabaseSync(path.join(w.dirs.state, 'fleetd.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
}

export const git = (dir: string, ...args: string[]): string => {
  const r = gitTry(dir, args);
  assert.equal(r.status, 0, `git ${args.join(' ')} in ${dir}: ${r.stderr}`);
  return r.stdout.trim();
};
export const refsOf = (dir: string, ...pats: string[]): string[] =>
  gitTry(dir, ['for-each-ref', '--format=%(refname)', ...pats]).stdout.split('\n').filter((l) => l !== '');

function ok(r: { status: number; json: any; text: string }, what: string): any {
  assert.equal(r.status, 200, `${what}: ${r.status} ${r.text}`);
  assert.equal(r.json?.ok, true, `${what}: ${r.text}`);
  return r.json.data;
}

async function cli(args: string[], home: string, stdin: 'ignore' | number = 'ignore'): Promise<{ code: number | null; out: string; err: string }> {
  const env: NodeJS.ProcessEnv = { ...testGitEnv(), HOME: home, LANG: 'C.UTF-8', PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  const child = spawn(process.execPath, ['--import', TSX, FLEET, ...args], { env, stdio: [stdin, 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => { out += d; });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => { err += d; });
  const code = await new Promise<number | null>((resolve) => child.on('close', (c) => resolve(c)));
  return { code, out, err };
}

export async function startExitWorld(o: { routerUrl: string; key: string; pollMs?: number; anthropic?: AnthropicExitOpts }): Promise<ExitWorld> {
  const root = fs.realpathSync(fs.mkdtempSync(ROOT_PREFIX));
  const checkout = scaf(path.join(root, 'src', 'scratch'), { files: SCRATCH_FILES }).dir;
  const dirs = daemonDirs(root);
  stackConfig(dirs.config, { routerUrl: o.routerUrl, key: o.key, flashOnly: true, ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}) });
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const token = o.anthropic !== undefined ? await anthropicConfig(dirs.config, o.anthropic, home) : undefined;
  const extra = ['--dev', ...(o.anthropic !== undefined ? ['--claude-bin', o.anthropic.claudeBin, '--mod-dir', MOD_DIR] : [])];
  const proc = startDaemon(dirs, { extra });
  await waitForSocket(proc, dirs.socket, READY_MS);

  const add = await cli(['project', 'add', checkout, '--account', 'owner', '--source', 'local', '--org', 'exitrun', '--socket', dirs.socket], home);
  assert.equal(add.code, 0, `fleet project add: ${add.err}`);
  assert.match(add.out, new RegExp(`project ${KEY}: remote fleet = fleet::${KEY}, main pushed`));
  const clone = path.join(dirs.state, 'projects', ...KEY.split('/'));
  assert.equal(git(clone, 'rev-parse', 'refs/heads/main'), git(checkout, 'rev-parse', 'HEAD'), 'main reached fleetd\'s clone');

  const mergeFile = path.join(dirs.config, 'projects', `${KEY}.merge.json`);
  assert.ok(fs.existsSync(path.join(dirs.config, 'projects', `${KEY}.json`)), 'project_add wrote the project file');
  fs.writeFileSync(mergeFile, `${JSON.stringify(EXIT_MERGE, null, 2)}\n`);
  const attachment = await pollUntil(proc, 'an attach answering project_target main', async () => {
    const r = await call(dirs.socket, 'attach', {
      session_id: `exit-run-${Date.now()}`, cwd: checkout, account: 'owner', protocol: PROTOCOL,
    });
    const d = ok(r, 'attach');
    return d.project === KEY && d.project_target === 'main' ? (d.attachment as string) : undefined;
  }, 15_000);
  return { root, dirs, proc, checkout, clone, attachment, key: o.key, ...(token !== undefined ? { token } : {}) };
}

/** create_task { template: software, input: <card> }: the card root and its implicit spec parent's root. */
export async function createCard(w: ExitWorld, over: Record<string, unknown> = {}): Promise<{ cardRoot: number; specRoot: number }> {
  const d = ok(await call(w.dirs.socket, 'create_task', { attachment: w.attachment, template: 'software', input: CARD, ...over }), 'create_task');
  const cardRoot = d.root as number;
  const spec = q<{ root: number }>(w, 'SELECT t.root FROM pipelines p JOIN tasks t ON t.id = p.parent_task WHERE p.root = ?', cardRoot);
  assert.equal(spec.length, 1, 'the card has its implicit spec parent (G5)');
  return { cardRoot, specRoot: spec[0]!.root };
}

/** Waits for the card's gate commit (pipelines.last_gate_commit). */
export async function gateCommit(w: ExitWorld, cardRoot: number, ms: number): Promise<string> {
  return pollUntil(w.proc, `card ${cardRoot}'s gate commit`, () =>
    q<{ c: string | null }>(w, 'SELECT last_gate_commit AS c FROM pipelines WHERE root = ?', cardRoot)[0]?.c ?? undefined, ms);
}

export interface TaskFact { id: number; node: string; state: string; seq: number; worktree: string | null }
export const tasksOf = (w: ExitWorld, root: number): TaskFact[] =>
  q<TaskFact>(w, 'SELECT id, node, state, seq, worktree FROM tasks WHERE root = ? AND id != ? ORDER BY seq', root, root);
export interface AttemptFact { id: number; task: number; n: number; state: string; endpoint: string; model: string }
export const attemptsOfNode = (w: ExitWorld, root: number, node: string): AttemptFact[] =>
  q<AttemptFact>(w, `SELECT a.id, a.task, a.n, a.state, a.endpoint, a.model FROM attempts a JOIN tasks t ON t.id = a.task
    WHERE t.root = ? AND t.node = ? ORDER BY a.id`, root, node);
export const snapshotsOf = (w: ExitWorld, attempt: number): { ref: string; tree: string }[] =>
  q(w, 'SELECT ref, tree FROM snapshots WHERE attempt = ? ORDER BY seq', attempt);

/** The gate commit on fleet/<root>: fleetd's trailers (G44: Fleet-Task, Fleet-Root, Fleet-Gate, Fleet-Db). */
export function assertGateCommit(w: ExitWorld, cardRoot: number, commit: string, gateTask: number): void {
  assert.equal(git(w.clone, 'rev-parse', `refs/heads/fleet/${cardRoot}`), commit, `the commit is fleet/${cardRoot}'s head`);
  const body = git(w.clone, 'log', '-1', '--format=%B', commit);
  for (const re of [new RegExp(`^Fleet-Task: ${gateTask}$`, 'm'), new RegExp(`^Fleet-Root: ${cardRoot}$`, 'm'), /^Fleet-Gate: judge-tests$/m, /^Fleet-Db: \S+$/m]) {
    assert.match(body, re, `the gate commit's trailers:\n${body}`);
  }
  assert.equal(git(w.clone, 'log', '-1', '--format=%P', commit), git(w.clone, 'rev-parse', 'refs/heads/main'), 'one parent: the card branch\'s start');
  assert.equal(git(w.clone, 'log', '-1', '--format=%ae', commit), 'fleetd@localhost', 'authored by fleetd (G43)');
}

/** A fresh attachment: the tests never poll, so w.attachment lapses after attachment_expiry_polls × poll_interval_ms
 * (15 s by default), shorter than a real-engine run. The mod likewise attaches again on a 410. */
export async function attachAgain(w: ExitWorld): Promise<string> {
  const d = ok(await call(w.dirs.socket, 'attach', { session_id: `exit-run-${Date.now()}`, cwd: w.checkout, account: 'owner', protocol: PROTOCOL }), 'attach');
  return d.attachment as string;
}

/** cancel the card through the socket, then every leftover of both pipelines is removed (§4 Cleanup, G46). */
export async function cancelAndAssertClean(w: ExitWorld, cardRoot: number, specRoot: number, jobDirs: string[]): Promise<void> {
  const worktrees = [...tasksOf(w, cardRoot), ...tasksOf(w, specRoot)].map((t) => t.worktree)
    .concat(q<{ worktree: string | null }>(w, 'SELECT worktree FROM tasks WHERE id IN (?, ?)', cardRoot, specRoot).map((t) => t.worktree))
    .filter((x): x is string => x !== null);
  assert.ok(worktrees.length > 0, 'a worktree was recorded');
  ok(await call(w.dirs.socket, 'cancel', { attachment: await attachAgain(w), task: cardRoot }), 'cancel');
  const pats = [`refs/heads/fleet/${cardRoot}`, `refs/fleet/${cardRoot}/`, `refs/heads/fleet/spec/${specRoot}`, `refs/fleet/${specRoot}/`];
  await pollUntil(w.proc, 'cleanup after the cancel', () => {
    const left = [...refsOf(w.clone, ...pats), ...worktrees.filter((d) => fs.existsSync(d)), ...jobDirs.filter((d) => fs.existsSync(d))];
    return left.length === 0 ? true : undefined;
  }, 60_000);
  const states = q<{ root: number; state: string }>(w, 'SELECT root, state FROM pipelines WHERE root IN (?, ?) ORDER BY root', cardRoot, specRoot);
  assert.deepEqual(states.map((s) => s.state), ['cancelled', 'cancelled'], JSON.stringify(states));
  const open = tasksOf(w, cardRoot).filter((t) => !['done', 'cancelled', 'failed'].includes(t.state));
  assert.deepEqual(open, [], 'no task of the card is left open');
  const completions = q<{ root: number }>(w, `SELECT i.root FROM issue_events e JOIN issues i ON i.id = e.issue
    WHERE e.kind = 'completion' AND i.root IN (?, ?)`, cardRoot, specRoot);
  assert.ok(completions.length >= 1, 'G99: the cancelled direct pipeline is a completion for its account (card or spec root)');
}

/** SIGTERM: exit 0 promptly (R22: the lease pool's requeue timer does not hold the process). */
export async function stopWorld(w: ExitWorld): Promise<void> {
  assert.ok(w.proc.child.kill('SIGTERM'));
  const exit = await waitExit(w.proc, 15_000);
  assert.deepEqual(exit, { code: 0, signal: null }, w.proc.stderr().slice(-4000));
  assert.equal(`${w.proc.stdout()}${w.proc.stderr()}`.includes(w.key), false, 'the router key never appears in fleetd\'s output');
}

// ---- 3l: the live files' shared parts (test/live/{exit-run-opus,spec-run,fable-rung}.live.test.ts) ----

/** The real claude for a live run: FLEET_CLAUDE_BIN, else ~/.local/bin/claude. */
export const liveClaudeBin = (): string => process.env.FLEET_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');

/**
 * G470, G494: why a live exit-run-world file is skipped, or false. FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (a
 * regular file; fed to `fleet token set` on stdin, never argv) for every file; FLEET_LIVE_FABLE=1 on top with `fable`.
 * The env checks come first, so a run without them never touches claude, bwrap or pi.
 */
export async function liveAnthropicSkip(label: string, o: { fable?: boolean } = {}): Promise<string | false> {
  if (process.env.FLEET_LIVE_ANTHROPIC !== '1') return `${label}: set FLEET_LIVE_ANTHROPIC=1 and FLEET_LIVE_TOKEN_FILE (usually ~/.config/fleet/accounts/owner.token) to run it against the real API`;
  if (o.fable === true && process.env.FLEET_LIVE_FABLE !== '1') return `${label}: Fable is gated separately (G494): set FLEET_LIVE_FABLE=1 as well`;
  const tf = process.env.FLEET_LIVE_TOKEN_FILE ?? '';
  if (tf === '') return `${label}: set FLEET_LIVE_TOKEN_FILE to a file holding the dev account's token (it is fed to \`fleet token set\` on stdin)`;
  try {
    if (!fs.statSync(tf).isFile()) return `${label}: FLEET_LIVE_TOKEN_FILE (${tf}) is not a regular file`;
  } catch (e) {
    return `${label}: FLEET_LIVE_TOKEN_FILE (${tf}) cannot be read: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
  }
  const v = await checkClaudeVersion(liveClaudeBin());
  if (!v.ok) return `${label}: ${liveClaudeBin()}: ${v.reason} (set FLEET_CLAUDE_BIN)`;
  const pre = preflight();
  return pre === false ? false : `${label}: ${pre}`;
}

/**
 * A FakeRouter front for the local test-writer (no GPU): its first session writes TEST_V1, any later one (after a
 * send-back, or a replacement session: either is fine under G496) TEST_V2, then hands off citing the file. Every other local request (implement after a gate commit, a
 * card's tests in L2) gets a slow 'not now', so nothing past the point a run asserts makes progress.
 */
export async function liveRouter(): Promise<{ front: RouterFake; key: string }> {
  const front = new RouterFake();
  const key = randomBytes(16).toString('hex');
  front.router.apiKey = key;
  front.router.models = [FLASH, IMPLEMENT_MODEL, FIX_MODEL].map((id) => ({ id, context_length: 131_072 }));
  front.router.resident = FLASH;
  let sessions = 0;
  front.router.script = ((req: { body: any; allText: string }) => {
    if (!req.allText.includes(TEST_WRITER_MARK)) return { text: 'not now', delayMs: 20_000 };
    const assistant = (req.body?.messages ?? []).filter((m: { role?: string }) => m.role === 'assistant').length;
    if (assistant === 0) sessions++;
    const body = sessions <= 1 ? TEST_V1 : TEST_V2;
    if (assistant === 0) return { tools: [{ name: 'write', arguments: { path: TEST_FILE, content: body } }] };
    return {
      tools: [{
        name: 'fleet_handoff',
        arguments: {
          outcome: 'done', summary: `Wrote ${TEST_FILE}; red until sub() exists. Run: node --test`,
          citations: [{ header: 'The tests for sub()', citations: [{ path: TEST_FILE, lines: [[1, lineCount(body)]] }] }],
        },
      }],
    };
  }) as typeof front.router.script;
  await front.start();
  return { front, key };
}

/** The token in no file under the state dir (gunzipped where gzip), no /proc/<pid>/cmdline and no fleetd output. */
export function assertNoToken(w: ExitWorld, token: string): void {
  const forms = secretForms(token);
  const has = (s: string): boolean => forms.some((f) => s.includes(f));
  for (const f of filesUnder(w.dirs.state)) {
    const raw = fs.readFileSync(f);
    let text = raw.toString('latin1');
    if (f.endsWith('.gz')) { try { text = zlib.gunzipSync(raw).toString('latin1'); } catch { /* not gzip */ } }
    assert.ok(!has(text), `a file under the state dir carries the token: ${f}`);
  }
  assert.deepEqual(procFiles('cmdline').filter(([, b]) => has(b.toString('latin1'))).map(([pid]) => pid), [], 'a /proc/*/cmdline holds the token');
  assert.ok(!has(`${w.proc.stdout()}${w.proc.stderr()}`), 'fleetd\'s output carries the token');
}

/**
 * G507, G596: the meter's rows for the owner and the summed costUSD, printed as one `USAGE <label> costUSD=<sum> <json>`
 * line for the orchestrator to record. The cost comes from fleetd's per-attempt log lines (the G596 seam in the
 * header): exactly one per attempt that ran on the real engine, else this fails naming the attempts.
 */
export async function printUsage(w: ExitWorld, label: string): Promise<void> {
  const rows = q(w, `SELECT model, span_s, window_start, input, output, cache_read, cache_write, weighted FROM usage
    WHERE account = 'owner' ORDER BY model, span_s, window_start`);
  const costLines = (): Map<number, number[]> => {
    const costs = new Map<number, number[]>();
    for (const line of `${w.proc.stdout()}\n${w.proc.stderr()}`.split('\n')) {
      let r: unknown;
      try { r = JSON.parse(line); } catch { continue; }
      const { attempt, costUSD } = (r ?? {}) as { attempt?: unknown; costUSD?: unknown };
      if (typeof attempt === 'number' && typeof costUSD === 'number') costs.set(attempt, [...(costs.get(attempt) ?? []), costUSD]);
    }
    return costs;
  };
  const real = q<{ id: number }>(w, 'SELECT id FROM attempts ORDER BY id').map((a) => a.id).filter((id) => ranOnEngine(w, id));
  // The line comes when the process exits, up to OUTCOME_TERM_MS + KILL_AFTER_TERM_MS after its outcome (3l L2: a
  // cancel right after a verdict reached here first). Wait that long, then assert.
  await pollUntil(w.proc, 'a cost line for every real attempt', () => real.every((id) => costLines().has(id)) ? true : undefined, 30_000)
    .catch(() => undefined);
  const costs = costLines();
  assert.deepEqual(real.filter((id) => costs.get(id)?.length !== 1), [],
    `G596: one costUSD line per real-engine attempt (attempt → lines): ${JSON.stringify([...costs])}, real: ${JSON.stringify(real)}`);
  const usd = real.reduce((n, id) => n + costs.get(id)![0]!, 0);
  process.stdout.write(`USAGE ${label} costUSD=${usd.toFixed(4)} ${JSON.stringify(rows)}\n`);
}

/** L1, L2: no real Fable unless FLEET_LIVE_FABLE (L3): a scripted @escalation answer for type fable (G501). */
export const NO_FABLE = JSON.stringify({
  '@escalation': [0, 1, 2].map(() => ({ verdict: { decision: 'escalate', notes: 'scripted: no Fable in this live run' } })),
});

/** The tool_calls rows of an attempt (the gate's record; is_error from the engine's tool_result). */
export interface CallFact { tool: string; input: string | null; verdict: string | null; rule: string | null; is_error: number | null }
export const callsOf = (w: ExitWorld, attempt: number): CallFact[] =>
  q<CallFact>(w, 'SELECT tool, input, verdict, rule, is_error FROM tool_calls WHERE attempt = ? ORDER BY id', attempt);
/** Whether an attempt ran on the real engine: a ClaudeBackend session row (a scripted answer writes none, and an
 *  ESA job's carries esa_job). Scripted and real Anthropic attempts both record endpoint 'anthropic'. */
export const ranOnEngine = (w: ExitWorld, attempt: number): boolean =>
  q(w, 'SELECT id FROM sessions WHERE attempt = ? AND esa_job IS NULL AND engine_session_id IS NOT NULL', attempt).length > 0;

/** The mod's tool names arrive as mcp__fleet__<name> from the engine. */
export const isTool = (tool: string, name: string): boolean => tool === name || tool.endsWith(`__${name}`);
