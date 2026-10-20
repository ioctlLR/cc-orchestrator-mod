// Sub-item 3b, integration: fleetd's bubblewrap lines run for real (STEP-2-PLAN §3 "3b", §2.5, G38; DESIGN §6
// Sandboxes, §4 Bootstrap "Egress", §13 Sandbox). The argv rules and the seams are pinned in
// test/sandbox/bwrap.test.ts; this file checks they hold under /usr/bin/bwrap.
//
// Run by the orchestrator: `node --import tsx --test test/integration/sandbox.int.test.ts` from fleetd/. A
// local-model job cannot run it (its own sandbox has no user namespaces to give): every test skips with the
// reason when bwrap cannot run here (the probe esa-smoke.int.test.ts uses).
//
// No traffic leaves the host: the sandbox's own network namespace has only loopback; the netLine case talks to
// 3a's EgressProxy with `resolve` and `dial` injected (as test/egress/proxy.test.ts does), so the "allowed host"
// is a local echo server.
//
// Pinned here:
//   - scriptLine: a TCP connect to a port the host listens on (127.0.0.1) is refused inside, and one to
//     192.0.2.1 (TEST-NET-1) fails ENETUNREACH (no route, so no packet is sent); the process sees exactly
//     the env it was given (plus PWD, which bwrap's --chdir sets); HOME is empty (the real home is a tmpfs, home = os.homedir()); the rw bind is written through to
//     the host; the ro bind refuses a write (EROFS); a masked dir inside the rw bind is empty although the
//     host's has a file.
//   - The bare clone bound ro: `git log` reads it, `git update-ref` fails and moves nothing [§13 Sandbox].
//   - netLine: with HOME the real home as a tmpfs, the forwarder (fleetd/assets, under the home) still runs;
//     the command reaches the allowed host through HTTPS_PROXY (CONNECT, 200, bytes echoed unchanged),
//     HTTP_PROXY and both lowercase forms are the same URL and NO_PROXY is unset; a refused host gets 403 and its `host:port` key is in
//     close()'s list and in the proxy's log; a direct connect (the host's loopback port, 192.0.2.1) fails the
//     same as in scriptLine: the proxy is the only route.
//   - Both lines exit with the command's status (netLine through the forwarder).
//   - Both lines start a new session (`--new-session`, no TIOCSTI): the command's session id, read from
//     /proc/self/stat inside the pid namespace, is not 0 (0 = a session begun outside it).
//   - A node under HOME (process.execPath, when it is there, e.g. nvm) runs the forwarder: netLine binds it.
//   The probes run /usr/bin/node (outside HOME); those tests skip when it is absent.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { EgressProxy, type Refusal } from '../../src/egress/proxy.ts';
import { netLine, scriptLine, type LineSpec } from '../../src/sandbox/bwrap.ts';
import { realClock } from '../../src/util/clock.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';

const BWRAP = '/usr/bin/bwrap';
const NODE = '/usr/bin/node';
const HOME = os.homedir();
const NODE_SKIP: string | false = fs.existsSync(NODE) ? false : `${NODE} is absent (the probes need a node outside HOME)`;
const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);
const EXEC_UNDER_HOME_SKIP: string | false = within(process.execPath, HOME) ? false
  : `process.execPath ${process.execPath} is not under HOME ${HOME}`;

function bwrapSkip(): string | false {
  const r = spawnSync(BWRAP, ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  return r.status === 0 ? false : `bwrap cannot run here (${BWRAP} probe: ${r.error?.message ?? `exit ${r.status}`})`;
}
const SKIP = bwrapSkip();
if (SKIP) process.stdout.write(`SKIP sandbox: ${SKIP}\n`);

function run(argv: string[], ms = 20_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(BWRAP, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' });

function fixture() {
  const root = fs.realpathSync(tmpDir('fleetd-sbx-'));
  const p = (r: string) => path.join(root, r);
  for (const d of ['wt/secret', 'ro', 'src']) fs.mkdirSync(p(d), { recursive: true });
  fs.writeFileSync(p('wt/secret/token'), 'hunter2');
  fs.writeFileSync(p('ro/readme'), 'ro');
  git('-C', p('src'), 'init', '-q', '-b', 'main');
  fs.writeFileSync(p('src/f'), 'f');
  git('-C', p('src'), 'add', 'f');
  git('-C', p('src'), 'commit', '-q', '-m', 'first');
  git('clone', '-q', '--bare', p('src'), p('bare.git'));
  return { root, wt: p('wt'), secret: p('wt/secret'), ro: p('ro'), bare: p('bare.git') };
}

function spec(f: ReturnType<typeof fixture>, command: string[], env: Record<string, string> = {}): LineSpec {
  return {
    cwd: f.wt, ro: [f.ro, f.bare], rw: [f.wt], homeBinds: [], masked: [f.secret], home: HOME, command,
    env: { PATH: '/usr/bin:/bin', HOME, LANG: 'C.UTF-8', ...env },
  };
}

async function hostListener(): Promise<{ port: number; server: net.Server }> {
  const server = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  after(() => new Promise<void>((r) => server.close(() => r())));
  return { port: (server.address() as net.AddressInfo).port, server };
}

const PROBE = `
const net = require('node:net'), fs = require('node:fs');
const e = process.env, out = {};
out.env = Object.keys(e).sort();
out.pwd = e.PWD;
const stat = fs.readFileSync('/proc/self/stat', 'utf8');
out.sid = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3];
out.home = fs.readdirSync(e.HOME);
out.secret = fs.readdirSync(e.T_SECRET);
fs.writeFileSync(e.T_WT + '/written', 'ok');
try { fs.writeFileSync(e.T_RO + '/x', 'no'); out.roWrite = 'ok'; } catch (err) { out.roWrite = err.code; }
const tryConnect = (host, port) => new Promise((r) => {
  const s = net.connect({ host, port });
  const t = setTimeout(() => { s.destroy(); r('timeout'); }, 3000);
  s.on('connect', () => { clearTimeout(t); s.destroy(); r('connected'); });
  s.on('error', (err) => { clearTimeout(t); r(err.code); });
});
(async () => {
  out.loopback = await tryConnect('127.0.0.1', Number(e.T_PORT));
  out.external = await tryConnect('192.0.2.1', 443);
  console.log(JSON.stringify(out));
})();`;

describe('scriptLine under bwrap', { skip: SKIP }, () => {
  it('has no network, only the given env, an empty HOME, rw and ro binds as asked, and the mask', { skip: NODE_SKIP }, async () => {
    const f = fixture();
    const { port } = await hostListener();
    const env = { T_WT: f.wt, T_RO: f.ro, T_SECRET: f.secret, T_PORT: String(port) };
    const s = spec(f, [NODE, '-e', PROBE], env);
    const r = await run(scriptLine(s));
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.deepEqual(out.env, [...Object.keys(s.env), 'PWD'].sort(), 'exactly the given env, plus the PWD bwrap sets');
    assert.equal(out.pwd, f.wt);
    assert.notEqual(out.sid, '0', 'a session of its own (--new-session)');
    // With os.tmpdir() under HOME, the fixture's binds make mount points there, so HOME is not empty.
    if (!within(os.tmpdir(), HOME)) assert.deepEqual(out.home, [], 'the real home is an empty tmpfs');
    assert.deepEqual(out.secret, [], 'the masked dir is empty inside');
    assert.ok(fs.existsSync(path.join(f.secret, 'token')), 'and untouched on the host');
    assert.equal(fs.readFileSync(path.join(f.wt, 'written'), 'utf8'), 'ok', 'the rw bind writes through');
    assert.equal(out.roWrite, 'EROFS');
    assert.equal(out.loopback, 'ECONNREFUSED', 'the host\'s loopback is not the sandbox\'s');
    assert.equal(out.external, 'ENETUNREACH', 'no route but loopback: nothing is sent');
  });

  it('binds the bare clone read-only: git reads it, update-ref fails', async () => {
    const f = fixture();
    const before = git('--git-dir', f.bare, 'for-each-ref');
    const log = await run(scriptLine(spec(f, ['/usr/bin/git', '--git-dir', f.bare, 'log', '--oneline'])));
    assert.equal(log.code, 0, log.stderr);
    assert.match(log.stdout, /first/);
    const upd = await run(scriptLine(spec(f, ['/usr/bin/git', '--git-dir', f.bare, 'update-ref', 'refs/heads/evil', 'HEAD'])));
    assert.notEqual(upd.code, 0);
    assert.equal(git('--git-dir', f.bare, 'for-each-ref'), before, 'no ref moved');
  });

  it('exits with the command\'s status', async () => {
    const f = fixture();
    assert.equal((await run(scriptLine(spec(f, ['/bin/sh', '-c', 'exit 3'])))).code, 3);
  });
});

const CLIENT = `
const net = require('node:net');
const e = process.env;
const u = new URL(e.HTTPS_PROXY);
const stat = require('node:fs').readFileSync('/proc/self/stat', 'utf8');
const sid = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3];
function via(target, payload) {
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port), u.hostname);
    let buf = Buffer.alloc(0), status = 0;
    const t = setTimeout(() => { s.destroy(); resolve({ status, echo: 'timeout' }); }, 5000);
    s.on('error', (err) => { clearTimeout(t); resolve({ status, echo: err.code }); });
    s.on('connect', () => s.write('CONNECT ' + target + ' HTTP/1.1\\r\\nHost: ' + target + '\\r\\n\\r\\n'));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!status) {
        const i = buf.indexOf('\\r\\n\\r\\n');
        if (i < 0) return;
        status = Number(buf.subarray(0, i).toString('latin1').split(' ')[1]);
        buf = buf.subarray(i + 4);
        if (status !== 200) { clearTimeout(t); s.destroy(); return resolve({ status, echo: '' }); }
        s.write(payload);
      }
      if (buf.length >= payload.length) { clearTimeout(t); s.destroy(); resolve({ status, echo: buf.toString('latin1') }); }
    });
    s.on('close', () => { clearTimeout(t); resolve({ status, echo: buf.toString('latin1') }); });
  });
}
const tryConnect = (host, port) => new Promise((r) => {
  const s = net.connect({ host, port });
  const t = setTimeout(() => { s.destroy(); r('timeout'); }, 3000);
  s.on('connect', () => { clearTimeout(t); s.destroy(); r('connected'); });
  s.on('error', (err) => { clearTimeout(t); r(err.code); });
});
(async () => {
  const loopback = await tryConnect('127.0.0.1', Number(e.T_PORT));
  const external = await tryConnect('192.0.2.1', 443);
  const allowed = await via('files.example.test:443', '\\x16\\x03\\x01ping-3b');
  const refused = await via('evil.example.test:443', 'x');
  console.log(JSON.stringify({ proxy: e.HTTPS_PROXY, http: e.HTTP_PROXY, httpsLower: e.https_proxy, httpLower: e.http_proxy, noProxy: e.NO_PROXY ?? e.no_proxy ?? null, sid, loopback, external, allowed, refused }));
})();`;

describe('netLine under bwrap, through the forwarder and 3a\'s proxy', { skip: SKIP }, () => {
  async function proxied() {
    const up = net.createServer((c) => c.pipe(c));
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    after(() => new Promise<void>((r) => up.close(() => r())));
    const upPort = (up.address() as net.AddressInfo).port;
    const runDir = fs.mkdtempSync('/tmp/fleet-sbx-'); // short: sun_path
    after(() => removeTree(runDir));
    const logs: Refusal[] = [];
    const proxy = new EgressProxy({
      runDir, clock: realClock, log: (r) => logs.push(r),
      resolve: async (h) => {
        if (h === 'files.example.test') return ['93.184.216.34'];
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${h}`), { code: 'ENOTFOUND' });
      },
      dial: () => net.connect(upPort, '127.0.0.1'),
    });
    const box = await proxy.open('sbx3b', ['files.example.test:443']);
    let closed: Promise<string[]> | undefined;
    const close = () => (closed ??= box.close());
    after(() => close().then(() => undefined, () => undefined));
    return { box, logs, close };
  }

  it('reaches the allowed host through HTTPS_PROXY and refuses another, logged', { skip: NODE_SKIP }, async () => {
    const f = fixture();
    const { box, logs, close } = await proxied();
    const { port } = await hostListener();
    assert.notEqual(port, 18_080);
    const s = spec(f, [NODE, '-e', CLIENT], { T_PORT: String(port) });
    const r = await run(netLine({ ...s, proxySocket: box.socket, port: 18_080, node: NODE }));
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { proxy: string; http: string; httpsLower: string; httpLower: string; noProxy: string | null; sid: string; loopback: string; external: string;
      allowed: { status: number; echo: string }; refused: { status: number; echo: string } };
    assert.equal(out.proxy, 'http://127.0.0.1:18080');
    assert.equal(out.http, out.proxy);
    assert.equal(out.httpsLower, out.proxy);
    assert.equal(out.httpLower, out.proxy);
    assert.equal(out.noProxy, null);
    assert.notEqual(out.sid, '0', 'a session of its own (--new-session), inherited through the forwarder');
    assert.equal(out.loopback, 'ECONNREFUSED', 'the host\'s loopback is not reachable directly');
    assert.equal(out.external, 'ENETUNREACH', 'nor any address: the proxy is the only route');
    assert.deepEqual(out.allowed, { status: 200, echo: '\x16\x03\x01ping-3b' }, 'tunnelled and echoed unchanged');
    assert.equal(out.refused.status, 403);
    assert.ok((await close()).includes('evil.example.test:443'), 'close() names the refused host');
    assert.ok(logs.some((l) => l.host === 'evil.example.test' && l.sandbox === 'sbx3b'));
  });

  it('exits with the command\'s status through the forwarder', { skip: NODE_SKIP }, async () => {
    const f = fixture();
    const { box } = await proxied();
    const r = await run(netLine({ ...spec(f, ['/bin/sh', '-c', 'exit 3']), proxySocket: box.socket, port: 18_081, node: NODE }));
    assert.equal(r.code, 3, r.stderr);
  });

  it('runs the forwarder with a node under HOME (process.execPath), bound by netLine', { skip: EXEC_UNDER_HOME_SKIP }, async () => {
    const f = fixture();
    const { box } = await proxied();
    const s = spec(f, [process.execPath, '-e', 'process.exit(7)']);
    const r = await run(netLine({ ...s, proxySocket: box.socket, port: 18_082 }));
    assert.equal(r.code, 7, r.stderr);
  });
});
