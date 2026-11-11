// 2a rework: `fleet project add` as a client of fleetd (G133 ruling; DESIGN §2b Projects and "Git
// through fleetd"; 2a-rework-seams.md "fleet project add (CLI)").
//
//   fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]
//
// Spawned as `node --import tsx fleetd/src/cli/fleet.ts project add ...` with a clean environment
// (PATH, HOME a temp dir, LANG; FLEET_SOCKET only where a row sets it) against an in-process
// SocketServer: the real `project_add` call and `git_stream` route (wired as test/git/stream.test.ts
// wires them), a fake peerCred counting connections. The child's PATH does not hold the helper's
// shim dir: the CLI puts `fleetd/bin` first for its own push. What fleetd writes is pinned in
// test/git/project-create.test.ts, the owner's reads and the key in test/git/checkout.test.ts.
//
// Seam: the `fleet` user's home is looked up with `getent passwd fleet`, found on PATH; each test puts
// a fake `getent` first (by default "no such user", exit 2; with `fleetUser`, a passwd line whose home
// is a temp dir), logging its arguments.
//
// Rules pinned here that the docs leave implicit:
//   - exit 0 ok; 2 a usage error (no checkout, no --account, a flag with no value, an unknown flag,
//     two checkouts, and the gone --state-dir and --config-dir); 1 a refusal; a bad --source value is
//     1 or 2. Every failure has a message on stderr and no stack trace.
//   - the socket: --socket, else FLEET_SOCKET, else `<fleet home>/run/fleetd.sock`; none of them and
//     no `fleet` user → exit 1 after `getent passwd fleet`, with nothing sent.
//   - a refusal decided on the owner side (usage, not a checkout, an existing `fleet` remote whose url
//     or pushurl is not `fleet::<key>`) opens no connection to fleetd and leaves the checkout's
//     `.git/config` byte-identical. fleetd's refusal (an unknown account) is exit 1 with fleetd's
//     message, and the checkout gets no remote.
//   - success prints `project <key>: remote fleet = fleet::<key>, <branch> pushed|already there`;
//     afterwards the checkout's remote `fleet` is `fleet::<key>` (no pushurl), the clone holds the
//     current branch at the checkout's HEAD and no other ref, and a later plain `git push fleet <branch>` with FLEET_SOCKET set
//     and the shim on PATH works. A re-run is exit 0, `already there`, moves nothing and changes
//     neither the project file nor the checkout's config.
//   - a push that fails after the project was created is exit 1, naming `git push fleet <branch>`.
//   - the owner's `~/.gitconfig` is byte-identical afterwards.
//
// Until src/socket/handlers/project-add.ts exists this file fails to import.

import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { SocketServer } from '../../src/socket/server.ts';
import { projectAddCall } from '../../src/socket/handlers/project-add.ts';
import { projectRemoveCall } from '../../src/socket/handlers/project-remove.ts';
import { projectMergeJsonCall } from '../../src/socket/handlers/project-merge-json.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { PeerCred } from '../../src/socket/protocol.ts';
import { realClock } from '../../src/util/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore } from '../helpers/store.ts';
import { FLEET_UID, PEERS, loadHarnessConfig, staticSource } from '../helpers/socket-client.ts';
import { scaf, sh, gitTry, gitAsync, commit, assertGitThroughFleetd, helperEnv, hooksDir } from '../helpers/git-repo.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const FLEET = path.join(REPO, 'fleetd', 'src', 'cli', 'fleet.ts');
const USER = os.userInfo().username;
// Resolved here, so a child started in another cwd still finds tsx.
const TSX = import.meta.resolve('tsx');
const GITCONFIG_BODY = '[user]\n\tname = Owner Person\n\temail = owner@home.invalid\n';

before(() => { assertGitThroughFleetd(); });

const children = new Set<ChildProcess>();
const servers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  children.clear();
  for (const close of servers.splice(0)) await close();
});
after(() => { for (const c of children) c.kill('SIGKILL'); });

interface Ctx {
  root: string; home: string; checkout: string; head: string; gitconfig: string;
  bin: string; getentCalls: string; fleetHome: string;
  p: Paths; configDir: string; socket: string;
  /** Connections fleetd saw; the peer each reports; the peer once a project_add has answered (if set). */
  conns: number; peer: PeerCred; afterAdd?: PeerCred;
}

/** `fleetUser`: the fake getent knows `fleet` (home `<root>/fleet-home`), and fleetd listens at its `run/fleetd.sock`. */
async function setup(o: { origin?: string; fleetUser?: boolean } = {}): Promise<Ctx> {
  const root = tmpDir();
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const gitconfig = path.join(home, '.gitconfig');
  fs.writeFileSync(gitconfig, GITCONFIG_BODY);
  const fleetHome = path.join(root, 'fleet-home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const getentCalls = path.join(root, 'getent-calls');
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(bin, 'getent'), [
    '#!/bin/sh', `echo "$*" >> ${q(getentCalls)}`,
    o.fleetUser ? `if [ "$1" = passwd ] && [ "$2" = fleet ] && [ $# -eq 2 ]; then echo ${q(`fleet:x:9999:9999:fleet:${fleetHome}:/bin/sh`)}; exit 0; fi` : '',
    'exit 2', '',
  ].join('\n'), { mode: 0o755 });

  const cfg = loadHarnessConfig(root);
  const configDir = path.join(root, 'config');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const socket = o.fleetUser ? path.join(fleetHome, 'run', 'fleetd.sock') : path.join(root, 'run', 'fleetd.sock');
  const p = paths({ stateDir: state, configDir, socket, projects: path.join(state, 'projects') });
  await ensureGitconfig(p);
  const r = scaf(path.join(root, 'src', 'widget'), { files: { 'a.txt': 'a\n' }, origin: o.origin });
  const c: Ctx = { root, home, checkout: r.dir, head: r.head, gitconfig, bin, getentCalls, fleetHome, p, configDir, socket, conns: 0, peer: PEERS.owner };
  const store = memoryStore(realClock);
  // Wrapped so a test can switch the peer once project_add has answered (the helper's stream comes after).
  const add = projectAddCall({ paths: p, configDir, config: () => cfg });
  const deps = {
    store, config: staticSource(cfg), clock: realClock, fleetUid: FLEET_UID, dev: false,
    peerCred: (): PeerCred => { c.conns++; return c.peer; },
    calls: [{ ...add, handler: async (req: unknown, ctx: unknown) => {
      const out = await add.handler(req as never, ctx as never);
      if (c.afterAdd) c.peer = c.afterAdd;
      return out;
    } }, projectRemoveCall({ paths: p, configDir, config: () => loadHarnessConfig(root), store, now: () => Date.now() }),
    projectMergeJsonCall({ configDir, config: () => loadHarnessConfig(root) })],
    gitStream: { paths: p, hooksDir: hooksDir() },
  };
  const server = new SocketServer(deps);
  await server.listen(socket);
  servers.push(async () => { await server.close().catch(() => undefined); store.close(); });
  return c;
}

interface Run { code: number | null; stdout: string; stderr: string }

function run(c: Ctx, args: string[], o: { env?: Record<string, string>; cwd?: string; sub?: string } = {}): Promise<Run> {
  const child = spawn(process.execPath, ['--import', TSX, FLEET, 'project', o.sub ?? 'add', ...args], {
    cwd: o.cwd ?? REPO,
    env: { PATH: [c.bin, path.dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(':'), HOME: c.home, LANG: process.env.LANG ?? 'C.UTF-8', ...o.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d) => (stdout += d));
  child.stderr!.on('data', (d) => (stderr += d));
  const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  return new Promise((resolve) => {
    child.on('close', (code) => { clearTimeout(killer); children.delete(child); resolve({ code, stdout, stderr }); });
  });
}

function assertExit(r: Run, ...codes: number[]): void {
  assert.ok(codes.includes(r.code ?? -1), `exit ${r.code}, want ${codes.join(' or ')}; stdout: ${r.stdout}; stderr: ${r.stderr}`);
  assert.ok(!/ERR_MODULE_NOT_FOUND|triggerUncaughtException|^\s+at /m.test(r.stderr), `crashed: ${r.stderr}`);
  if (r.code !== 0) assert.ok(r.stderr.trim().length > 0, 'a failure with no message on stderr');
}

const sock = (c: Ctx) => ['--socket', c.socket];
const configOf = (c: Ctx) => fs.readFileSync(path.join(c.checkout, '.git', 'config'), 'utf8');
const cloneOf = (c: Ctx, key: string) => path.join(c.p.projects, ...key.split('/'));
const fileOf = (c: Ctx, key: string) => path.join(c.configDir, 'projects', `${key}.json`);
const getentCalls = (c: Ctx) => (fs.existsSync(c.getentCalls) ? fs.readFileSync(c.getentCalls, 'utf8').split('\n').filter(Boolean) : []);

function assertOwnerUntouched(c: Ctx): void {
  assert.equal(fs.readFileSync(c.gitconfig, 'utf8'), GITCONFIG_BODY, "the owner's ~/.gitconfig changed");
}

describe('fleet project add', { timeout: 180_000 }, () => {
  it('--socket: project file, clone holding the branch, remote fleet = fleet::<key>; a later plain push works', async () => {
    const c = await setup({ origin: 'https://github.com/Acme/widget.git' });
    const key = 'GitHub/Acme/widget';
    sh(c.checkout, ['checkout', '-q', '-b', 'side']);
    commit(c.checkout, { 's.txt': 's\n' }, 'side');
    sh(c.checkout, ['checkout', '-q', 'main']);
    const r = await run(c, [c.checkout, '--account', 'owner', ...sock(c)]);
    assertExit(r, 0);
    assert.match(r.stdout, new RegExp(`project ${key}: remote fleet = fleet::${key}, main pushed`));
    const proj = JSON.parse(fs.readFileSync(fileOf(c, key), 'utf8'));
    assert.equal(proj.account, 'owner');
    assert.equal(proj.checkout, fs.realpathSync(c.checkout));
    assert.ok(typeof proj.forge_remote === 'string' && proj.forge_remote.startsWith('https://github.com/Acme/widget'), `forge_remote ${proj.forge_remote}`);
    assert.equal(sh(cloneOf(c, key), ['rev-parse', 'refs/heads/main']), c.head);
    assert.deepEqual(sh(cloneOf(c, key), ['for-each-ref', '--format=%(refname)']).split('\n'), ['refs/heads/main'], 'more than the current branch was pushed');
    assert.equal(sh(c.checkout, ['config', '--get', 'remote.fleet.url']), `fleet::${key}`);
    assert.equal(gitTry(c.checkout, ['config', '--get', 'remote.fleet.pushurl']).status, 1, 'a pushurl was set');

    const next = commit(c.checkout, { 'b.txt': 'b\n' }, 'second');
    const push = await gitAsync(c.checkout, ['push', '-q', 'fleet', 'main'], helperEnv(c.socket));
    assert.equal(push.status, 0, push.stderr);
    assert.equal(sh(cloneOf(c, key), ['rev-parse', 'refs/heads/main']), next, 'a plain git push fleet main does not work afterwards');
    assertOwnerUntouched(c);
  });

  it('FLEET_SOCKET instead of --socket; no origin → local/<user>/<repo>', async () => {
    const c = await setup();
    const r = await run(c, [c.checkout, '--account', 'owner'], { env: { FLEET_SOCKET: c.socket } });
    assertExit(r, 0);
    const key = `local/${USER}/widget`;
    assert.equal(sh(cloneOf(c, key), ['rev-parse', 'refs/heads/main']), c.head);
    assert.equal(sh(c.checkout, ['config', '--get', 'remote.fleet.url']), `fleet::${key}`);
  });

  it("no --socket or FLEET_SOCKET: the fleet user's run/fleetd.sock (getent passwd fleet)", async () => {
    const c = await setup({ fleetUser: true });
    const r = await run(c, [c.checkout, '--account', 'owner']);
    assertExit(r, 0);
    assert.ok(getentCalls(c).includes('passwd fleet'), `getent calls: ${getentCalls(c).join(' | ')}`);
    assert.equal(sh(cloneOf(c, `local/${USER}/widget`), ['rev-parse', 'refs/heads/main']), c.head);
  });

  it('a relative path through a symlink is resolved against the cwd and realpath\'d (G33)', async () => {
    const c = await setup();
    const links = path.join(c.root, 'links');
    fs.mkdirSync(links);
    fs.symlinkSync(c.checkout, path.join(links, 'w'));
    assertExit(await run(c, ['w', '--account', 'owner', ...sock(c)], { cwd: links }), 0);
    assert.equal(JSON.parse(fs.readFileSync(fileOf(c, `local/${USER}/widget`), 'utf8')).checkout, fs.realpathSync(c.checkout));
  });

  it('a re-run is idempotent: already there, the clone not moved, file and checkout config unchanged', async () => {
    const c = await setup();
    const key = `local/${USER}/widget`;
    assertExit(await run(c, [c.checkout, '--account', 'owner', ...sock(c)]), 0);
    const bytes = fs.readFileSync(fileOf(c, key), 'utf8');
    const cfg = configOf(c);
    commit(c.checkout, { 'later.txt': 'later\n' }, 'later');
    const r = await run(c, [c.checkout, '--account', 'owner', ...sock(c)]);
    assertExit(r, 0);
    assert.match(r.stdout, new RegExp(`project ${key}: remote fleet = fleet::${key}, main already there`));
    assert.equal(fs.readFileSync(fileOf(c, key), 'utf8'), bytes);
    assert.equal(configOf(c), cfg, "the checkout's git config changed on a re-run");
    assert.equal(sh(cloneOf(c, key), ['rev-parse', 'refs/heads/main']), c.head, "a re-run moved the clone's branch");
  });

  it('a push that fails after the project was created: exit 1, naming git push fleet <branch>', async () => {
    const c = await setup();
    c.afterAdd = PEERS.fleet; // project_add as the owner; the helper's stream then refused
    const r = await run(c, [c.checkout, '--account', 'owner', ...sock(c)]);
    assertExit(r, 1);
    assert.match(r.stderr, /git push fleet main/);
    assert.ok(fs.existsSync(fileOf(c, `local/${USER}/widget`)), 'the project was not created');
    assert.equal(sh(c.checkout, ['config', '--get', 'remote.fleet.url']), `fleet::local/${USER}/widget`);
  });
});

describe('fleet project add: the starter merge.json, then fleet project remove', { timeout: 180_000 }, () => {
  it('add prints the starter it wrote; remove archives, drops the checkout\'s remote fleet, and a second remove is refused', async () => {
    const c = await setup();
    const add = await run(c, [c.checkout, '--account', 'owner', ...sock(c)]);
    assertExit(add, 0);
    const key = /project (\S+): remote fleet/.exec(add.stdout)![1]!;
    assert.match(add.stdout, /wrote a starter projects\/.*\.merge\.json/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(c.configDir, 'projects', `${key}.merge.json`), 'utf8')).land, 'build', 'local: land build');
    const again = await run(c, [c.checkout, '--account', 'owner', ...sock(c)]);
    assertExit(again, 0);
    assert.match(again.stdout, /kept the existing/);

    const rm = await run(c, [key, ...sock(c)], { sub: 'remove' });
    assertExit(rm, 0);
    assert.match(rm.stdout, /archived in .*archive/);
    assert.match(rm.stdout, /removed the remote fleet/);
    assert.equal(gitTry(c.checkout, ['config', '--get', 'remote.fleet.url']).status, 1);
    assert.equal(fs.existsSync(fileOf(c, key)), false);
    assertExit(await run(c, [key, ...sock(c)], { sub: 'remove' }), 1);
    assertOwnerUntouched(c);
  });
});

describe('fleet project merge-json', { timeout: 180_000 }, () => {
  it('gets, sets (JSON or a plain string, dotted fields) and clears; a result MergeSchema refuses is never written', async () => {
    const c = await setup();
    assertExit(await run(c, [c.checkout, '--account', 'owner', ...sock(c)]), 0);
    const key = `local/${USER}/widget`;
    const file = path.join(c.configDir, 'projects', `${key}.merge.json`);
    const mj = (...a: string[]) => run(c, [key, ...a, ...sock(c)], { sub: 'merge-json' });

    const whole = await mj('get');
    assertExit(whole, 0);
    assert.deepEqual(JSON.parse(whole.stdout), JSON.parse(fs.readFileSync(file, 'utf8')));
    assertExit(await mj('set', 'unit_test', 'npm test'), 0);
    assert.equal(JSON.parse((await mj('get', 'unit_test')).stdout), 'npm test');
    assertExit(await mj('set', 'ci_checks', '["build", "lint"]'), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ci_checks, ['build', 'lint']);
    assertExit(await mj('clear', 'ci_checks'), 0);
    assert.equal('ci_checks' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
    assertExit(await mj('get', 'ci_checks'), 1);

    const before = fs.readFileSync(file, 'utf8');
    for (const args of [['clear', 'target'], ['clear', 'build'], ['set', 'bogus', '1'], ['set', 'deploy.hosts', '["x.example"]'], ['set', 'land', 'never']]) {
      const r = await mj(...args);
      assertExit(r, 1);
      assert.match(r.stderr, /would not be valid/, args.join(' '));
    }
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'a refused edit wrote the file');
    assertExit(await mj('set', 'deploy', '{"command": "npx wrangler deploy", "hosts": ["api.cloudflare.com"]}'), 0);
    assertExit(await mj('set', 'deploy.hosts', '["api.cloudflare.com", "x.example"]'), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).deploy.hosts, ['api.cloudflare.com', 'x.example']);

    assertExit(await mj('frob'), 2);
    assertExit(await mj('set', 'target'), 2);
    assertExit(await run(c, ['local/nobody/none', 'get', ...sock(c)], { sub: 'merge-json' }), 1);
    assertExit(await mj('get', '__proto__'), 1);
    fs.rmSync(file);
    const none = await mj('set', 'target', 'main');
    assertExit(none, 1);
    assert.match(none.stderr, /has no merge\.json/);
    assert.equal(fs.existsSync(file), false, 'set made a merge.json');
    fs.writeFileSync(file, '{');
    const corrupt = await mj('get');
    assertExit(corrupt, 1);
    assert.match(corrupt.stderr, /not valid JSON/);
  });
});

describe('fleet project add: refusals', { timeout: 180_000 }, () => {
  /** A refusal decided before any call: no connection, the checkout's config untouched. */
  function assertNoCall(c: Ctx, before: string): void {
    assert.equal(c.conns, 0, `fleetd saw ${c.conns} connection(s)`);
    assert.equal(configOf(c), before, "the checkout's git config changed");
    assert.deepEqual(fs.existsSync(c.p.projects) ? fs.readdirSync(c.p.projects) : [], [], 'a clone was created');
    assertOwnerUntouched(c);
  }

  for (const [what, argsOf, keyword] of [
    ['no --account', (c: Ctx) => [c.checkout, ...sock(c)], /account/i],
    ['--account with no value', (c: Ctx) => [c.checkout, ...sock(c), '--account'], /account/i],
    ['no checkout', (c: Ctx) => ['--account', 'owner', ...sock(c)], /checkout/i],
    ['an unknown flag', (c: Ctx) => [c.checkout, '--account', 'owner', '--bogus', ...sock(c)], /--bogus/],
    ['two checkouts', (c: Ctx) => [c.checkout, c.checkout, '--account', 'owner', ...sock(c)], /argument|checkout/i],
    ['--state-dir (gone: fleetd owns its dirs)', (c: Ctx) => [c.checkout, '--account', 'owner', '--state-dir', c.root, ...sock(c)], /--state-dir/],
    ['--config-dir (gone)', (c: Ctx) => [c.checkout, '--account', 'owner', '--config-dir', c.root, ...sock(c)], /--config-dir/],
    ['--socket with no value', (c: Ctx) => [c.checkout, '--account', 'owner', '--socket'], /socket/i],
  ] as const) {
    it(`${what} → exit 2`, async () => {
      const c = await setup();
      const before = configOf(c);
      const r = await run(c, argsOf(c));
      assertExit(r, 2);
      assert.ok(!/unknown command/.test(r.stderr), `project add is not a command: ${r.stderr}`);
      assert.match(r.stderr, keyword);
      assertNoCall(c, before);
    });
  }

  it('a --source other than local|GitHub → exit 1 or 2', async () => {
    const c = await setup();
    const before = configOf(c);
    const r = await run(c, [c.checkout, '--account', 'owner', '--source', 'gitlab', '--org', 'Acme', ...sock(c)]);
    assertExit(r, 1, 2);
    assert.match(r.stderr, /source|gitlab/i);
    assertNoCall(c, before);
  });

  it('no --socket, no FLEET_SOCKET and no fleet user → exit 1 after getent passwd fleet', async () => {
    const c = await setup();
    const before = configOf(c);
    const r = await run(c, [c.checkout, '--account', 'owner']);
    assertExit(r, 1);
    assert.match(r.stderr, /user|getent|socket/i);
    assert.ok(getentCalls(c).includes('passwd fleet'), `getent calls: ${getentCalls(c).join(' | ')}`);
    assertNoCall(c, before);
  });

  for (const [what, plant] of [
    ['url', (c: Ctx) => sh(c.checkout, ['remote', 'add', 'fleet', '/somewhere/else.git'])],
    ['pushurl', (c: Ctx) => {
      sh(c.checkout, ['remote', 'add', 'fleet', `fleet::local/${USER}/widget`]);
      sh(c.checkout, ['config', 'remote.fleet.pushurl', '/somewhere/else.git']);
    }],
  ] as const) {
    it(`an existing fleet remote whose ${what} is not fleet::<key> → exit 1, no call`, async () => {
      const c = await setup();
      plant(c);
      const before = configOf(c);
      const r = await run(c, [c.checkout, '--account', 'owner', ...sock(c)]);
      assertExit(r, 1);
      assert.match(r.stderr, /remote/i);
      assertNoCall(c, before);
    });
  }

  it('a directory that is not a git checkout → exit 1, no call', async () => {
    const c = await setup();
    const plain = path.join(c.root, 'plain');
    fs.mkdirSync(plain);
    const before = configOf(c);
    const r = await run(c, [plain, '--account', 'owner', ...sock(c)]);
    assertExit(r, 1);
    assert.match(r.stderr, /not a git/i);
    assertNoCall(c, before);
  });

  it("an account fleetd does not know → exit 1 with fleetd's message; no remote added", async () => {
    const c = await setup();
    const before = configOf(c);
    const r = await run(c, [c.checkout, '--account', 'nobody', ...sock(c)]);
    assertExit(r, 1);
    assert.match(r.stderr, /nobody/);
    assert.ok(c.conns >= 1, 'the call never reached fleetd');
    assert.equal(configOf(c), before, "the checkout's git config changed");
    assert.equal(fs.existsSync(fileOf(c, `local/${USER}/widget`)), false);
  });
});
