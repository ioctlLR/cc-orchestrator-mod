// Sub-item 7a: `fleet router-key set` (STEP-1-PLAN §3 7a, §7 G28; DESIGN §8, §2b "write their files directly").
//
// Spawned as `node --import tsx fleetd/src/cli/fleet.ts router-key set [--config-dir <dir>]` from the repo
// root, with a clean environment (PATH, HOME set to a temp dir, LANG; no ESA_ROUTER_API_KEY).
//
// Rules pinned here that DESIGN.md and G28 leave implicit:
//   - success is exit 0; empty or whitespace-only input is exit 1 with a message on stderr (the command's
//     own message: no stack trace), and no file is created or changed.
//   - <config>/router.key then holds the trimmed key, optionally followed by one "\n", mode 0600 whatever
//     the umask, written by rename (a replaced file gets a new inode; no temp file is left in the dir).
//   - without --config-dir the config dir is $HOME/.config/fleet (the daemon's default, §1 G2).
//   - G32: a missing config dir (the default or --config-dir) is created recursively, each level it creates
//     0750 whatever the umask; dirs that already exist keep their mode. Only a path that cannot be a dir (a
//     component is a regular file) is exit 1, with nothing created and that file unchanged.
//   - neither stdout nor stderr ever contains the key, on any path.
//   - "no socket call": a listening Unix socket at the daemon's default path ($HOME/run/fleetd.sock) gets
//     no connection.
//   - with a TTY stdin: a prompt containing "key" (any case) is written (stderr; under script(1) stdout and
//     stderr share the pty, so only the non-TTY tests prove stdout stays clean), echo is off before the key
//     is typed, and input ends at the first Enter (no EOF needed).
//
// Until src/cli/fleet.ts exists these fail on their exit-code assertions, whose messages carry the child's
// stderr (the module-not-found error).

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpDir } from '../helpers/tmp.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const FLEET = path.join(REPO, 'fleetd', 'src', 'cli', 'fleet.ts');
const KEY = 'sk-fleetd-SECRET-7f3a9c2e';
const KEY_FRAGMENT = 'SECRET-7f3a9c';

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

/**
 * Runs `fleet router-key set <args>` under `umask <umask>`, writing `input` (chunks, with a delay
 * between them) to stdin and then closing it.
 */
function runSet(opts: { home: string; args?: string[]; input: string | string[]; umask?: string; gapMs?: number }): Promise<Run> {
  const chunks = typeof opts.input === 'string' ? [opts.input] : opts.input;
  const c = spawn('/bin/sh', ['-c', `umask ${opts.umask ?? '022'}; exec "$0" "$@"`,
    process.execPath, '--import', 'tsx', FLEET, 'router-key', 'set', ...(opts.args ?? [])], {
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

function assertNoKey(r: Run, ...keys: string[]): void {
  for (const k of [KEY, KEY_FRAGMENT, ...keys]) {
    assert.ok(!r.stdout.includes(k), `stdout contains the key: ${JSON.stringify(r.stdout)}`);
    assert.ok(!r.stderr.includes(k), `stderr contains the key: ${JSON.stringify(r.stderr)}`);
  }
}

function assertExit(r: Run, code: number): void {
  assert.equal(r.code, code, `exit ${r.code}, want ${code}; stderr: ${r.stderr}`);
  // A refusal is the command's own message, not a crash (an uncaught error also exits 1).
  assert.ok(!/ERR_MODULE_NOT_FOUND|triggerUncaughtException|^\s+at /m.test(r.stderr), `crashed: ${r.stderr}`);
}

function setup(configName = 'config'): { home: string; configDir: string; keyFile: string } {
  const root = tmpDir();
  const home = path.join(root, 'home');
  const configDir = path.join(root, configName);
  fs.mkdirSync(home);
  fs.mkdirSync(configDir, { mode: 0o750 });
  return { home, configDir, keyFile: path.join(configDir, 'router.key') };
}

function assertKeyFile(file: string, key: string): void {
  const body = fs.readFileSync(file, 'utf8');
  assert.ok(body === key || body === key + '\n', `router.key holds ${JSON.stringify(body)}, want the trimmed key`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, `mode ${(fs.statSync(file).mode & 0o777).toString(8)}`);
}

describe('fleet router-key set', { timeout: 30_000 }, () => {
  it('reads stdin, trims it, writes <config>/router.key 0600 even under umask 000', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input: `  ${KEY}\n\n`, umask: '000' });
    assertExit(r, 0);
    assertKeyFile(s.keyFile, KEY);
    assertNoKey(r);
  });

  it('reads to EOF, not just the first chunk', async () => {
    const s = setup();
    const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input: ['sk-fleetd-SECRET-', '7f3a9c2e\n'], gapMs: 1000 });
    assertExit(r, 0);
    assertKeyFile(s.keyFile, KEY);
    assertNoKey(r);
  });

  it('replaces an existing key by rename: new inode, mode 0600, no temp file left, neither key printed', async () => {
    const s = setup();
    const old = 'sk-old-key-OLDSECRET-1b2c';
    fs.writeFileSync(s.keyFile, old + '\n', { mode: 0o644 });
    fs.chmodSync(s.keyFile, 0o644);
    const inodeBefore = fs.statSync(s.keyFile).ino;
    const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input: KEY + '\n' });
    assertExit(r, 0);
    assertKeyFile(s.keyFile, KEY);
    assert.notEqual(fs.statSync(s.keyFile).ino, inodeBefore, 'written in place, not by rename');
    assert.deepEqual(fs.readdirSync(s.configDir), ['router.key'], 'a temp file was left behind');
    assertNoKey(r, old, 'OLDSECRET');
  });

  for (const [name, input] of [['empty', ''], ['whitespace-only', ' \n\t \n']] as const) {
    it(`${name} input → exit 1, no file created`, async () => {
      const s = setup();
      const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input });
      assertExit(r, 1);
      assert.ok(r.stderr.trim().length > 0, 'an error message on stderr');
      assert.deepEqual(fs.readdirSync(s.configDir), [], 'something was written');
    });

    it(`${name} input → exit 1, an existing key file unchanged`, async () => {
      const s = setup();
      fs.writeFileSync(s.keyFile, KEY + '\n', { mode: 0o600 });
      fs.chmodSync(s.keyFile, 0o600);
      const past = new Date(Date.now() - 3600_000);
      fs.utimesSync(s.keyFile, past, past);
      const before = fs.statSync(s.keyFile);
      const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input });
      assertExit(r, 1);
      const now = fs.statSync(s.keyFile);
      assert.equal(fs.readFileSync(s.keyFile, 'utf8'), KEY + '\n');
      assert.equal(now.ino, before.ino);
      assert.equal(now.mode, before.mode);
      assert.equal(now.mtimeMs, before.mtimeMs);
      assert.deepEqual(fs.readdirSync(s.configDir), ['router.key']);
      assertNoKey(r);
    });
  }

  it("a config dir with a space and a quote in its path works", async () => {
    const s = setup("it's a config dir");
    const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input: KEY + '\n' });
    assertExit(r, 0);
    assertKeyFile(s.keyFile, KEY);
    assertNoKey(r);
  });

  it('without --config-dir it writes $HOME/.config/fleet/router.key', async () => {
    const s = setup();
    const dflt = path.join(s.home, '.config', 'fleet');
    fs.mkdirSync(dflt, { recursive: true, mode: 0o750 });
    const r = await runSet({ home: s.home, input: KEY + '\n' });
    assertExit(r, 0);
    assertKeyFile(path.join(dflt, 'router.key'), KEY);
    assert.deepEqual(fs.readdirSync(s.configDir), [], 'wrote to the --config-dir that was not given');
    assertNoKey(r);
  });

  const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

  it('a fresh install (no ~/.config): creates ~/.config/fleet 0750 per level under umask 000 (G32)', async () => {
    const s = setup();
    fs.chmodSync(s.home, 0o700);
    assert.equal(fs.existsSync(path.join(s.home, '.config')), false);
    const r = await runSet({ home: s.home, input: KEY + '\n', umask: '000' });
    assertExit(r, 0);
    assert.equal(modeOf(path.join(s.home, '.config')), 0o750, '~/.config');
    assert.equal(modeOf(path.join(s.home, '.config', 'fleet')), 0o750, '~/.config/fleet');
    assert.equal(modeOf(s.home), 0o700, 'HOME, which existed, was changed');
    assertKeyFile(path.join(s.home, '.config', 'fleet', 'router.key'), KEY);
    assertNoKey(r);
  });

  it('a missing nested --config-dir is created 0750 per level; an existing parent keeps its mode (G32)', async () => {
    const s = setup();
    const parent = path.dirname(s.configDir);
    fs.chmodSync(parent, 0o755);
    const nested = path.join(parent, 'a', 'b', 'fleet');
    const r = await runSet({ home: s.home, args: ['--config-dir', nested], input: KEY + '\n', umask: '000' });
    assertExit(r, 0);
    for (const d of [path.join(parent, 'a'), path.join(parent, 'a', 'b'), nested]) assert.equal(modeOf(d), 0o750, d);
    assert.equal(modeOf(parent), 0o755, 'the existing parent was changed');
    assertKeyFile(path.join(nested, 'router.key'), KEY);
    assertNoKey(r);
  });

  it('an existing config dir keeps its mode (G32)', async () => {
    const s = setup();
    fs.chmodSync(s.configDir, 0o755);
    const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input: KEY + '\n', umask: '000' });
    assertExit(r, 0);
    assert.equal(modeOf(s.configDir), 0o755);
    assertKeyFile(s.keyFile, KEY);
  });

  it('a --config-dir under a regular file → exit 1, nothing created, the file unchanged (G32)', async () => {
    const s = setup();
    const blocker = path.join(path.dirname(s.configDir), 'not-a-dir');
    fs.writeFileSync(blocker, 'plain file\n');
    const r = await runSet({ home: s.home, args: ['--config-dir', path.join(blocker, 'fleet')], input: KEY + '\n' });
    assertExit(r, 1);
    assert.ok(fs.statSync(blocker).isFile());
    assert.equal(fs.readFileSync(blocker, 'utf8'), 'plain file\n');
    assert.deepEqual(fs.readdirSync(path.dirname(s.configDir)).sort(), ['config', 'home', 'not-a-dir']);
    assertNoKey(r);
  });

  it("makes no socket call: a listener at the daemon's default socket gets no connection", async () => {
    const s = setup();
    const runDir = path.join(s.home, 'run');
    fs.mkdirSync(runDir, { mode: 0o750 });
    const sock = path.join(runDir, 'fleetd.sock');
    let connections = 0;
    const server = net.createServer((c) => { connections++; c.destroy(); });
    await new Promise<void>((r) => server.listen(sock, () => r()));
    try {
      const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input: KEY + '\n' });
      assertExit(r, 0);
      assertKeyFile(s.keyFile, KEY);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    assert.equal(connections, 0, 'fleet router-key set connected to the daemon socket');
  });

  const scriptVersion = spawnSync('script', ['--version'], { encoding: 'utf8' });
  const haveScript = scriptVersion.status === 0 && /util-linux/.test(scriptVersion.stdout + scriptVersion.stderr);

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
        // Give the command a moment after its prompt; echo must already be off by then.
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

  function sq(s: string): string {
    return `'${s.replaceAll("'", "'\\''")}'`;
  }

  it('with a TTY stdin it prompts, turns echo off, and ends the key at Enter (G28)',
    { skip: haveScript ? false : 'util-linux script(1) is not available for a pseudo-terminal' }, async () => {
      const s = setup();
      // Harness check: a reader that leaves echo on does show the typed line in the pty output.
      const control = await underPty(`printf 'Key: ' >&2; head -n1 > /dev/null`, s.home, /Key/, 'ECHO-CONTROL-LINE');
      assert.ok(control.prompted, 'control prompt seen');
      assert.ok(control.out.includes('ECHO-CONTROL-LINE'), `harness cannot see echo: ${JSON.stringify(control.out)}`);

      const cmd = `exec ${sq(process.execPath)} --import tsx ${sq(FLEET)} router-key set --config-dir ${sq(s.configDir)}`;
      const r = await underPty(cmd, s.home, /key/i, KEY);
      assert.ok(r.prompted, `no prompt containing "key": ${JSON.stringify(r.out)}`);
      assert.equal(r.code, 0, `exit ${r.code}; pty output: ${JSON.stringify(r.out)}`);
      assert.ok(!r.out.includes(KEY_FRAGMENT), `the key was echoed: ${JSON.stringify(r.out)}`);
      assertKeyFile(s.keyFile, KEY);
    });
});

describe('fleet router-key set: input limits and shape', { timeout: 30_000 }, () => {
  it('endless input → exit 1 within a bounded time, no file written', async () => {
    const s = setup();
    const c = spawn('/bin/sh', ['-c', 'yes sk-endless-input | exec "$0" "$@"',
      process.execPath, '--import', 'tsx', FLEET, 'router-key', 'set', '--config-dir', s.configDir], {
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
    assert.ok(stderr.trim().length > 0, 'an error message on stderr');
    assert.deepEqual(fs.readdirSync(s.configDir), []);
  });

  for (const [name, input] of [
    ['an inner newline', `${KEY}\nsk-second-line-9d1\n`],
    ['an inner space', `${KEY} sk-after-space-4e7\n`],
    ['a control character', `${KEY}\u0001sk-after-ctl-8b2\n`],
    ['a non-ASCII character', `${KEY}é\n`],
  ] as const) {
    it(`${name} → exit 1, the existing key file unchanged, no key in the output`, async () => {
      const s = setup();
      const old = 'sk-old-key-0c5d';
      fs.writeFileSync(s.keyFile, old + '\n', { mode: 0o600 });
      fs.chmodSync(s.keyFile, 0o600);
      const before = fs.statSync(s.keyFile);
      const r = await runSet({ home: s.home, args: ['--config-dir', s.configDir], input });
      assertExit(r, 1);
      assert.ok(r.stderr.trim().length > 0, 'an error message on stderr');
      assert.equal(fs.readFileSync(s.keyFile, 'utf8'), old + '\n');
      assert.equal(fs.statSync(s.keyFile).ino, before.ino);
      assert.deepEqual(fs.readdirSync(s.configDir), ['router.key']);
      assertNoKey(r, old, 'sk-second-line-9d1', 'sk-after-space-4e7', 'sk-after-ctl-8b2');
    });
  }
});
