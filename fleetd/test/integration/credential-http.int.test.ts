// 7f, integration: fleetd's credential helper against a real smart-HTTP repo with basic auth (STEP-7-PLAN §3 7f
// "credentialArgs(p, a, base)"; §0 "GitHub, as built in step 2"; G542; DESIGN §2b "a credential helper fleetd sets per
// command").
//
// The forge: a Node HTTPS server (a throwaway self-signed certificate for 127.0.0.1, trusted through GIT_SSL_CAINFO
// only; G563: fleetd's git allows only the file and https transports, src/git/run.ts:25-30, so the plan's
// `http://127.0.0.1` would be refused before any credential is asked) that runs `git http-backend` as CGI over a bare repo under GIT_PROJECT_ROOT (a temp
// dir, `http.receivepack true`, GIT_HTTP_EXPORT_ALL). Every request without `Authorization: Basic
// base64("x-access-token:" + accepted)` is answered 401 with `WWW-Authenticate: Basic realm="fleet-7f"`. The server
// logs each request's method and path (the "request log").
// fleetd's git: src/git/run.ts's git() under gitEnv(p, { gitDir: clone }) (GIT_TERMINAL_PROMPT=0, no askpass, its own
// HOME), with credentialArgs(p, 'owner', 'https://127.0.0.1:<port>') (the seam in test/runners/forge-token.test.ts).
//
// Rules pinned [source]:
//   H1 push and fetch succeed with the account's token file [§3 7f; G542].
//   H2 with a wrong token in the file they fail with git's authentication error and no prompt (the server saw 401s
//      after a credentialed retry: the helper was asked and answered) [§3 7f].
//   H3 after `fleet github-token set owner` replaces the file, the next push uses the new token: read at each `get`
//      [§3 7f; forge.ts's header "a rotated file answers the new token"].
//   H4 GIT_TRACE output shows the token file's path, never the token; the server's request log never holds the token
//      or its base64 form [§3 7f; DESIGN §2b].
// Token: `ghp-FAKE-test-token` (and `ghp-FAKE-test-token-2` after the rotation). No network beyond 127.0.0.1.
// The cases run in order on one forge (H3 pushes on top of H1's main).
// Fails today: credentialArgs ignores the base, so its helper is keyed to https://github.com and the https://127.0.0.1 forge
// gets no credentials (H1, H4 fail on the push; H2 fails its "the helper answered" control);
// `fleet github-token set` does not exist (H3).

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

import { paths, type Paths } from '../../src/daemon/paths.ts';
import { ensureGitconfig, gitEnv } from '../../src/git/env.ts';
import { git } from '../../src/git/run.ts';
import { credentialArgs, githubTokenFile } from '../../src/runners/forge.ts';
import { bareRepo, fleetClone, sh } from '../helpers/git-repo.ts';
import { tmpDir } from '../helpers/tmp.ts';

const TOKEN = 'ghp-FAKE-test-token';
const TOKEN2 = 'ghp-FAKE-test-token-2';
const BACKEND = '/usr/lib/git-core/git-http-backend';
const SKIP: string | false = [BACKEND, '/usr/bin/git', '/usr/bin/openssl'].every((f) => fs.existsSync(f)) ? false : `needs ${BACKEND}, git and openssl`;
const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const FLEET = path.join(REPO, 'fleetd', 'src', 'cli', 'fleet.ts');
const b64 = (t: string): string => Buffer.from(`x-access-token:${t}`).toString('base64');

// ---- the smart-HTTP forge ----

interface Forge { url: string; root: string; accepted: string; log: string[]; denied: number; authed401: number; close(): Promise<void> }

/** A self-signed certificate for 127.0.0.1 (its own CA): { key, cert } paths. */
function selfSigned(dir: string): { key: string; cert: string } {
  const key = path.join(dir, 'forge.key');
  const cert = path.join(dir, 'forge.crt');
  const r = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `harness: openssl: ${r.stderr}`);
  return { key, cert };
}

async function forge(root: string, tls: { key: string; cert: string }): Promise<Forge> {
  const f: Forge = { url: '', root, accepted: TOKEN, log: [], denied: 0, authed401: 0, close: async () => {} };
  const server = https.createServer({ key: fs.readFileSync(tls.key), cert: fs.readFileSync(tls.cert) }, (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    f.log.push(`${req.method} ${u.pathname}${u.search}`);
    const auth = req.headers.authorization;
    if (auth !== `Basic ${b64(f.accepted)}`) {
      if (auth === undefined) f.denied++; else f.authed401++;
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fleet-7f"', 'Content-Type': 'text/plain' });
      res.end('auth required\n');
      return;
    }
    const body: Buffer[] = [];
    req.on('data', (d: Buffer) => body.push(d));
    req.on('end', () => {
      const input = Buffer.concat(body);
      const env: Record<string, string> = {
        PATH: '/usr/bin:/bin', GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        HOME: '/nonexistent', REQUEST_METHOD: req.method ?? 'GET', PATH_INFO: decodeURIComponent(u.pathname),
        QUERY_STRING: u.search.replace(/^\?/, ''), CONTENT_TYPE: req.headers['content-type'] ?? '',
        CONTENT_LENGTH: String(input.length), REMOTE_USER: 'x-access-token', REMOTE_ADDR: '127.0.0.1',
        SERVER_PROTOCOL: 'HTTP/1.1', GATEWAY_INTERFACE: 'CGI/1.1',
      };
      if (req.headers['content-encoding'] !== undefined) env.HTTP_CONTENT_ENCODING = String(req.headers['content-encoding']);
      if (req.headers['git-protocol'] !== undefined) env.HTTP_GIT_PROTOCOL = String(req.headers['git-protocol']);
      const cgi = spawnSync(BACKEND, [], { env, input, maxBuffer: 64 * 1024 * 1024 });
      const out = cgi.stdout ?? Buffer.alloc(0);
      let end = out.indexOf('\r\n\r\n');
      let sep = 4;
      if (end < 0) { end = out.indexOf('\n\n'); sep = 2; }
      if (end < 0) { res.writeHead(500); res.end(String(cgi.stderr ?? '')); return; }
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of out.subarray(0, end).toString('latin1').split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10);
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.end(out.subarray(end + sep));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  f.url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () => new Promise((r) => server.close(() => r()));
  return f;
}

// ---- the world: fleetd's paths, a clone with a commit, the account's token file, the forge ----

let root = '';
let p: Paths;
let clone = '';
let src = '';
let fg: Forge;
let caFile = '';
const BARE = 'acme/widget.git';

function writeToken(t: string): void {
  const f = githubTokenFile(p, 'owner');
  fs.writeFileSync(f, `${t}\n`, { mode: 0o600 });
  fs.chmodSync(f, 0o600);
}
const cred = (): string[] => credentialArgs(p, 'owner', fg.url);
/** fleetd's git env on the clone, plus the test CA (the only addition: the forge's certificate is self-signed). */
const env = () => { const e = gitEnv(p, { gitDir: clone }); return { ...e, env: { ...e.env, GIT_SSL_CAINFO: caFile } }; };

/** Runs fleetd's git; resolves { ok, err }. */
async function run(args: string[], extra: Record<string, string> = {}): Promise<{ ok: boolean; err: string }> {
  const e = env();
  try {
    await git({ ...e, env: { ...e.env, ...extra } }, [...cred(), ...args], { timeoutMs: 30_000 });
    return { ok: true, err: '' };
  } catch (x) {
    return { ok: false, err: x instanceof Error ? x.message : String(x) };
  }
}
const forgeHead = (ref: string): string => sh(path.join(root, 'forge', BARE), ['for-each-ref', '--format=%(objectname)', ref]);
const cloneHead = (ref: string): string => sh(clone, ['for-each-ref', '--format=%(objectname)', ref]);

function assertNoToken(text: string, what: string): void {
  for (const t of [TOKEN, TOKEN2, b64(TOKEN), b64(TOKEN2)]) assert.ok(!text.includes(t), `${what} holds ${t}`);
}

describe('the credential helper against a smart-HTTP forge with basic auth', { skip: SKIP, timeout: 120_000 }, () => {
  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'fleetd-7f-http-')));
    p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
    fs.mkdirSync(path.join(p.configDir, 'accounts'), { recursive: true, mode: 0o750 });
    fs.writeFileSync(path.join(p.configDir, 'accounts', 'owner.json'), '{"names":["Andrew"]}\n');
    ensureGitconfig(p);
    const c = fleetClone(path.join(p.projects, 'GitHub', 'acme', 'widget'), path.join(root, 'src'), { files: { 'README.md': 'hello\n' } });
    clone = c.clone;
    src = c.src;
    const bare = path.join(root, 'forge', BARE);
    bareRepo(bare);
    sh(bare, ['config', 'http.receivepack', 'true']);
    writeToken(TOKEN);
    const tls = selfSigned(root);
    caFile = tls.cert;
    fg = await forge(path.join(root, 'forge'), tls);
  });
  after(async () => {
    await fg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('H1, H4: push then fetch succeed; GIT_TRACE names the token file, never the token; the request log neither', async () => {
    const head = cloneHead('refs/heads/main');
    const traced = await (async () => {
      const e = env();
      const traceFile = path.join(root, 'trace.log');
      try {
        await git({ ...e, env: { ...e.env, GIT_TRACE: traceFile } }, [...cred(), 'push', '--porcelain', `${fg.url}/${BARE}`, `${head}:refs/heads/main`], { timeoutMs: 30_000 });
      } catch (x) {
        assert.fail(`push failed: ${x instanceof Error ? x.message : String(x)}`);
      }
      return fs.readFileSync(traceFile, 'utf8');
    })();
    assert.equal(forgeHead('refs/heads/main'), head, 'the forge has main');
    assert.ok(fg.denied >= 1, 'harness: the first request was challenged (the helper had to answer)');
    assert.ok(traced.includes(githubTokenFile(p, 'owner')), 'GIT_TRACE shows the helper reading the file path');
    assertNoToken(traced, 'GIT_TRACE output');

    const f = await run(['fetch', '--porcelain', `${fg.url}/${BARE}`, 'refs/heads/main:refs/remotes/forge/main']);
    assert.ok(f.ok, f.err);
    assert.equal(cloneHead('refs/remotes/forge/main'), head);
    assertNoToken(fg.log.join('\n'), 'the request log');
  });

  it('H2: a wrong token file → git\'s authentication error, no prompt; the helper\'s credentials were tried', async () => {
    writeToken('ghp-FAKE-wrong-token');
    const before401 = fg.authed401;
    try {
      const r = await run(['fetch', `${fg.url}/${BARE}`, 'refs/heads/main:refs/remotes/forge/wrong']);
      assert.equal(r.ok, false);
      assert.match(r.err, /Authentication failed|could not read Username|terminal prompts disabled/i);
      assert.ok(fg.authed401 > before401, 'a credentialed request was refused: the helper answered (not a missing helper)');
      assertNoToken(r.err, 'the error');
    } finally {
      writeToken(TOKEN);
    }
  });

  it('H3: `fleet github-token set owner` replaces the file; the next push uses the new token', async () => {
    const c = spawn(process.execPath, ['--import', 'tsx', FLEET, 'github-token', 'set', 'owner', '--config-dir', p.configDir], {
      cwd: REPO, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(root, 'home'), LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.stdin.end(`${TOKEN2}\n`);
    const code = await new Promise<number | null>((r) => c.on('close', r));
    assert.equal(code, 0, out);
    assertNoToken(out, 'the CLI output');
    fg.accepted = TOKEN2;
    fs.writeFileSync(path.join(src, 'README.md'), 'hello again\n');
    sh(src, ['commit', '-qam', 'second']);
    sh(src, ['push', '-q', clone, 'main']);
    const head = cloneHead('refs/heads/main');
    const r = await run(['push', '--porcelain', `${fg.url}/${BARE}`, `${head}:refs/heads/main`]);
    assert.ok(r.ok, r.err);
    assert.equal(forgeHead('refs/heads/main'), head, 'pushed with the new token');
    assertNoToken(fg.log.join('\n'), 'the request log');
  });
});
