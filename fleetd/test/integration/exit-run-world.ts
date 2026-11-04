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
// Reads of fleetd's state are read-only sqlite connections on <state>/fleetd.sqlite (WAL), and plain git on the
// bare clone; the test never writes either.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { PROTOCOL } from '../../src/socket/protocol.ts';
import { daemonDirs, pollUntil, startDaemon, waitExit, waitForSocket, type DaemonDirs, type Proc } from '../daemon/fixtures/proc.ts';
import { gitTry, scaf, testGitEnv } from '../helpers/git-repo.ts';
import { call } from '../helpers/socket-client.ts';
import { CARD, EXIT_MERGE, SCRATCH_FILES, stackConfig } from '../helpers/stack-config.ts';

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
  /** The judge's system prompt (replaces prompts/judge.md). */
  judgePrompt: string;
  /** The fact-gatherer's system prompt (replaces prompts/fact-gatherer.md). */
  factsPrompt: string;
  /** Called with the token as soon as it is stored, before fleetd starts (so a caller can redact its failures). */
  onToken?: (token: string) => void;
}

const MOD_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'mod');

/** The world's config for real Anthropic agents; returns the token as stored (read back for the sweep). */
async function anthropicConfig(configDir: string, a: AnthropicExitOpts, home: string): Promise<string> {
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
      session_id: `exit-run-${Date.now()}`, cwd: checkout, account: 'owner', kind: 'chat', protocol: PROTOCOL,
    });
    const d = ok(r, 'attach');
    return d.project === KEY && d.project_target === 'main' ? (d.attachment as string) : undefined;
  }, 15_000);
  return { root, dirs, proc, checkout, clone, attachment, key: o.key, ...(token !== undefined ? { token } : {}) };
}

/** create_task { template: software, input: <card> }: the card root and its implicit spec parent's root. */
export async function createCard(w: ExitWorld): Promise<{ cardRoot: number; specRoot: number }> {
  const d = ok(await call(w.dirs.socket, 'create_task', { attachment: w.attachment, template: 'software', input: CARD }), 'create_task');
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

/** cancel the card through the socket, then every leftover of both pipelines is removed (§4 Cleanup, G46). */
export async function cancelAndAssertClean(w: ExitWorld, cardRoot: number, specRoot: number, jobDirs: string[]): Promise<void> {
  const worktrees = [...tasksOf(w, cardRoot), ...tasksOf(w, specRoot)].map((t) => t.worktree)
    .concat(q<{ worktree: string | null }>(w, 'SELECT worktree FROM tasks WHERE id IN (?, ?)', cardRoot, specRoot).map((t) => t.worktree))
    .filter((x): x is string => x !== null);
  assert.ok(worktrees.length > 0, 'a worktree was recorded');
  ok(await call(w.dirs.socket, 'cancel', { attachment: w.attachment, task: cardRoot }), 'cancel');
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
