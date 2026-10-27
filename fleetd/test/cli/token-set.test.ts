// `fleet token set <account>` (DESIGN §8, §2b "Service"; rules pinned in src/cli/token-set.ts's header).
//
// Spawned as `node --import tsx fleetd/src/cli/fleet.ts token set <account> [--config-dir <dir>]` from the
// repo root, with a clean environment (PATH, HOME set to a temp dir, LANG), as router-key-set.test.ts does.
//
// Pinned here:
//   - success is exit 0; <config>/accounts/<account>.token then holds the trimmed token and one "\n",
//     mode 0600 whatever the umask, written by rename (new inode, no temp file left).
//   - the account must have accounts/<account>.json (a regular file, not a link): otherwise exit 1, nothing
//     written, stdin not read (no prompt).
//   - a name that breaks the loader's rule ('/', '..', a leading '.', anything outside [A-Za-z0-9._-]) is
//     exit 2 and nothing is created anywhere; so are no name, two names and an unknown flag.
//   - empty, whitespace-only, inner newline/space/control/non-ASCII input is exit 1 and an existing token
//     file is unchanged; endless input is exit 1 within a bounded time.
//   - neither stdout nor stderr ever contains the token, nor a rejected name or extra argument.
//   - without --config-dir the config dir is $HOME/.config/fleet.
//   - with a TTY stdin: a prompt containing "token" (any case), echo off, input ends at Enter.

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const FLEET = path.join(REPO, 'fleetd', 'src', 'cli', 'fleet.ts');
const TOKEN = 'sk-ant-oat01-SECRET-TOKEN-5e8d1b7c';
const TOKEN_FRAGMENT = 'SECRET-TOKEN-5e8d';
const ACCOUNT = 'andrew';

const children = new Set<ChildProcess>();
function killAll(): void {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  children.clear();
}
afterEach(killAll);
after(killAll);

interface Run { code: number | null; stdout: string; stderr: string }

function cleanEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: process.env.LANG ?? 'C.UTF-8' };
}

/** Runs `fleet token set <args>` under `umask <umask>`, writing `input` (chunks, with a delay between them) to stdin, then closing it. */
function runSet(opts: { home: string; args: string[]; input: string | string[]; umask?: string; gapMs?: number }): Promise<Run> {
  const chunks = typeof opts.input === 'string' ? [opts.input] : opts.input;
  const c = spawn('/bin/sh', ['-c', `umask ${opts.umask ?? '022'}; exec "$0" "$@"`,
    process.execPath, '--import', 'tsx', FLEET, 'token', 'set', ...opts.args], {
    cwd: REPO, env: cleanEnv(opts.home), stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(c);
  let stdout = '';
  let stderr = '';
  c.stdout!.on('data', (d) => (stdout += d));
  c.stderr!.on('data', (d) => (stderr += d));
  c.stdin!.on('error', () => {}); // the child may exit before reading everything
  void (async () => {
    for (const [i, ch] of chunks.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, opts.gapMs ?? 150));
      c.stdin!.write(ch);
    }
    c.stdin!.end();
  })();
  return new Promise((resolve) => {
    c.on('close', (code) => {
      children.delete(c);
      resolve({ code, stdout, stderr });
    });
  });
}

function assertNoSecret(r: Run, ...secrets: string[]): void {
  for (const k of [TOKEN, TOKEN_FRAGMENT, ...secrets]) {
    assert.ok(!r.stdout.includes(k), `stdout contains ${JSON.stringify(k)}: ${JSON.stringify(r.stdout)}`);
    assert.ok(!r.stderr.includes(k), `stderr contains ${JSON.stringify(k)}: ${JSON.stringify(r.stderr)}`);
  }
}

function assertExit(r: Run, code: number): void {
  assert.equal(r.code, code, `exit ${r.code}, want ${code}; stderr: ${r.stderr}`);
  assert.ok(!/ERR_MODULE_NOT_FOUND|triggerUncaughtException|^\s+at /m.test(r.stderr), `crashed: ${r.stderr}`);
}

const ACCOUNT_JSON = '{"names":["Andrew"]}\n';

/** A temp root with home/ and config/accounts/<accounts>.json; the config dir 0750. */
function setup(accounts: string[] = [ACCOUNT]): { root: string; home: string; configDir: string; accountsDir: string; tokenFile: string } {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const accountsDir = path.join(configDir, 'accounts');
  fs.mkdirSync(home);
  fs.mkdirSync(configDir, { mode: 0o750 });
  fs.mkdirSync(accountsDir, { mode: 0o750 });
  for (const a of accounts) fs.writeFileSync(path.join(accountsDir, `${a}.json`), ACCOUNT_JSON);
  return { root, home, configDir, accountsDir, tokenFile: path.join(accountsDir, `${ACCOUNT}.token`) };
}

function assertTokenFile(file: string, token: string): void {
  assert.equal(fs.readFileSync(file, 'utf8'), token + '\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, `mode ${(fs.statSync(file).mode & 0o777).toString(8)}`);
}

/** Every path under `dir`, relative, sorted. */
function tree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
}

describe('fleet token set', { timeout: 30_000 }, () => {
  it('reads stdin, trims it, writes accounts/<account>.token 0600 even under umask 000', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: `  ${TOKEN}\n\n`, umask: '000' });
    assertExit(r, 0);
    assertTokenFile(s.tokenFile, TOKEN);
    assert.deepEqual(fs.readdirSync(s.accountsDir).sort(), [`${ACCOUNT}.json`, `${ACCOUNT}.token`]);
    assert.equal(fs.readFileSync(path.join(s.accountsDir, `${ACCOUNT}.json`), 'utf8'), ACCOUNT_JSON);
    assertNoSecret(r);
  });

  it('accepts --config-dir=<dir> before the account name, and reads to EOF across chunks', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: [`--config-dir=${s.configDir}`, ACCOUNT],
      input: ['sk-ant-oat01-SECRET-', 'TOKEN-5e8d1b7c\n'], gapMs: 1000 });
    assertExit(r, 0);
    assertTokenFile(s.tokenFile, TOKEN);
    assertNoSecret(r);
  });

  it('replaces an existing token by rename: new inode, 0600, no temp file left, neither token printed', async () => {
    const s = setup();
    const old = 'sk-ant-oat01-OLDTOKEN-3f9a';
    fs.writeFileSync(s.tokenFile, old + '\n', { mode: 0o644 });
    fs.chmodSync(s.tokenFile, 0o644);
    const inodeBefore = fs.statSync(s.tokenFile).ino;
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 0);
    assertTokenFile(s.tokenFile, TOKEN);
    assert.notEqual(fs.statSync(s.tokenFile).ino, inodeBefore, 'written in place, not by rename');
    assert.deepEqual(fs.readdirSync(s.accountsDir).sort(), [`${ACCOUNT}.json`, `${ACCOUNT}.token`]);
    assertNoSecret(r, old, 'OLDTOKEN');
  });

  it("writes only the named account's token when there are two accounts", async () => {
    const s = setup([ACCOUNT, 'beth']);
    const r = await runSet({ home: s.home, args: ['beth', '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 0);
    assertTokenFile(path.join(s.accountsDir, 'beth.token'), TOKEN);
    assert.equal(fs.existsSync(s.tokenFile), false);
  });

  it('without --config-dir it writes $HOME/.config/fleet/accounts/<account>.token', async () => {
    const s = setup();
    const accounts = path.join(s.home, '.config', 'fleet', 'accounts');
    fs.mkdirSync(accounts, { recursive: true, mode: 0o750 });
    fs.writeFileSync(path.join(accounts, `${ACCOUNT}.json`), ACCOUNT_JSON);
    const r = await runSet({ home: s.home, args: [ACCOUNT], input: TOKEN + '\n' });
    assertExit(r, 0);
    assertTokenFile(path.join(accounts, `${ACCOUNT}.token`), TOKEN);
    assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`], 'wrote to the --config-dir that was not given');
    assertNoSecret(r);
  });

  for (const [name, input] of [
    ['empty', ''],
    ['whitespace-only', ' \n\t \n'],
    ['an inner newline', `${TOKEN}\nsk-second-line-9d1\n`],
    ['an inner space', `${TOKEN} sk-after-space-4e7\n`],
    ['a control character', `${TOKEN}\u0001sk-after-ctl-8b2\n`],
    ['a non-ASCII character', `${TOKEN}é\n`],
  ] as const) {
    it(`${name} input → exit 1, the existing token file unchanged, nothing printed of it`, async () => {
      const s = setup();
      const old = 'sk-ant-oat01-OLD-0c5d';
      fs.writeFileSync(s.tokenFile, old + '\n', { mode: 0o600 });
      fs.chmodSync(s.tokenFile, 0o600);
      const past = new Date(Date.now() - 3600_000);
      fs.utimesSync(s.tokenFile, past, past);
      const before = fs.statSync(s.tokenFile);
      const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input });
      assertExit(r, 1);
      assert.ok(r.stderr.trim().length > 0, 'an error message on stderr');
      const now = fs.statSync(s.tokenFile);
      assert.equal(fs.readFileSync(s.tokenFile, 'utf8'), old + '\n');
      assert.equal(now.ino, before.ino);
      assert.equal(now.mode, before.mode);
      assert.equal(now.mtimeMs, before.mtimeMs);
      assert.deepEqual(fs.readdirSync(s.accountsDir).sort(), [`${ACCOUNT}.json`, `${ACCOUNT}.token`]);
      assertNoSecret(r, old, 'sk-second-line-9d1', 'sk-after-space-4e7', 'sk-after-ctl-8b2');
    });
  }

  it('endless input → exit 1 within a bounded time, no file written', async () => {
    const s = setup();
    const c = spawn('/bin/sh', ['-c', 'yes sk-endless-input | exec "$0" "$@"',
      process.execPath, '--import', 'tsx', FLEET, 'token', 'set', ACCOUNT, '--config-dir', s.configDir], {
      cwd: REPO, env: cleanEnv(s.home), stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(c);
    let stderr = '';
    c.stderr!.on('data', (d) => (stderr += d));
    const killer = setTimeout(() => c.kill('SIGKILL'), 10_000);
    const code = await new Promise<number | null>((resolve) => c.on('close', (cd) => resolve(cd)));
    clearTimeout(killer);
    children.delete(c);
    assert.equal(code, 1, `exit ${code} (null: killed after the timeout); stderr: ${stderr}`);
    assert.match(stderr, /too long/);
    assert.ok(!stderr.includes('sk-endless-input'));
    assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
  });
});

describe('fleet token set: the account', { timeout: 30_000 }, () => {
  it('no accounts/<account>.json → exit 1 naming the accounts there, nothing written, the name not echoed', async () => {
    const s = setup([ACCOUNT, 'beth']);
    const typo = 'andew-NAME-8c1';
    const r = await runSet({ home: s.home, args: [typo, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 1);
    assert.match(r.stderr, /no such account/);
    assert.match(r.stderr, /andrew, beth/);
    assert.deepEqual(fs.readdirSync(s.accountsDir).sort(), [`${ACCOUNT}.json`, 'beth.json']);
    assertNoSecret(r, typo);
  });

  it('the token pasted as the account name → refused without echoing it', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: [TOKEN, '--config-dir', s.configDir], input: '' });
    assertExit(r, 1);
    assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
    assertNoSecret(r);
  });

  it('the token given as a second argument → exit 2 without echoing it', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: [ACCOUNT, TOKEN, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 2);
    assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
    assertNoSecret(r);
  });

  it('a missing config dir → exit 1, nothing created', async () => {
    const s = setup();
    const missing = path.join(s.root, 'nope', 'fleet');
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', missing], input: TOKEN + '\n' });
    assertExit(r, 1);
    assert.equal(fs.existsSync(path.join(s.root, 'nope')), false);
    assertNoSecret(r);
  });

  it('a config dir with no accounts/ → exit 1, accounts/ not created', async () => {
    const s = setup();
    fs.rmSync(s.accountsDir, { recursive: true });
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 1);
    assert.deepEqual(fs.readdirSync(s.configDir), []);
  });

  it('accounts/<account>.json as a symbolic link → exit 1 (the loader follows no links)', async () => {
    const s = setup([]);
    const real = path.join(s.root, 'elsewhere.json');
    fs.writeFileSync(real, ACCOUNT_JSON);
    fs.symlinkSync(real, path.join(s.accountsDir, `${ACCOUNT}.json`));
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 1);
    assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
  });

  it('accounts/ as a symbolic link → exit 1, nothing written through it', async () => {
    const s = setup([]);
    const real = path.join(s.root, 'real-accounts');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, `${ACCOUNT}.json`), ACCOUNT_JSON);
    fs.rmdirSync(s.accountsDir);
    fs.symlinkSync(real, s.accountsDir);
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 1);
    assert.deepEqual(fs.readdirSync(real), [`${ACCOUNT}.json`]);
  });

  for (const bad of ['../andrew', 'a/b', '..', '.', '.hidden', 'an drew', 'andrew\n', 'andréw', '']) {
    it(`account name ${JSON.stringify(bad)} → exit 2, nothing created anywhere`, async () => {
      const s = setup();
      // A json the bad name might reach, so a missing-file refusal cannot mask a missing name check.
      fs.writeFileSync(path.join(s.configDir, 'andrew.json'), ACCOUNT_JSON);
      const before = tree(s.root);
      const r = await runSet({ home: s.home, args: [bad, '--config-dir', s.configDir], input: TOKEN + '\n' });
      assertExit(r, 2);
      assert.match(r.stderr, /usage: /);
      assert.deepEqual(tree(s.root), before);
      assertNoSecret(r);
    });
  }

  for (const [name, args] of [
    ['no account name', []],
    ['--config-dir without a value', [ACCOUNT, '--config-dir']],
    ['an unknown flag', [ACCOUNT, '--force']],
  ] as const) {
    it(`${name} → exit 2 with the usage, nothing written`, async () => {
      const s = setup();
      const r = await runSet({ home: s.home, args: [...args], input: TOKEN + '\n' });
      assertExit(r, 2);
      assert.match(r.stderr, /fleet token set <account>/);
      assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
      assertNoSecret(r);
    });
  }

  it("makes no socket call: a listener at the daemon's default socket gets no connection", async () => {
    const s = setup();
    const runDir = path.join(s.home, 'run');
    fs.mkdirSync(runDir, { mode: 0o750 });
    const sock = path.join(runDir, 'fleetd.sock');
    let connections = 0;
    const server = net.createServer((c) => { connections++; c.destroy(); });
    await new Promise<void>((r) => server.listen(sock, () => r()));
    try {
      const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: TOKEN + '\n' });
      assertExit(r, 0);
      assertTokenFile(s.tokenFile, TOKEN);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    assert.equal(connections, 0, 'fleet token set connected to the daemon socket');
  });
});

describe('fleet token set: a TTY', { timeout: 30_000 }, () => {
  const scriptVersion = spawnSync('script', ['--version'], { encoding: 'utf8' });
  const haveScript = scriptVersion.status === 0 && /util-linux/.test(scriptVersion.stdout + scriptVersion.stderr);

  function sq(s: string): string {
    return `'${s.replaceAll("'", "'\\''")}'`;
  }

  /** Runs `cmd` under script(1) with a pty stdin whose echo starts on; types `line` + Enter once `prompt` shows. */
  function underPty(cmd: string, home: string, prompt: RegExp, line: string): Promise<{ code: number | null; out: string; prompted: boolean }> {
    const c = spawn('script', ['-q', '-e', '--echo', 'always', '-c', cmd, '/dev/null'], {
      cwd: REPO, env: { ...cleanEnv(home), TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(c);
    let out = '';
    let prompted = false;
    const onData = (d: Buffer) => {
      out += d;
      if (!prompted && prompt.test(out)) {
        prompted = true;
        setTimeout(() => c.stdin!.write(line + '\r'), 300);
      }
    };
    c.stdout!.on('data', onData);
    c.stderr!.on('data', onData);
    c.stdin!.on('error', () => {});
    const killer = setTimeout(() => c.kill('SIGKILL'), 15_000);
    return new Promise((resolve) => {
      c.on('close', (code) => {
        clearTimeout(killer);
        children.delete(c);
        resolve({ code, out, prompted });
      });
    });
  }

  it('prompts with "token", turns echo off, and ends the token at Enter',
    { skip: haveScript ? false : 'util-linux script(1) is not available for a pseudo-terminal' }, async () => {
      const s = setup();
      const control = await underPty(`printf 'Token: ' >&2; head -n1 > /dev/null`, s.home, /Token/, 'ECHO-CONTROL-LINE');
      assert.ok(control.prompted, 'control prompt seen');
      assert.ok(control.out.includes('ECHO-CONTROL-LINE'), `harness cannot see echo: ${JSON.stringify(control.out)}`);

      const cmd = `exec ${sq(process.execPath)} --import tsx ${sq(FLEET)} token set ${ACCOUNT} --config-dir ${sq(s.configDir)}`;
      const r = await underPty(cmd, s.home, /token/i, TOKEN);
      assert.ok(r.prompted, `no prompt containing "token": ${JSON.stringify(r.out)}`);
      assert.equal(r.code, 0, `exit ${r.code}; pty output: ${JSON.stringify(r.out)}`);
      assert.ok(!r.out.includes(TOKEN_FRAGMENT), `the token was echoed: ${JSON.stringify(r.out)}`);
      assertTokenFile(s.tokenFile, TOKEN);
    });

  it('an unknown account is refused before any prompt',
    { skip: haveScript ? false : 'util-linux script(1) is not available for a pseudo-terminal' }, async () => {
      const s = setup();
      const cmd = `exec ${sq(process.execPath)} --import tsx ${sq(FLEET)} token set nobody --config-dir ${sq(s.configDir)}`;
      const r = await underPty(cmd, s.home, /hidden/i, TOKEN);
      assert.equal(r.prompted, false, `prompted: ${JSON.stringify(r.out)}`);
      assert.equal(r.code, 1, `exit ${r.code}; pty output: ${JSON.stringify(r.out)}`);
      assert.match(r.out, /no such account/);
    });
});
