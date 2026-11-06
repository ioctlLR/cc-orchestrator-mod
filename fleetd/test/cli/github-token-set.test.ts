// 7f: `fleet github-token set <account> [--config-dir <dir>]` (STEP-7-PLAN §2.3, §3 7f; G540; DESIGN §2b "GitHub",
// §12 accounts/<name>.github).
//
// Seam: src/cli/token-set.ts's tokenSet(args, kind?: { suffix: '.token' | '.github'; what: string; command: string });
// fleet.ts dispatches `github-token set` to tokenSet(args, { suffix: '.github', what: 'GitHub token', command:
// 'github-token set' }) and its USAGE gains the line `fleet github-token set <account> [--config-dir <dir>]`.
// `fleet token set` is byte-identical in behaviour (test/cli/token-set.test.ts, unchanged, pins it).
//
// Rules pinned [source: §3 7f "token-set.ts's rules unchanged but the file accounts/<account>.github and the words
// 'GitHub token'"; G540; the rules themselves: src/cli/token-set.ts's header]:
//   S1 stdin, trimmed, written to <config>/accounts/<account>.github, the token and one "\n", mode 0600 under umask 000,
//      by rename (a replaced file gets a new inode); no .token file is written or touched.
//   S2 the account must have accounts/<account>.json: otherwise exit 1, nothing written.
//   S3 a bad name, no name, a second argument → exit 2 with the usage naming `fleet github-token set <account>`.
//   S4 the token is in no stdout or stderr; the success line names the .github file.
//   S5 bad input (empty, an inner space) → exit 1, the existing .github file unchanged.
//   S6 a TTY: the prompt says "GitHub token" (the words), echo off.
// Token: `ghp-FAKE-test-token`. Fails today: fleet.ts has no `github-token` command (exit 2, usage).

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const FLEET = path.join(REPO, 'fleetd', 'src', 'cli', 'fleet.ts');
const TOKEN = 'ghp-FAKE-test-token';
const ACCOUNT = 'owner';
const ACCOUNT_JSON = '{"names":["Andrew"]}\n';

const children = new Set<ChildProcess>();
function killAll(): void {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  children.clear();
}
afterEach(killAll);
after(killAll);

interface Run { code: number | null; stdout: string; stderr: string }

const cleanEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: process.env.LANG ?? 'C.UTF-8' });

function runSet(o: { home: string; args: string[]; input: string; umask?: string }): Promise<Run> {
  const c = spawn('/bin/sh', ['-c', `umask ${o.umask ?? '022'}; exec "$0" "$@"`,
    process.execPath, '--import', 'tsx', FLEET, 'github-token', 'set', ...o.args], {
    cwd: REPO, env: cleanEnv(o.home), stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(c);
  let stdout = '';
  let stderr = '';
  c.stdout!.on('data', (d) => (stdout += d));
  c.stderr!.on('data', (d) => (stderr += d));
  c.stdin!.on('error', () => {});
  c.stdin!.end(o.input);
  return new Promise((resolve) => c.on('close', (code) => { children.delete(c); resolve({ code, stdout, stderr }); }));
}

function assertExit(r: Run, code: number): void {
  assert.equal(r.code, code, `exit ${r.code}, want ${code}; stderr: ${r.stderr}`);
  assert.ok(!/ERR_MODULE_NOT_FOUND|triggerUncaughtException|^\s+at /m.test(r.stderr), `crashed: ${r.stderr}`);
}
function assertNoSecret(r: Run, ...more: string[]): void {
  for (const k of [TOKEN, 'FAKE-test', ...more]) {
    assert.ok(!r.stdout.includes(k), `stdout holds ${k}: ${r.stdout}`);
    assert.ok(!r.stderr.includes(k), `stderr holds ${k}: ${r.stderr}`);
  }
}

function setup(): { root: string; home: string; configDir: string; accountsDir: string; file: string } {
  const root = tmpDir('fleetd-7f-ghset-');
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const accountsDir = path.join(configDir, 'accounts');
  fs.mkdirSync(home);
  fs.mkdirSync(accountsDir, { recursive: true, mode: 0o750 });
  fs.writeFileSync(path.join(accountsDir, `${ACCOUNT}.json`), ACCOUNT_JSON);
  return { root, home, configDir, accountsDir, file: path.join(accountsDir, `${ACCOUNT}.github`) };
}
function assertGithubFile(file: string, token: string): void {
  assert.equal(fs.readFileSync(file, 'utf8'), token + '\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, `mode ${(fs.statSync(file).mode & 0o777).toString(8)}`);
}

describe('fleet github-token set', { timeout: 30_000 }, () => {
  it('S1, S4: writes accounts/<account>.github 0600 under umask 000, no .token, the token never printed', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: `  ${TOKEN}\n`, umask: '000' });
    assertExit(r, 0);
    assertGithubFile(s.file, TOKEN);
    assert.deepEqual(fs.readdirSync(s.accountsDir).sort(), [`${ACCOUNT}.github`, `${ACCOUNT}.json`]);
    assert.ok(r.stdout.includes(s.file), `the success line names the file: ${r.stdout}`);
    assertNoSecret(r);
  });

  it('S1: replaces an existing .github by rename (new inode, 0600); an Anthropic .token beside it untouched', async () => {
    const s = setup();
    const old = 'ghp-OLD-test-token';
    fs.writeFileSync(s.file, old + '\n', { mode: 0o644 });
    const tokenFile = path.join(s.accountsDir, `${ACCOUNT}.token`);
    fs.writeFileSync(tokenFile, 'sk-ant-oat01-untouched\n', { mode: 0o600 });
    const before = { ino: fs.statSync(s.file).ino, token: fs.statSync(tokenFile) };
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 0);
    assertGithubFile(s.file, TOKEN);
    assert.notEqual(fs.statSync(s.file).ino, before.ino, 'by rename');
    assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'sk-ant-oat01-untouched\n');
    assert.equal(fs.statSync(tokenFile).ino, before.token.ino);
    assert.deepEqual(fs.readdirSync(s.accountsDir).sort(), [`${ACCOUNT}.github`, `${ACCOUNT}.json`, `${ACCOUNT}.token`], 'no temp file left');
    assertNoSecret(r, old);
  });

  it('S2: an account with no accounts/<account>.json → exit 1, nothing written', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: ['nobody', '--config-dir', s.configDir], input: TOKEN + '\n' });
    assertExit(r, 1);
    assert.match(r.stderr, /no such account/);
    assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
    assertNoSecret(r);
  });

  for (const [name, args] of [
    ['no account name', []],
    ['the token as a second argument', [ACCOUNT, TOKEN]],
    ['a bad name', ['../owner']],
  ] as const) {
    it(`S3: ${name} → exit 2, the usage names github-token set, nothing written`, async () => {
      const s = setup();
      const r = await runSet({ home: s.home, args: [...args, '--config-dir', s.configDir], input: TOKEN + '\n' });
      assertExit(r, 2);
      assert.match(r.stderr, /fleet github-token set <account>/);
      assert.deepEqual(fs.readdirSync(s.accountsDir), [`${ACCOUNT}.json`]);
      assertNoSecret(r);
    });
  }

  for (const [name, input] of [['empty', '\n'], ['an inner space', `${TOKEN} ghp-after-space\n`]] as const) {
    it(`S5: ${name} input → exit 1, the existing .github unchanged`, async () => {
      const s = setup();
      fs.writeFileSync(s.file, 'ghp-OLD-test-token\n', { mode: 0o600 });
      const ino = fs.statSync(s.file).ino;
      const r = await runSet({ home: s.home, args: [ACCOUNT, '--config-dir', s.configDir], input });
      assertExit(r, 1);
      assert.equal(fs.readFileSync(s.file, 'utf8'), 'ghp-OLD-test-token\n');
      assert.equal(fs.statSync(s.file).ino, ino);
      assertNoSecret(r, 'ghp-OLD', 'ghp-after-space');
    });
  }
});

describe('fleet github-token set: a TTY', { timeout: 30_000 }, () => {
  const v = spawnSync('script', ['--version'], { encoding: 'utf8' });
  const skip = v.status === 0 && /util-linux/.test(v.stdout + v.stderr) ? false : 'util-linux script(1) is not available';
  const sq = (x: string): string => `'${x.replaceAll("'", "'\\''")}'`;

  it('S6: prompts with "GitHub token", echo off, ends at Enter', { skip }, async () => {
    const s = setup();
    const cmd = `exec ${sq(process.execPath)} --import tsx ${sq(FLEET)} github-token set ${ACCOUNT} --config-dir ${sq(s.configDir)}`;
    const c = spawn('script', ['-q', '-e', '--echo', 'always', '-c', cmd, '/dev/null'], {
      cwd: REPO, env: { ...cleanEnv(s.home), TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(c);
    let out = '';
    let prompted = false;
    const onData = (d: Buffer): void => {
      out += d;
      if (!prompted && /GitHub token/.test(out)) {
        prompted = true;
        setTimeout(() => c.stdin!.write(TOKEN + '\r'), 300);
      }
    };
    c.stdout!.on('data', onData);
    c.stderr!.on('data', onData);
    c.stdin!.on('error', () => {});
    const killer = setTimeout(() => c.kill('SIGKILL'), 15_000);
    const code = await new Promise<number | null>((resolve) => c.on('close', (cd) => { clearTimeout(killer); children.delete(c); resolve(cd); }));
    assert.ok(prompted, `no prompt with "GitHub token": ${JSON.stringify(out)}`);
    assert.equal(code, 0, `exit ${code}: ${JSON.stringify(out)}`);
    assert.ok(!out.includes('FAKE-test'), 'the token was echoed');
    assertGithubFile(s.file, TOKEN);
  });
});

// Owner's ruling, 2026-11-05: --owner writes the token for one GitHub user or org, lowercased.
describe('github-token set --owner', () => {
  it('writes accounts/<a>@<owner>.github, lowercased, leaving <a>.github alone; a bad owner is a usage error', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: [ACCOUNT, '--owner', 'NVorbis', '--config-dir', s.configDir], input: `${TOKEN}\n` });
    assertExit(r, 0);
    assertNoSecret(r);
    assertGithubFile(path.join(s.accountsDir, `${ACCOUNT}@nvorbis.github`), TOKEN);
    assert.ok(!fs.existsSync(s.file), 'the account file is untouched');
    for (const bad of ['-x', 'a_b', '', 'a--']) {
      const b = await runSet({ home: s.home, args: [ACCOUNT, `--owner=${bad}`, '--config-dir', s.configDir], input: `${TOKEN}\n` });
      assertExit(b, 2);
    }
  });
});
