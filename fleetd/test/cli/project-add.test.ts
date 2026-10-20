// Sub-item 2a: `fleet project add` (STEP-2-PLAN §3 2a, §6 G33, G42; DESIGN §2b Projects, §12).
//
//   fleet project add <checkout> --account <a> [--source local|GitHub] [--org <o>]
//                     [--state-dir <dir>] [--config-dir <dir>]
//
// Spawned as `node --import tsx fleetd/src/cli/fleet.ts project add ...` with a clean environment
// (PATH, HOME set to a temp dir, LANG). What a project add writes is pinned in
// test/git/project-add.test.ts; this file pins the command line.
//
// Seam: the `fleet` user's home is looked up by running `getent passwd fleet`, found on PATH. Each test
// puts a fake `getent` first on the child's PATH, so no test depends on the host having (or lacking) a
// `fleet` user: by default it answers "no such user" (exit 2, as getent does); a test that wants one
// gets a passwd line whose home is a temp dir. The fake logs its arguments, so the no-flag tests
// (success and refusal) show the lookup went through it. The defaults themselves (`<home>/.cache/fleet`,
// `<home>/projects`, `<home>/.config/fleet`, and `<state-dir>/projects` under --state-dir) are computed
// in `src/daemon/args.ts` beside the socket default and shared by the daemon (its own home) and the CLI
// (the `fleet` user's home), G42 as amended by G77.
//
// Rules pinned here that DESIGN.md and G42 leave implicit:
//   - success is exit 0; a usage error (no checkout, no --account, an unknown flag, a flag with no
//     value) is exit 2; a refusal is exit 1; a bad --source value is 1 or 2. Every failure has the
//     command's own message on stderr, no stack trace, and writes nothing; each test matches one
//     keyword of that message, case-insensitively.
//   - with --state-dir S the clone is at S/projects/<key> (G42); with --config-dir C the project file
//     is C/projects/<key>.json. With both, no `fleet` user is needed.
//   - without them (G42 as amended by G77): the `fleet` user's home F, never the invoker's $HOME: the
//     state dir F/.cache/fleet (fleetd's default; `<state>/gitconfig` lands there), the clone at
//     F/projects/<key>, the project file at F/.config/fleet/projects/<key>.json (fleetd's default
//     config dir). Nothing is created under $HOME/.cache, $HOME/projects or $HOME/.config/fleet.
//   - a default is needed and there is no `fleet` user: refused (exit 1) after `getent passwd fleet`,
//     nothing written. That holds for no flags, for --state-dir alone (the config dir still defaults)
//     and for --config-dir alone (the state dir still defaults).
//   - a relative checkout path is resolved against the cwd, then realpath'd (G33).
//   - $HOME/.gitconfig is byte-identical afterwards (nothing written to the owner's global git config).
//
// src/cli/fleet.ts exists (router-key set), so until `project add` is added these fail on their
// exit-code assertions, whose messages carry the child's stderr.

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';
import { scaf, sh } from '../helpers/git-repo.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const FLEET = path.join(REPO, 'fleetd', 'src', 'cli', 'fleet.ts');
const FIXTURE_ACCOUNT = path.join(REPO, 'fleetd', 'test', 'fixtures', 'config', 'basic', 'accounts', 'owner.json');
const USER = os.userInfo().username;
// Resolved here, so a child started in another cwd (the relative-path case) still finds tsx.
const TSX = import.meta.resolve('tsx');

const children = new Set<ChildProcess>();
function killAll(): void {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  children.clear();
}
afterEach(killAll);
after(killAll);

interface Run { code: number | null; stdout: string; stderr: string }

function run(c0: Ctx, args: string[], cwd = REPO): Promise<Run> {
  const c = spawn(process.execPath, ['--import', TSX, FLEET, 'project', 'add', ...args], {
    cwd, env: { PATH: `${c0.bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: c0.home, LANG: process.env.LANG ?? 'C.UTF-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(c);
  let stdout = '';
  let stderr = '';
  c.stdout!.on('data', (d) => (stdout += d));
  c.stderr!.on('data', (d) => (stderr += d));
  const killer = setTimeout(() => c.kill('SIGKILL'), 30_000);
  return new Promise((resolve) => {
    c.on('close', (code) => {
      clearTimeout(killer);
      children.delete(c);
      resolve({ code, stdout, stderr });
    });
  });
}

function assertExit(r: Run, ...codes: number[]): void {
  assert.ok(codes.includes(r.code ?? -1), `exit ${r.code}, want ${codes.join(' or ')}; stderr: ${r.stderr}`);
  assert.ok(!/ERR_MODULE_NOT_FOUND|triggerUncaughtException|^\s+at /m.test(r.stderr), `crashed: ${r.stderr}`);
  if (r.code !== 0) assert.ok(r.stderr.trim().length > 0, 'a failure with no message on stderr');
}

interface Ctx {
  root: string; home: string; state: string; config: string; checkout: string; head: string; gitconfig: string;
  /** The fake getent's dir (first on the child's PATH), its call log, and the `fleet` user's home it reports. */
  bin: string; getentCalls: string; fleetHome: string;
}

/**
 * `fleetUser`: whether the fake getent knows a `fleet` user (home `<root>/fleet-home`, holding the
 * default config dir with the owner's account). Without it, getent exits 2 like the real one does.
 */
function setup(o: { origin?: string; fleetUser?: boolean } = {}): Ctx {
  const root = tmpDir();
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const gitconfig = path.join(home, '.gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Owner Person\n\temail = owner@home.invalid\n');
  // The invoker's own default config dir also holds the account, so a CLI that wrongly defaults to
  // $HOME succeeds there and is caught by the location assertions, not by a missing account.
  for (const d of [path.join(home, '.config', 'fleet'), path.join(root, 'config')]) {
    fs.mkdirSync(path.join(d, 'accounts'), { recursive: true });
    fs.copyFileSync(FIXTURE_ACCOUNT, path.join(d, 'accounts', 'owner.json'));
  }
  const fleetHome = path.join(root, 'fleet-home');
  if (o.fleetUser) {
    fs.mkdirSync(path.join(fleetHome, '.config', 'fleet', 'accounts'), { recursive: true });
    fs.copyFileSync(FIXTURE_ACCOUNT, path.join(fleetHome, '.config', 'fleet', 'accounts', 'owner.json'));
  }
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const getentCalls = path.join(root, 'getent-calls');
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(bin, 'getent'), [
    '#!/bin/sh',
    `echo "$*" >> ${q(getentCalls)}`,
    o.fleetUser
      ? `if [ "$1" = passwd ] && [ "$2" = fleet ] && [ $# -eq 2 ]; then echo ${q(`fleet:x:9999:9999:fleet:${fleetHome}:/bin/sh`)}; exit 0; fi`
      : '',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  const r = scaf(path.join(root, 'src', 'widget'), { files: { 'a.txt': 'a\n' }, origin: o.origin });
  return { root, home, state, config, checkout: r.dir, head: r.head, gitconfig, bin, getentCalls, fleetHome };
}

const dirs = (c: Ctx) => ['--state-dir', c.state, '--config-dir', c.config];
const GITCONFIG_BODY = '[user]\n\tname = Owner Person\n\temail = owner@home.invalid\n';

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile());
}

function assertNothingWritten(c: Ctx, configBefore: string): void {
  assert.deepEqual(filesUnder(path.join(c.config, 'projects')), [], 'a project file was written');
  assert.deepEqual(filesUnder(path.join(c.state, 'projects')), [], 'a clone was created under the state dir');
  assert.deepEqual(filesUnder(path.join(c.home, 'projects')), [], 'a clone was created under HOME');
  assert.deepEqual(filesUnder(path.join(c.home, '.config', 'fleet', 'projects')), [], 'a project file was written under HOME');
  assert.deepEqual(filesUnder(path.join(c.fleetHome, 'projects')), [], "a clone was created under the fleet user's home");
  assert.deepEqual(filesUnder(path.join(c.fleetHome, '.config', 'fleet', 'projects')), [], "a project file was written under the fleet user's home");
  assert.deepEqual(filesUnder(path.join(c.home, '.cache')), [], 'state was written under HOME');
  assert.deepEqual(filesUnder(path.join(c.fleetHome, '.cache')), [], "state was written under the fleet user's home");
  assert.equal(fs.readFileSync(path.join(c.checkout, '.git', 'config'), 'utf8'), configBefore, "the checkout's git config changed");
  assert.equal(fs.readFileSync(c.gitconfig, 'utf8'), GITCONFIG_BODY, "the owner's ~/.gitconfig changed");
}

const configOf = (c: Ctx) => fs.readFileSync(path.join(c.checkout, '.git', 'config'), 'utf8');

/** The fake getent's logged argument lines ([] when it never ran). */
function getentCalls(c: Ctx): string[] {
  try {
    return fs.readFileSync(c.getentCalls, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

describe('fleet project add', { timeout: 120_000 }, () => {
  it('--state-dir and --config-dir: clone under <state>/projects, project file under <config>/projects (G42)', async () => {
    const c = setup({ origin: 'https://github.com/Acme/widget.git' });
    const r = await run(c, [c.checkout, '--account', 'owner', ...dirs(c)]);
    assertExit(r, 0);
    const key = 'GitHub/Acme/widget';
    const clone = path.join(c.state, 'projects', key);
    assert.equal(sh(clone, ['rev-parse', '--is-bare-repository']), 'true');
    assert.equal(sh(clone, ['rev-parse', 'refs/heads/main']), c.head);
    const proj = JSON.parse(fs.readFileSync(path.join(c.config, 'projects', `${key}.json`), 'utf8'));
    assert.equal(proj.account, 'owner');
    assert.equal(proj.checkout, fs.realpathSync(c.checkout));
    assert.equal(sh(c.checkout, ['remote', 'get-url', 'fleet']), clone);
    assert.equal(fs.existsSync(path.join(c.home, 'projects')), false, 'a clone went under HOME despite --state-dir');
    assert.ok(fs.existsSync(path.join(c.state, 'gitconfig')), '<state>/gitconfig not written under --state-dir');
    assert.deepEqual(filesUnder(path.join(c.home, '.cache')), [], 'state went under HOME despite --state-dir');
    assert.equal(fs.readFileSync(c.gitconfig, 'utf8'), GITCONFIG_BODY, "the owner's ~/.gitconfig changed");
  });

  it("without --state-dir or --config-dir: the fleet user's home (getent), never $HOME (G42 as amended)", async () => {
    const c = setup({ fleetUser: true });
    const r = await run(c, [c.checkout, '--account', 'owner']);
    assertExit(r, 0);
    assert.ok(getentCalls(c).includes('passwd fleet'), 'the fleet user was not looked up with getent passwd fleet');
    const key = `local/${USER}/widget`;
    const clone = path.join(c.fleetHome, 'projects', key);
    assert.equal(sh(clone, ['rev-parse', 'refs/heads/main']), c.head);
    const proj = JSON.parse(fs.readFileSync(path.join(c.fleetHome, '.config', 'fleet', 'projects', `${key}.json`), 'utf8'));
    assert.equal(proj.account, 'owner');
    assert.equal(proj.checkout, fs.realpathSync(c.checkout));
    assert.equal(sh(c.checkout, ['remote', 'get-url', 'fleet']), clone);
    assert.equal(fs.existsSync(path.join(c.home, 'projects')), false, "a clone went under the invoker's HOME");
    assert.deepEqual(filesUnder(path.join(c.home, '.config', 'fleet', 'projects')), [], "a project file went under the invoker's HOME");
    assert.ok(fs.existsSync(path.join(c.fleetHome, '.cache', 'fleet', 'gitconfig')), "the state dir is not the fleet user's ~/.cache/fleet");
    assert.deepEqual(filesUnder(path.join(c.home, '.cache')), [], "state went under the invoker's HOME");
    assert.equal(fs.readFileSync(c.gitconfig, 'utf8'), GITCONFIG_BODY, "the owner's ~/.gitconfig changed");
  });

  it('a relative path through a symlink is resolved against the cwd and realpath\'d (G33)', async () => {
    const c = setup();
    const links = path.join(c.root, 'links');
    fs.mkdirSync(links);
    fs.symlinkSync(c.checkout, path.join(links, 'w'));
    const r = await run(c, ['w', '--account', 'owner', ...dirs(c)], links);
    assertExit(r, 0);
    const proj = JSON.parse(fs.readFileSync(path.join(c.config, 'projects', 'local', USER, 'widget.json'), 'utf8'));
    assert.equal(proj.checkout, fs.realpathSync(c.checkout));
  });

  it('--source and --org name the key', async () => {
    const c = setup();
    const r = await run(c, [c.checkout, '--account', 'owner', '--source', 'GitHub', '--org', 'Acme', ...dirs(c)]);
    assertExit(r, 0);
    assert.ok(fs.existsSync(path.join(c.config, 'projects', 'GitHub', 'Acme', 'widget.json')));
    assert.equal(sh(path.join(c.state, 'projects', 'GitHub', 'Acme', 'widget'), ['rev-parse', 'refs/heads/main']), c.head);
  });

  it('re-running is idempotent: exit 0, the same project file and remote', async () => {
    const c = setup();
    assertExit(await run(c, [c.checkout, '--account', 'owner', ...dirs(c)]), 0);
    const file = path.join(c.config, 'projects', 'local', USER, 'widget.json');
    const bytes = fs.readFileSync(file, 'utf8');
    const cfg = configOf(c);
    assertExit(await run(c, [c.checkout, '--account', 'owner', ...dirs(c)]), 0);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    assert.equal(configOf(c), cfg, "the checkout's git config changed on a re-run");
  });
});

describe('fleet project add: usage errors and refusals write nothing', { timeout: 120_000 }, () => {
  for (const [what, argsOf, keyword] of [
    ['no --account', (c: Ctx) => [c.checkout, ...dirs(c)], /account/i],
    ['--account with no value', (c: Ctx) => [c.checkout, ...dirs(c), '--account'], /account/i],
    ['no checkout', (c: Ctx) => ['--account', 'owner', ...dirs(c)], /checkout/i],
    ['an unknown flag', (c: Ctx) => [c.checkout, '--account', 'owner', '--bogus', ...dirs(c)], /--bogus/],
    ['two checkouts', (c: Ctx) => [c.checkout, c.checkout, '--account', 'owner', ...dirs(c)], /argument|checkout/i],
  ] as const) {
    it(`${what} → exit 2`, async () => {
      const c = setup();
      const before = configOf(c);
      const r = await run(c, argsOf(c));
      assertExit(r, 2);
      assert.ok(!/unknown command/.test(r.stderr), `project add is not a command yet: ${r.stderr}`);
      assert.match(r.stderr, keyword);
      assertNothingWritten(c, before);
    });
  }

  it('a --source other than local|GitHub → exit 1 or 2', async () => {
    const c = setup();
    const before = configOf(c);
    const r = await run(c, [c.checkout, '--account', 'owner', '--source', 'gitlab', '--org', 'Acme', ...dirs(c)]);
    assertExit(r, 1, 2);
    assert.ok(!/unknown command/.test(r.stderr), `project add is not a command yet: ${r.stderr}`);
    assert.match(r.stderr, /source|gitlab/i);
    assertNothingWritten(c, before);
  });

  it('an existing fleet remote with another URL → exit 1', async () => {
    const c = setup();
    sh(c.checkout, ['remote', 'add', 'fleet', '/somewhere/else.git']);
    const before = configOf(c);
    const r = await run(c, [c.checkout, '--account', 'owner', ...dirs(c)]);
    assertExit(r, 1);
    assert.match(r.stderr, /remote/i);
    assertNothingWritten(c, before);
  });

  for (const [what, argsOf] of [
    ['no flags', (c: Ctx) => [c.checkout, '--account', 'owner']],
    ['--state-dir alone (the config dir still defaults)', (c: Ctx) => [c.checkout, '--account', 'owner', '--state-dir', c.state]],
    ['--config-dir alone (the state dir still defaults)', (c: Ctx) => [c.checkout, '--account', 'owner', '--config-dir', c.config]],
  ] as const) {
    it(`${what} and no fleet user → exit 1 after getent passwd fleet`, async () => {
      const c = setup();
      const before = configOf(c);
      const r = await run(c, argsOf(c));
      assertExit(r, 1);
      assert.ok(!/unknown command/.test(r.stderr), `project add is not a command yet: ${r.stderr}`);
      assert.match(r.stderr, /user|getent/i);
      assert.ok(getentCalls(c).includes('passwd fleet'), `the fleet user was not looked up with getent passwd fleet: ${getentCalls(c).join(' | ')}`);
      assertNothingWritten(c, before);
    });
  }

  it('a directory that is not a git checkout → exit 1', async () => {
    const c = setup();
    const plain = path.join(c.root, 'plain');
    fs.mkdirSync(plain);
    const before = configOf(c);
    const r = await run(c, [plain, '--account', 'owner', ...dirs(c)]);
    assertExit(r, 1);
    assert.match(r.stderr, /not a git/i);
    assertNothingWritten(c, before);
  });

  it('an account with no accounts/<name>.json → exit 1', async () => {
    const c = setup();
    const before = configOf(c);
    const r = await run(c, [c.checkout, '--account', 'nobody', ...dirs(c)]);
    assertExit(r, 1);
    assert.match(r.stderr, /account|nobody/i);
    assertNothingWritten(c, before);
  });
});
