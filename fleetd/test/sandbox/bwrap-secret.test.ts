// Sub-item 4a: the secret route and the sandboxed spawn (STEP-2-PLAN §2.8 "4a", §3 "4a"; DESIGN §11a, the token
// paragraph: "it goes to bwrap as `--setenv` arguments read from an inherited pipe (`--args <fd>`)"; SPIKE §14
// item 4). No bwrap runs here: the real run is test/integration/sandbox-secret.int.test.ts.
//
// Seams (src/sandbox/bwrap.ts, src/sandbox/spawn.ts):
//   export interface SecretNetSpec extends NetSpec { secrets: Record<string, string> }
//   export function netLineSecret(s: SecretNetSpec, fd: number): { argv: string[]; payload: Buffer };
//   export function spawnSandboxed(argv: string[], payload: Buffer,
//     o: { cwd: string; stdio: 'pipe'; bwrap?: string }): ChildProcess;
// `o.bwrap` (default /usr/bin/bwrap) is the test-writer's added seam: the spawn cases point it at a fake bwrap.
//
// Pinned here:
//   - argv is netLine's for the same spec with exactly `--args <fd>` inserted before the `--` that starts the
//     forwarder (so after `--clearenv` and the plain `--setenv` list), nothing else changed: the mounts, the
//     plain env, the proxy variables and esaMounts' tail check are netLine's.
//   - No secret value, and no `--setenv K` for a secret key, is anywhere in argv.
//   - payload is exactly `--setenv\0K\0V\0` per secret, in the secrets' order; `secrets: {}` gives an empty one.
//   - Refused, naming the offending key or fd and never quoting the secret value: a key also in env, a proxy
//     variable as a secret, a key outside /^[A-Z_][A-Z0-9_]*$/, a value that is empty or holds NUL, an fd < 3 or
//     not an integer.
//   - spawnSandboxed: the child's env is {} (bwrap's own environ holds no secret), its argv is the given one, the
//     payload arrives whole on the fd named by `--args` and that pipe is ended (bwrap reads it to EOF); an argv
//     with no `--args <fd>`, more than one, a trailing one with no value, or a value that is not an integer >= 3
//     is refused before anything runs (the message never quoting the value); a spawn that fails surfaces as one
//     'error' on the child; a payload write that fails (the reader closed the fd; a 1 MiB value keeps the write
//     pending, so the error is deterministic: EPIPE or ECONNRESET, Node's stdio pipes being socketpairs) kills
//     the child (ended by a signal, promptly) and emits exactly one 'error'.
//
// Tests use the fake token only, never a real one.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { netLine, netLineSecret, type SecretNetSpec } from '../../src/sandbox/bwrap.ts';
import { spawnSandboxed } from '../../src/sandbox/spawn.ts';
import { removeTree } from '../helpers/tmp.ts';

const TOKEN = 'sk-ant-oat01-FAKE-test-token';
const NODE = '/usr/bin/node';

/** Real dirs under a fresh dir in /tmp (short, for sun_path), with a listening unix socket as the proxy's. */
async function world() {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fleetd-bws-'));
  after(() => removeTree(root));
  const p = (r: string) => path.join(root, r);
  for (const d of ['home/.cfg', 'wt', 'ro', 'masked']) fs.mkdirSync(p(d), { recursive: true });
  const sock = p('egress.sock');
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(sock, r));
  after(() => new Promise<void>((r) => srv.close(() => r())));
  return { root, home: p('home'), cfg: p('home/.cfg'), wt: p('wt'), ro: p('ro'), masked: p('masked'), sock };
}

function spec(w: Awaited<ReturnType<typeof world>>, o: Partial<SecretNetSpec> = {}): SecretNetSpec {
  return {
    cwd: w.wt, ro: [w.ro], rw: [w.wt], homeBinds: [{ path: w.cfg, rw: true }], masked: [w.masked], home: w.home,
    env: { HOME: w.home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'dumb', CLAUDE_CONFIG_DIR: w.cfg },
    command: ['/usr/bin/true', '-p'], proxySocket: w.sock, port: 47613, node: NODE,
    secrets: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, ...o,
  };
}

/** netLine's argv with `--args <fd>` where the A-S spike put it: before the `--` after `--clearenv`. */
function expected(plain: string[], fd: number): string[] {
  const sep = plain.indexOf('--', plain.indexOf('--clearenv'));
  return [...plain.slice(0, sep), '--args', String(fd), ...plain.slice(sep)];
}

describe('netLineSecret: argv', () => {
  it('is netLine\'s argv for the same spec with only `--args <fd>` inserted before the forwarder\'s `--`', async () => {
    const w = await world();
    const s = spec(w);
    const { secrets: _, ...plainSpec } = s;
    const { argv } = netLineSecret(s, 3);
    assert.deepEqual(argv, expected(netLine(plainSpec), 3));
  });

  it('puts `--args` after `--clearenv` and every plain `--setenv` (bwrap applies --clearenv first)', async () => {
    const w = await world();
    const { argv } = netLineSecret(spec(w), 5);
    const clear = argv.indexOf('--clearenv');
    const at = argv.indexOf('--args');
    assert.ok(clear >= 0 && at > clear, '--args after --clearenv');
    assert.equal(argv[at + 1], '5');
    assert.equal(argv.filter((v) => v === '--args').length, 1);
    const lastSetenv = argv.lastIndexOf('--setenv');
    assert.ok(lastSetenv < at, 'no plain --setenv after --args');
    assert.equal(argv[at + 2], '--', 'the forwarder\'s `--` follows at once');
    assert.equal(argv[at + 3], NODE);
  });

  it('holds no secret value and no `--setenv` for a secret key, anywhere in argv', async () => {
    const w = await world();
    const { argv } = netLineSecret(spec(w, { secrets: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SECRET_X: 'x-value-42' } }), 3);
    const joined = argv.join('\0');
    for (const v of [TOKEN, 'x-value-42']) {
      assert.ok(!argv.some((a) => a.includes(v)), `secret value in argv: ${v}`);
      assert.ok(!joined.includes(v));
    }
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'SECRET_X']) {
      assert.ok(!argv.some((a, i) => a === '--setenv' && argv[i + 1] === k), `--setenv ${k} in argv`);
    }
  });

  it('keeps the plain env and the proxy variables on argv as netLine sets them', async () => {
    const w = await world();
    const { argv } = netLineSecret(spec(w), 3);
    const has = (k: string, v: string) => argv.some((a, i) => a === '--setenv' && argv[i + 1] === k && argv[i + 2] === v);
    assert.ok(has('CLAUDE_CONFIG_DIR', w.cfg));
    assert.ok(has('HTTPS_PROXY', 'http://127.0.0.1:47613'));
    assert.ok(has('http_proxy', 'http://127.0.0.1:47613'));
  });
});

describe('netLineSecret: payload', () => {
  it('is exactly `--setenv\\0K\\0V\\0` per secret, in order', async () => {
    const w = await world();
    const { payload } = netLineSecret(spec(w, { secrets: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SECRET_X: 'a b=c' } }), 3);
    assert.ok(Buffer.isBuffer(payload));
    const want = Buffer.from(`--setenv\0CLAUDE_CODE_OAUTH_TOKEN\0${TOKEN}\0--setenv\0SECRET_X\0a b=c\0`, 'utf8');
    assert.ok(payload.equals(want), `payload ${JSON.stringify(payload.toString('utf8'))}`);
  });

  it('carries a non-ASCII value as UTF-8 bytes', async () => {
    const w = await world();
    const { payload } = netLineSecret(spec(w, { secrets: { SECRET_X: 'é✓' } }), 3);
    assert.ok(payload.equals(Buffer.from('--setenv\0SECRET_X\0é✓\0', 'utf8')));
  });

  it('is empty for no secrets, the argv still carrying `--args <fd>` (bwrap reads EOF and goes on)', async () => {
    const w = await world();
    const s = spec(w, { secrets: {} });
    const { secrets: _, ...plainSpec } = s;
    const { argv, payload } = netLineSecret(s, 3);
    assert.equal(payload.length, 0);
    assert.deepEqual(argv, expected(netLine(plainSpec), 3));
  });
});

describe('netLineSecret: refusals (each names the key or fd, never the value)', () => {
  async function refused(o: Partial<SecretNetSpec>, fd: number, names: RegExp): Promise<void> {
    const w = await world();
    assert.throws(() => netLineSecret(spec(w, o), fd), (e: Error) => {
      assert.match(e.message, names);
      assert.doesNotMatch(e.message, /not implemented/);
      assert.ok(!e.message.includes(TOKEN), 'the error quotes the secret value');
      assert.ok(!e.message.includes('v-secret'), 'the error quotes the secret value');
      return true;
    });
  }

  it('refuses a secret key that is also in env', async () => {
    const w = await world();
    await refused({ env: { ...spec(w).env, CLAUDE_CODE_OAUTH_TOKEN: 'v-secret-plain' }, secrets: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } }, 3,
      /CLAUDE_CODE_OAUTH_TOKEN/);
  });

  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    it(`refuses the proxy variable ${k} as a secret`, async () => {
      await refused({ secrets: { [k]: 'v-secret' } }, 3, new RegExp(k));
    });
  }

  for (const k of ['lower', 'https_proxy', '1LEAD', 'HY-PHEN', 'SP ACE', '', 'A=B', 'NUL\0K']) {
    it(`refuses the key ${JSON.stringify(k)} (outside /^[A-Z_][A-Z0-9_]*$/)`, async () => {
      const w = await world();
      assert.throws(() => netLineSecret(spec(w, { secrets: { [k]: 'v-secret' } }), 3), (e: Error) => {
        assert.match(e.message, /key/i);
        assert.doesNotMatch(e.message, /not implemented/);
        if (/^[\x20-\x7e]+$/.test(k)) assert.ok(e.message.includes(k), `names the key ${k}: ${e.message}`);
        assert.ok(!e.message.includes('v-secret'), 'the error quotes the secret value');
        return true;
      });
    });
  }

  it('refuses a value containing NUL, naming its key', async () => {
    await refused({ secrets: { SECRET_X: 'v-secret\0--setenv\0EVIL\0x' } }, 3, /SECRET_X/);
  });

  it('refuses an empty value, naming its key', async () => {
    await refused({ secrets: { SECRET_X: '' } }, 3, /SECRET_X/);
  });

  for (const fd of [0, 1, 2, -1, 3.5, Number.NaN]) {
    it(`refuses fd ${String(fd)}`, async () => {
      const w = await world();
      assert.throws(() => netLineSecret(spec(w), fd), (e: Error) => {
        assert.match(e.message, /fd/i);
        assert.ok(e.message.includes(String(fd)), `names the fd ${String(fd)}: ${e.message}`);
        assert.doesNotMatch(e.message, /not implemented/);
        return true;
      });
    });
  }

  it('still applies netLine\'s own refusals (a proxy variable in the plain env)', async () => {
    const w = await world();
    assert.throws(() => netLineSecret(spec(w, { env: { ...spec(w).env, HTTPS_PROXY: 'http://x' } }), 3), /HTTPS_PROXY/);
  });
});

// A fake bwrap: a node script that records its argv, its environ, its cwd and everything on the fd named by
// `--args` (read to EOF), then exits 0. Its output path is baked into its text: its env is {}.
function fakeBwrap(dir: string): { bin: string; out: string } {
  const out = path.join(dir, 'fake-bwrap.json');
  const bin = path.join(dir, 'fake-bwrap');
  fs.writeFileSync(bin, `#!${NODE}
const fs = require('node:fs');
const argv = process.argv.slice(2);
const i = argv.indexOf('--args');
const fd = i >= 0 ? Number(argv[i + 1]) : -1;
let payload = null;
if (fd >= 0) payload = fs.readFileSync(fd).toString('base64');
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv, env: process.env, cwd: process.cwd(), payload }));
`, { mode: 0o755 });
  return { bin, out };
}

// A fake bwrap that closes the `--args` fd at once, unread, then sleeps: the payload write then fails (EPIPE).
function closingBwrap(dir: string): { bin: string; out: string } {
  const out = path.join(dir, 'closing-bwrap.started');
  const bin = path.join(dir, 'closing-bwrap');
  fs.writeFileSync(bin, `#!${NODE}
const fs = require('node:fs');
const argv = process.argv.slice(2);
// The marker first: closing the fd makes the parent's write fail and SIGKILL this process at once.
fs.writeFileSync(${JSON.stringify(out)}, 'started');
fs.closeSync(Number(argv[argv.indexOf('--args') + 1]));
setTimeout(() => {}, 30_000);
`, { mode: 0o755 });
  return { bin, out };
}

async function exited(child: ReturnType<typeof spawnSandboxed>, ms = 5_000): Promise<number | null> {
  const timer = setTimeout(() => child.kill('SIGKILL'), ms);
  try {
    const [code] = await once(child, 'exit');
    return code as number | null;
  } finally {
    clearTimeout(timer);
  }
}

describe('spawnSandboxed (on a fake bwrap)', () => {
  it('gives the child env {}, the argv as given, the cwd, and the whole payload on the `--args` fd, ended', async () => {
    const w = await world();
    const f = fakeBwrap(w.root);
    const { argv, payload } = netLineSecret(spec(w, { secrets: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } }), 3);
    const child = spawnSandboxed(argv, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin });
    // A payload left open would leave the fake blocked in readFileSync until the timeout kills it.
    assert.equal(await exited(child), 0);
    const got = JSON.parse(fs.readFileSync(f.out, 'utf8'));
    assert.deepEqual(got.argv, argv);
    assert.deepEqual(got.env, {}, 'bwrap\'s own environ must hold nothing');
    assert.equal(got.cwd, w.wt);
    assert.ok(Buffer.from(got.payload, 'base64').equals(payload));
  });

  it('opens the pipe at the fd `--args` names, not only at 3', async () => {
    const w = await world();
    const f = fakeBwrap(w.root);
    const { argv, payload } = netLineSecret(spec(w, { secrets: { SECRET_X: 'x-value-42' } }), 5);
    const child = spawnSandboxed(argv, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin });
    assert.equal(await exited(child), 0);
    const got = JSON.parse(fs.readFileSync(f.out, 'utf8'));
    assert.ok(Buffer.from(got.payload, 'base64').equals(Buffer.from('--setenv\0SECRET_X\0x-value-42\0')));
  });

  it('gives the caller stdin, stdout and stderr as pipes', async () => {
    const w = await world();
    const f = fakeBwrap(w.root);
    const { argv, payload } = netLineSecret(spec(w), 3);
    const child = spawnSandboxed(argv, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin });
    assert.ok(child.stdin && child.stdout && child.stderr);
    await exited(child);
  });

  it('refuses an argv with no `--args <fd>`, or with two, before spawning', async () => {
    const w = await world();
    const f = fakeBwrap(w.root);
    const { argv, payload } = netLineSecret(spec(w), 3);
    const none = argv.filter((_, i) => i !== argv.indexOf('--args') && i !== argv.indexOf('--args') + 1);
    const two = ['--args', '4', ...argv];
    for (const a of [none, two]) {
      assert.throws(() => spawnSandboxed(a, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin }), (e: Error) => {
        assert.match(e.message, /--args/);
        assert.doesNotMatch(e.message, /not implemented/);
        assert.ok(!e.message.includes(TOKEN), 'the error quotes the secret value');
        return true;
      });
    }
    assert.ok(!fs.existsSync(f.out), 'nothing ran');
  });

  for (const bad of ['0', '1', '2', 'x', '3.5', '-3', '']) {
    it(`refuses \`--args ${JSON.stringify(bad)}\` (not an integer >= 3) before spawning`, async () => {
      const w = await world();
      const f = fakeBwrap(w.root);
      const { argv, payload } = netLineSecret(spec(w), 3);
      const a = argv.map((v, i) => (argv[i - 1] === '--args' ? bad : v));
      assert.throws(() => spawnSandboxed(a, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin }), (e: Error) => {
        assert.match(e.message, /--args/);
        assert.doesNotMatch(e.message, /not implemented/);
        assert.ok(!e.message.includes(TOKEN), 'the error quotes the secret value');
        return true;
      });
      assert.ok(!fs.existsSync(f.out), 'nothing ran');
    });
  }

  it('refuses a trailing `--args` with no value before spawning', async () => {
    const w = await world();
    const f = fakeBwrap(w.root);
    const { argv, payload } = netLineSecret(spec(w), 3);
    const at = argv.indexOf('--args');
    const a = [...argv.slice(0, at), ...argv.slice(at + 2), '--args'];
    assert.throws(() => spawnSandboxed(a, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin }), (e: Error) => {
      assert.match(e.message, /--args/);
      assert.doesNotMatch(e.message, /not implemented/);
      assert.ok(!e.message.includes(TOKEN), 'the error quotes the secret value');
      return true;
    });
    assert.ok(!fs.existsSync(f.out), 'nothing ran');
  });

  it('surfaces a spawn that fails as one \'error\' on the child, never an unhandled rejection', async () => {
    const w = await world();
    const { argv, payload } = netLineSecret(spec(w), 3);
    const child = spawnSandboxed(argv, payload, { cwd: w.wt, stdio: 'pipe', bwrap: path.join(w.root, 'no-such-bwrap') });
    const errors: Error[] = [];
    child.on('error', (e) => errors.push(e));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /ENOENT/);
    assert.ok(!errors[0]!.message.includes(TOKEN));
  });

  it('kills the child and emits one \'error\' when the payload write fails (the reader closed the fd)', async () => {
    const w = await world();
    const f = closingBwrap(w.root);
    // Larger than any pipe buffer, so the write is still pending when the reader closes: EPIPE, every time.
    const big = 'B'.repeat(1 << 20);
    const { argv, payload } = netLineSecret(spec(w, { secrets: { SECRET_X: big } }), 3);
    const t0 = Date.now();
    const child = spawnSandboxed(argv, payload, { cwd: w.wt, stdio: 'pipe', bwrap: f.bin });
    const errors: Error[] = [];
    child.on('error', (e) => errors.push(e));
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    // Not events.once: it rejects on the very 'error' this test expects.
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((r) => child.once('exit', (c, sg) => r([c, sg])));
    clearTimeout(timer);
    await new Promise((r) => setTimeout(r, 100)); // let a late second 'error' show
    assert.ok(fs.existsSync(f.out), 'the fake bwrap started');
    assert.ok(Date.now() - t0 < 8_000, `ended only after ${Date.now() - t0} ms (the fake sleeps 30 s)`);
    assert.equal(code, null, 'killed, not a clean exit');
    assert.ok(signal, 'ended by a signal');
    assert.equal(errors.length, 1, `errors: ${errors.map((e) => e.message).join('; ')}`);
    assert.ok(!errors[0]!.message.includes(big.slice(0, 64)), 'the error quotes the secret value');
  });
});
