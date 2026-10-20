// Sub-item 3a: the CONNECT egress proxy on a Unix socket, one per sandbox (STEP-2-PLAN §2.5, §3 "3a",
// §6 G48; DESIGN §4 Bootstrap "Egress", §6 Sandboxes, D-P6). Upstreams are local TCP servers; no test
// touches the internet or the real resolver.
//
// Contract this file relies on, from ../../src/egress/proxy.ts (§2.5's sketch plus the seams it lacks):
//   export interface Refusal {
//     sandbox: string;        // the id given to open()
//     host: string;           // normalized as allowlist.ts does; '' when the request names no target
//     port: number;           // 0 when the request names no target
//     reason: RefusalReason;  // from allowlist.ts: not-listed | port | ip-literal | blocked-address | not-connect | malformed
//     key: string;            // the dedupe key (allowlist.ts's rules, plus the non-CONNECT keys below)
//     at: number;             // clock.now() when refused
//   }
//   export class EgressProxy {
//     constructor(d: {
//       runDir: string;                                         // paths.run (`<state>/run`); sockets go in <runDir>/egress/
//       resolve?: (host: string) => Promise<string[]>;           // default: dns.lookup(host, { all: true })
//       dial?: (address: string, port: number) => net.Socket;   // default: net.connect({ host: address, port })
//       log: (r: Refusal) => void;
//       clock: Clock;
//       headerTimeoutMs?: number;                               // default 10_000
//       maxHeaderBytes?: number;                                // default 16_384
//       uid?: number;                                           // owner the egress dir must have; default process.getuid()
//       maxPending?: number;                                    // default MAX_PENDING
//       maxLive?: number;                                       // default MAX_LIVE
//       onAccept?: (sandbox: string) => void;                   // test seam, see below
//     });
//     open(id: string, allow: string[]): Promise<{ socket: string; close(): Promise<string[]> }>;
//   }
//   export const MAX_PENDING: number;       // 256
//   export const MAX_LIVE: number;          // 1024
//   export const MAX_REFUSED_KEYS: number;  // 1024
//   export const OVERFLOW_KEY = '(overflow)';
//
// Rules pinned here that DESIGN.md and the plan leave implicit (G48 fills the rest):
//   - Socket: `<runDir>/egress/<id>.sock`. The egress dir (and any missing parent) is created; the egress
//     dir is 0700 whatever the umask. An existing egress dir with any group or other bit, not a
//     directory, a symlink (to anything, a 0700 directory included; checked with lstat, never
//     followed), or owned by a uid other than `uid` makes open() reject naming it, mode untouched and
//     nothing created through it. A stale socket at the path (connecting to it is refused: its owner
//     died) is unlinked and replaced; a live listener there (another process owns it) and anything
//     else at the path make open() reject, and are left alone.
//     A path over 107 bytes (sun_path) rejects with a message naming the limit. id is
//     /^[A-Za-z0-9][A-Za-z0-9._-]*$/; anything else rejects. A second open() of a live id rejects.
//     A bad allow entry rejects (parseAllow's error) and creates no socket.
//   - One request per connection. The request head ends at the first CRLFCRLF; only the request line is
//     read (the Host header and every other header are ignored, never forwarded). Methods are
//     case-sensitive; CONNECT with HTTP/1.0 or HTTP/1.1 is accepted.
//   - Allowed: the host is resolved (with the normalized name, once) only after the allowlist passed;
//     if any answer is blocked (allowlist.ts isBlockedAddress, which fails closed on a non-address) the
//     request is refused 'blocked-address' and nothing is dialed. Otherwise dial() gets one of the
//     resolved addresses (an IP literal, never the name) and the CONNECT port. "HTTP/1.x 200" is sent
//     only once the upstream socket has connected; every byte after the request head (including bytes
//     that arrived in the same packet as the head) goes upstream unread and unmodified, and every
//     upstream byte comes back the same way. Either side closing ends both. No idle timeout on a tunnel.
//   - Policy refusals get "HTTP/1.x 403", malformed requests "HTTP/1.x 400" (431 also accepted for an
//     oversized head); then the connection closes and nothing is dialed. A resolver error, an empty
//     answer or a failed dial gets 502, is not a refusal (not logged, not in close()'s list).
//   - A request line that is not `method SP target SP HTTP/1.0|HTTP/1.1` (CRLF-terminated) is 'malformed';
//     a well-formed line with a method other than CONNECT is 'not-connect', whose
//     key is an http:// or https:// absolute-URI's normalized "host:port" (default 80 / 443; any
//     userinfo dropped, never logged) when its host is a valid name or IP literal by allowlist.ts's
//     rules, else "(not-connect)" with host '' and port 0. Malformed requests share "(malformed)", a TLS ClientHello sent
//     straight at the proxy included, and log host '' and port 0: nothing from a malformed request is
//     logged verbatim.
//   - log() is called once per key per sandbox; close() returns that sandbox's keys in first-refusal
//     order. close() stops listening, unlinks the socket, destroys every live connection and resolves
//     promptly; calling it again resolves to the same list.
//   - Header timeout: a connection that has not sent a full request head within headerTimeoutMs of being
//     accepted (clock time; bytes that trickle in do not extend it) is closed and nothing is dialed. A
//     head over maxHeaderBytes is answered 400/431 or closed without dialing.
//   - Added after review (try 1), tested in "bounds" at the end:
//     - The header timer runs from accept until the 200 or the answer, not just until the head: a
//       resolver or dial that never answers closes the connection at headerTimeoutMs, nothing
//       further dialed, nothing logged.
//     - At most maxPending connections per sandbox are between accept and their 200 or answer; one
//       more is answered "HTTP/1.x 503" at accept and closed, unread and unlogged. A tunnel or an
//       answer (or the timer) frees its slot, but a resolve still running keeps holding it until it
//       settles (a lookup cannot be cancelled). The default is 256, not lower: the 200-tunnel test
//       above opens its 200 connections at once.
//     - At most maxLive client connections per sandbox are open, established tunnels included; one
//       more is answered 503 at accept and closed, unread and unlogged; a close frees its place.
//     - At most MAX_REFUSED_KEYS distinct keys are logged and kept per sandbox; the next new key
//       logs once as OVERFLOW_KEY (that refusal's reason, host '' and port 0) and later new keys
//       are not logged; close() returns the MAX_REFUSED_KEYS keys then OVERFLOW_KEY. Refusals are
//       still answered 403/400 throughout.
//     - The vetted answers are dialed in order: a dial that fails before connecting (an error, or
//       dial() throwing) moves to the next answer; only when every one fails is the answer 502.
//   - Seams added for these tests (beyond §2.5's sketch): `uid` (the owner check, so a foreign-owned
//     egress dir can be tested without root) and `onAccept`, called synchronously once per accepted
//     connection with the sandbox id, after that connection's header timer is armed on `clock`, so a
//     test can advance fake time knowing the timer exists instead of sleeping to win a race.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { EgressProxy, MAX_REFUSED_KEYS, OVERFLOW_KEY, type Refusal } from '../../src/egress/proxy.ts';
import type { Clock } from '../../src/util/clock.ts';
import { FakeClock } from '../helpers/clock.ts';
import { removeTree } from '../helpers/tmp.ts';

// Short root: Unix socket paths are limited to 107 bytes.
const ROOT = mkdtempSync('/tmp/fleet-egress-');
after(() => removeTree(ROOT));
let seq = 0;
const freshRun = (): string => path.join(ROOT, `r${++seq}`);

const T0 = 1_000_000;
const API = 'api.anthropic.com';
const API_IP = '160.79.104.10';
const NPM = 'registry.npmjs.org';
const NPM_IP = '104.16.0.35';
const FILES = 'files.example.test';
const FILES_IP = '93.184.216.34';
const ALLOW = [API, `${NPM}:443`, `${FILES}:8443`];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out: ${what}`)), ms); });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- upstream: a local TCP server ------------------------------------------------------------------

interface UpConn { sock: net.Socket; data: Buffer; closed: Promise<void> }
interface Upstream { port: number; conns: UpConn[]; close(): Promise<void> }

async function upstream(mode: 'echo' | 'sink' = 'echo', greet?: Buffer): Promise<Upstream> {
  const conns: UpConn[] = [];
  const server = net.createServer((sock) => {
    const c: UpConn = { sock, data: Buffer.alloc(0), closed: new Promise((r) => sock.on('close', () => r())) };
    conns.push(c);
    sock.on('error', () => {});
    if (greet) sock.write(greet);
    sock.on('data', (d) => {
      c.data = Buffer.concat([c.data, d]);
      if (mode === 'echo') sock.write(d);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    conns,
    close: async () => {
      for (const c of conns) c.sock.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// ---- the proxy under test, with fake resolve and dial -----------------------------------------------

interface Harness {
  proxy: EgressProxy;
  runDir: string;
  logs: Refusal[];
  resolves: string[];
  dials: { address: string; port: number }[];
  up: Upstream;
  clock: Clock;
  /** Sandbox ids passed to onAccept, in order. */
  accepts: string[];
  /** Resolves once onAccept has been called n times in all. */
  accepted(n: number): Promise<void>;
}

const DNS: Record<string, string[]> = { [API]: [API_IP], [NPM]: [NPM_IP], [FILES]: [FILES_IP] };

async function harness(o: {
  dns?: Record<string, string[] | Error>;
  clock?: Clock;
  headerTimeoutMs?: number;
  maxHeaderBytes?: number;
  up?: Upstream;
  dialPort?: number; // dial a different local port (e.g. a closed one)
  runDir?: string;
  uid?: number;
} = {}): Promise<Harness> {
  const up = o.up ?? (await upstream());
  const dns = o.dns ?? DNS;
  const logs: Refusal[] = [];
  const resolves: string[] = [];
  const dials: { address: string; port: number }[] = [];
  const accepts: string[] = [];
  let acceptWaiters: (() => void)[] = [];
  const accepted = (n: number): Promise<void> => new Promise<void>((r) => {
    const check = (): void => { if (accepts.length >= n) r(); else acceptWaiters.push(check); };
    check();
  });
  const clock = o.clock ?? new FakeClock(T0);
  const runDir = o.runDir ?? freshRun();
  const proxy = new EgressProxy({
    runDir,
    clock,
    log: (r) => logs.push(r),
    onAccept: (sandbox) => {
      accepts.push(sandbox);
      const w = acceptWaiters;
      acceptWaiters = [];
      for (const f of w) f();
    },
    ...(o.uid !== undefined ? { uid: o.uid } : {}),
    resolve: async (host) => {
      resolves.push(host);
      const a = Object.hasOwn(dns, host) ? dns[host] : undefined;
      if (a === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      if (a instanceof Error) throw a;
      return a;
    },
    dial: (address, port) => {
      dials.push({ address, port });
      return net.connect(o.dialPort ?? up.port, '127.0.0.1');
    },
    ...(o.headerTimeoutMs !== undefined ? { headerTimeoutMs: o.headerTimeoutMs } : {}),
    ...(o.maxHeaderBytes !== undefined ? { maxHeaderBytes: o.maxHeaderBytes } : {}),
  });
  after(() => up.close());
  return { proxy, runDir, logs, resolves, dials, up, clock, accepts, accepted };
}

async function openBox(h: Harness, id = 'sbx', allow = ALLOW): Promise<{ socket: string; close(): Promise<string[]> }> {
  const box = await h.proxy.open(id, allow);
  // Best-effort and bounded, so an implementation whose close() hangs fails its test instead of the file.
  after(() => within(box.close(), 3000, 'cleanup close').catch(() => {}));
  return box;
}

// ---- a raw client (http.request would refuse to send the malformed requests below) -----------------

class Client {
  readonly sock: net.Socket;
  buf = Buffer.alloc(0);
  isClosed = false;
  readonly closed: Promise<void>;
  readonly connected: Promise<void>;
  private waiters: (() => void)[] = [];

  constructor(socketPath: string) {
    this.sock = net.connect(socketPath);
    this.sock.on('error', () => {});
    this.connected = new Promise((res, rej) => {
      this.sock.once('connect', () => res());
      this.sock.once('error', rej);
    });
    this.sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wake();
    });
    this.closed = new Promise((r) => this.sock.on('close', () => { this.isClosed = true; this.wake(); r(); }));
    after(() => { this.sock.destroy(); });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  write(b: string | Buffer): void {
    if (!this.sock.destroyed) this.sock.write(b);
  }

  async until(pred: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
    const go = async (): Promise<void> => {
      while (!pred()) {
        if (this.isClosed) throw new Error(`closed before ${what}; got ${JSON.stringify(this.buf.toString('latin1').slice(0, 200))}`);
        await new Promise<void>((r) => this.waiters.push(r));
      }
    };
    await within(go(), ms, what);
  }

  /** The response head: waits for CRLFCRLF (or close), returns the status and the bytes after the head. */
  async head(ms = 3000): Promise<{ status: number; line: string; rest: Buffer }> {
    await within((async () => {
      while (this.buf.indexOf('\r\n\r\n') < 0 && !this.isClosed) await new Promise<void>((r) => this.waiters.push(r));
    })(), ms, 'response head');
    const end = this.buf.indexOf('\r\n\r\n');
    assert.ok(end >= 0, `a full response head, got ${JSON.stringify(this.buf.toString('latin1').slice(0, 200))}`);
    const line = this.buf.subarray(0, this.buf.indexOf('\r\n')).toString('latin1');
    const m = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(line);
    assert.ok(m, `a status line, got ${JSON.stringify(line)}`);
    return { status: Number(m[1]), line, rest: this.buf.subarray(end + 4) };
  }
}

async function connectReq(h: Harness, socket: string, target: string, extra = '', version = 'HTTP/1.1'): Promise<Client> {
  const c = new Client(socket);
  await c.connected;
  c.write(`CONNECT ${target} ${version}\r\nHost: ${target}\r\n${extra}\r\n`);
  return c;
}

/** Sends `req`, expects one of `statuses`, then the close, with no new resolve or dial. */
async function expectRefused(h: Harness, socket: string, req: string | Buffer, statuses: number[]): Promise<number> {
  const dials = h.dials.length;
  const conns = h.up.conns.length;
  const c = new Client(socket);
  await c.connected;
  c.write(req);
  const { status } = await c.head();
  assert.ok(statuses.includes(status), `status ${status} in ${statuses.join('/')} for ${JSON.stringify(String(req).slice(0, 80))}`);
  await within(c.closed, 3000, 'close after refusal');
  assert.equal(h.dials.length, dials, 'nothing dialed');
  assert.equal(h.up.conns.length, conns, 'no upstream connection');
  return status;
}

// A ClientHello-shaped payload that also contains what a parsing proxy would trip on.
function tlsLike(n = 4096): Buffer {
  const body = Buffer.alloc(n);
  for (let i = 0; i < n; i++) body[i] = (i * 131 + 7) & 0xff;
  const traps = Buffer.from('\r\n\r\nHTTP/1.1 200 OK\r\n\r\nCONNECT evil.example:443 HTTP/1.1\r\n\r\n\0\0\0', 'latin1');
  return Buffer.concat([Buffer.from([0x16, 0x03, 0x01, (n >> 8) & 0xff, n & 0xff, 0x01]), traps, body, traps]);
}

// =====================================================================================================

describe('open and close', () => {
  it('listens on <run>/egress/<id>.sock, the egress dir 0700, creating a missing run dir', async () => {
    const h = await harness();
    assert.equal(existsSync(h.runDir), false);
    const old = process.umask(0o022);
    const box = await openBox(h, 'job-1.a_b').finally(() => process.umask(old));
    assert.equal(box.socket, path.join(h.runDir, 'egress', 'job-1.a_b.sock'));
    assert.ok(lstatSync(box.socket).isSocket());
    assert.equal(statSync(path.join(h.runDir, 'egress')).mode & 0o777, 0o700);
    const c = new Client(box.socket);
    await within(c.connected, 2000, 'connect');
  });

  it('refuses an existing egress dir that is wider than 0700, leaving its mode', async () => {
    const h = await harness();
    mkdirSync(path.join(h.runDir, 'egress'), { recursive: true });
    chmodSync(path.join(h.runDir, 'egress'), 0o750);
    await assert.rejects(h.proxy.open('sbx', ALLOW), /egress/);
    assert.equal(statSync(path.join(h.runDir, 'egress')).mode & 0o777, 0o750);
    assert.equal(existsSync(path.join(h.runDir, 'egress', 'sbx.sock')), false);
  });

  it('refuses a symlinked egress dir, even to a 0700 dir, creating nothing through it', async () => {
    const h = await harness();
    const target = path.join(ROOT, `t${++seq}`);
    mkdirSync(target, { mode: 0o700 });
    chmodSync(target, 0o700);
    mkdirSync(h.runDir, { recursive: true });
    const link = path.join(h.runDir, 'egress');
    symlinkSync(target, link);
    await assert.rejects(h.proxy.open('sbx', ALLOW), /egress/);
    assert.ok(lstatSync(link).isSymbolicLink(), 'the link is left alone');
    assert.deepEqual(readdirSync(target), [], 'no socket created through the link');
    assert.equal(statSync(target).mode & 0o777, 0o700);
  });

  it('refuses an egress dir owned by another uid (the uid seam), leaving it alone', async () => {
    const me = process.getuid!();
    const runDir = freshRun();
    const dir = path.join(runDir, 'egress');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const h = await harness({ runDir, uid: me + 1 });
    await assert.rejects(h.proxy.open('sbx', ALLOW), /egress/);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    // The same dir is fine for its real owner, so the refusal above was the owner check.
    const mine = await harness({ runDir, uid: me });
    const box = await openBox(mine);
    assert.ok(lstatSync(box.socket).isSocket());
  });

  it('refuses an egress dir chowned to another user (real ownership, default uid)',
    { skip: process.getuid?.() !== 0 && 'needs root to chown' }, async () => {
      const h = await harness();
      const dir = path.join(h.runDir, 'egress');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      chownSync(dir, 65534, 65534);
      await assert.rejects(h.proxy.open('sbx', ALLOW), /egress/);
      assert.deepEqual(readdirSync(dir), []);
      assert.equal(statSync(dir).uid, 65534);
    });

  it('accepts an existing 0700 egress dir', async () => {
    const h = await harness();
    mkdirSync(path.join(h.runDir, 'egress'), { recursive: true, mode: 0o700 });
    chmodSync(path.join(h.runDir, 'egress'), 0o700);
    const box = await openBox(h);
    assert.ok(lstatSync(box.socket).isSocket());
  });

  for (const id of ['', '.', '..', '../x', 'a/b', '/abs', '.hidden', '-x', 'a\0b', 'a b', 'a\nb', 'ü']) {
    it(`refuses the id ${JSON.stringify(id)}`, async () => {
      const h = await harness();
      await assert.rejects(h.proxy.open(id, ALLOW));
      const dir = path.join(h.runDir, 'egress');
      if (existsSync(dir)) assert.deepEqual(readdirSync(dir), []);
    });
  }

  it('refuses a socket path over 107 bytes, naming the limit', async () => {
    const runDir = path.join(ROOT, 'x'.repeat(50));
    const h = await harness({ runDir });
    const id = 'y'.repeat(107 - path.join(runDir, 'egress').length - '/.sock'.length + 1);
    assert.ok(id.length >= 2);
    assert.equal(Buffer.byteLength(path.join(runDir, 'egress', `${id}.sock`)), 108);
    await assert.rejects(h.proxy.open(id, ALLOW), /107/);
    const ok = id.slice(1); // exactly 107 bytes
    const box = await openBox(h, ok);
    assert.ok(lstatSync(box.socket).isSocket());
  });

  it('refuses a second open of a live id; the first keeps working; after close the id opens again', async () => {
    const h = await harness();
    const box = await openBox(h);
    await assert.rejects(h.proxy.open('sbx', ALLOW));
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    await box.close();
    const again = await openBox(h);
    const c2 = await connectReq(h, again.socket, `${API}:443`);
    assert.equal((await c2.head()).status, 200);
  });

  it('replaces a stale socket left by a dead process', async () => {
    const h = await harness();
    const dir = path.join(h.runDir, 'egress');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const p = path.join(dir, 'sbx.sock');
    const child = spawn(process.execPath, ['-e',
      `require('net').createServer().listen(${JSON.stringify(p)}, () => process.stdout.write('up'))`]);
    await within(new Promise<void>((r) => child.stdout.once('data', () => r())), 5000, 'stale listener');
    child.kill('SIGKILL');
    await new Promise<void>((r) => child.once('exit', () => r()));
    assert.ok(lstatSync(p).isSocket());
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
  });

  it('refuses when a live listener (another process) owns the socket path, and leaves it serving', async () => {
    const h = await harness();
    const dir = path.join(h.runDir, 'egress');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const p = path.join(dir, 'sbx.sock');
    const child = spawn(process.execPath, ['-e',
      `require('net').createServer((s) => s.end('theirs')).listen(${JSON.stringify(p)}, () => process.stdout.write('up'))`]);
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    after(async () => { child.kill('SIGKILL'); await exited; });
    await within(new Promise<void>((r) => child.stdout.once('data', () => r())), 5000, 'live listener');
    await assert.rejects(h.proxy.open('sbx', ALLOW));
    assert.ok(lstatSync(p).isSocket(), 'the socket is not unlinked');
    const c = new Client(p);
    await within(c.connected, 2000, 'the other process still answers');
    await c.until(() => c.buf.toString('latin1') === 'theirs', 2000, 'its greeting');
  });

  it('refuses when a non-socket file sits at the path, and leaves it alone', async () => {
    const h = await harness();
    const dir = path.join(h.runDir, 'egress');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const p = path.join(dir, 'sbx.sock');
    writeFileSync(p, 'precious');
    await assert.rejects(h.proxy.open('sbx', ALLOW));
    assert.equal(readFileSync(p, 'utf8'), 'precious');
  });

  it('a bad allow entry rejects and creates no socket', async () => {
    const h = await harness();
    await assert.rejects(h.proxy.open('sbx', [API, '127.0.0.1:443']), /127\.0\.0\.1/);
    await assert.rejects(h.proxy.open('sbx', ['*.anthropic.com']), /\*\.anthropic\.com/);
    assert.equal(existsSync(path.join(h.runDir, 'egress', 'sbx.sock')), false);
  });

  it('close unlinks the socket, refuses new connections, returns [] when nothing was refused, and is idempotent', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    assert.deepEqual(await within(box.close(), 2000, 'close'), []);
    assert.equal(existsSync(box.socket), false);
    const late = new Client(box.socket);
    await assert.rejects(late.connected);
    assert.deepEqual(await box.close(), []);
  });

  it('two sandboxes keep their own allowlists and refused lists', async () => {
    const h = await harness();
    const a = await openBox(h, 'a', [API]);
    const b = await openBox(h, 'b', [`${NPM}:443`]);
    assert.equal((await (await connectReq(h, a.socket, `${API}:443`)).head()).status, 200);
    await expectRefused(h, b.socket, `CONNECT ${API}:443 HTTP/1.1\r\n\r\n`, [403]);
    await expectRefused(h, a.socket, `CONNECT ${NPM}:443 HTTP/1.1\r\n\r\n`, [403]);
    assert.equal((await (await connectReq(h, b.socket, `${NPM}:443`)).head()).status, 200);
    assert.deepEqual(await a.close(), [`${NPM}:443`]);
    assert.deepEqual(await b.close(), [`${API}:443`]);
    assert.deepEqual(h.logs.map((l) => [l.sandbox, l.key]), [['b', `${API}:443`], ['a', `${NPM}:443`]]);
  });
});

describe('tunnel', () => {
  it('CONNECT to an allowed host: resolve once by name, dial the address, 200, bytes both ways unmodified', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`, 'Proxy-Authorization: Basic c2VjcmV0\r\nUser-Agent: x\r\n');
    const { status, rest } = await c.head();
    assert.equal(status, 200);
    assert.equal(rest.length, 0, 'nothing after the 200 head before upstream speaks');
    assert.deepEqual(h.resolves, [API]);
    assert.deepEqual(h.dials, [{ address: API_IP, port: 443 }]);
    const headLen = c.buf.length;
    const payload = tlsLike();
    c.write(payload);
    await c.until(() => c.buf.length >= headLen + payload.length, 3000, 'echo');
    assert.ok(c.buf.subarray(headLen).equals(payload), 'echoed bytes identical');
    assert.equal(h.up.conns.length, 1);
    assert.ok(h.up.conns[0]!.data.equals(payload), 'upstream got exactly the payload: no CONNECT head, no headers');
    assert.deepEqual(h.logs, []);
  });

  it('bytes sent in the same write as the CONNECT head reach upstream intact', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    const hello = tlsLike(1500);
    c.write(Buffer.concat([Buffer.from(`CONNECT ${API}:443 HTTP/1.1\r\nHost: ${API}:443\r\n\r\n`), hello]));
    const { status } = await c.head();
    assert.equal(status, 200);
    await c.until(() => (h.up.conns[0]?.data.length ?? 0) >= hello.length, 3000, 'upstream receives the hello');
    assert.ok(h.up.conns[0]!.data.equals(hello));
    const end = c.buf.indexOf('\r\n\r\n') + 4;
    await c.until(() => c.buf.length >= end + hello.length, 3000, 'echo of the hello');
    assert.ok(c.buf.subarray(end).equals(hello));
  });

  it('a second CONNECT after the head is tunnel bytes, never parsed', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    const second = `CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n`;
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\n\r\n${second}`);
    assert.equal((await c.head()).status, 200);
    await c.until(() => (h.up.conns[0]?.data.length ?? 0) >= second.length, 3000, 'second request upstream');
    assert.equal(h.up.conns[0]!.data.toString('latin1'), second);
    assert.deepEqual(h.resolves, [API]);
    assert.equal(h.dials.length, 1);
    assert.deepEqual(h.logs, []);
  });

  it('the target comes from the request line: a Host header naming another host changes nothing', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\nHost: 127.0.0.1:11434\r\nX-Forwarded-Host: evil.example\r\n\r\n`);
    assert.equal((await c.head()).status, 200);
    assert.deepEqual(h.resolves, [API]);
    assert.deepEqual(h.dials, [{ address: API_IP, port: 443 }]);

    // And the reverse: an allowed Host header does not rescue a refused request line.
    await expectRefused(h, box.socket, `CONNECT evil.example:443 HTTP/1.1\r\nHost: ${API}:443\r\n\r\n`, [403]);
    assert.deepEqual(h.resolves, [API]);
  });

  it('Content-Length and Transfer-Encoding on a CONNECT are ignored: what follows the head is tunnelled', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    const after = Buffer.from('5\r\nhello\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n', 'latin1');
    c.write(Buffer.concat([
      Buffer.from(`CONNECT ${API}:443 HTTP/1.1\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n`), after]));
    assert.equal((await c.head()).status, 200);
    await c.until(() => (h.up.conns[0]?.data.length ?? 0) >= after.length, 3000, 'upstream');
    assert.ok(h.up.conns[0]!.data.equals(after));
    assert.equal(h.dials.length, 1);
  });

  it('upstream bytes sent first arrive after the 200', async () => {
    const greet = Buffer.from([0x16, 0x03, 0x03, 0x00, 0x02, 0x02, 0x00]);
    const h = await harness({ up: await upstream('sink', greet) });
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    await c.until(() => c.buf.indexOf('\r\n\r\n') >= 0 && c.buf.length >= c.buf.indexOf('\r\n\r\n') + 4 + greet.length, 3000, 'greeting');
    const { status, rest } = await c.head();
    assert.equal(status, 200);
    assert.ok(rest.equals(greet));
  });

  it('8 MiB each way, byte for byte', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    const headLen = c.buf.length;
    const big = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = Math.imul(i, 2654435761) >>> 24;
    c.write(big);
    await c.until(() => c.buf.length >= headLen + big.length, 20_000, 'big echo');
    assert.equal(c.buf.length, headLen + big.length);
    assert.ok(c.buf.subarray(headLen).equals(big));
  });

  it('upstream closing mid-tunnel closes the client, with no error status after the 200', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    c.write('ping');
    await c.until(() => c.buf.toString('latin1').endsWith('ping'), 3000, 'ping echo');
    h.up.conns[0]!.sock.destroy();
    await within(c.closed, 3000, 'client closed');
    const text = c.buf.toString('latin1');
    assert.equal(text.split('HTTP/1.').length - 1, 1, 'one status line only');
    assert.ok(!/ 50\d /.test(text));
  });

  it('the client closing closes the upstream', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    await c.until(() => h.up.conns.length === 1, 3000, 'upstream conn');
    c.sock.destroy();
    await within(h.up.conns[0]!.closed, 3000, 'upstream closed');
  });

  it('case and one trailing dot are normalized before resolving', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, 'API.Anthropic.COM.:443');
    assert.equal((await c.head()).status, 200);
    assert.deepEqual(h.resolves, [API]);
  });

  it('CONNECT with HTTP/1.0 is accepted', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`, '', 'HTTP/1.0');
    assert.equal((await c.head()).status, 200);
  });

  it('a listed non-443 port tunnels to that port', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${FILES}:8443`);
    assert.equal((await c.head()).status, 200);
    assert.deepEqual(h.dials, [{ address: FILES_IP, port: 8443 }]);
  });

  it('dial gets one of the resolved addresses, never the name', async () => {
    const addrs = ['160.79.104.10', '160.79.104.11', '2607:6bc0::10'];
    const h = await harness({ dns: { [API]: addrs } });
    const box = await openBox(h);
    for (let i = 0; i < 3; i++) {
      const c = await connectReq(h, box.socket, `${API}:443`);
      assert.equal((await c.head()).status, 200);
    }
    assert.equal(h.dials.length, 3);
    for (const d of h.dials) {
      assert.ok(addrs.includes(d.address), d.address);
      assert.ok(net.isIP(d.address) !== 0);
      assert.equal(d.port, 443);
    }
  });

  it('a tunnel is not cut by the header timeout or any idle timer', async () => {
    const clock = new FakeClock(T0);
    const h = await harness({ clock });
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    await clock.advanceAsync(3_600_000);
    await sleep(30);
    assert.equal(c.isClosed, false);
    c.write('still');
    await c.until(() => c.buf.toString('latin1').endsWith('still'), 3000, 'echo after an hour');
  });
});

describe('refusals', () => {
  it('a host not listed: 403, never resolved, logged with sandbox, host, port, reason, key, at', async () => {
    const h = await harness();
    const box = await openBox(h);
    await expectRefused(h, box.socket, `CONNECT Evil.Example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n`, [403]);
    assert.deepEqual(h.resolves, []);
    assert.deepEqual(h.logs, [{ sandbox: 'sbx', host: 'evil.example', port: 443, reason: 'not-listed', key: 'evil.example:443', at: T0 }]);
    assert.deepEqual(await box.close(), ['evil.example:443']);
  });

  for (const target of ['evilapi.anthropic.com:443', 'api.anthropic.com.evil.example:443', 'x.api.anthropic.com:443',
    'anthropic.com:443', 'localhost:443', 'localhost:11434']) {
    it(`no suffix or parent matching: ${target} is refused unresolved`, async () => {
      const h = await harness();
      const box = await openBox(h);
      await expectRefused(h, box.socket, `CONNECT ${target} HTTP/1.1\r\n\r\n`, [403]);
      assert.deepEqual(h.resolves, []);
      assert.equal(h.logs[0]?.reason, 'not-listed');
    });
  }

  for (const port of [80, 22, 8443, 11434, 65535]) {
    it(`an allowed host on port ${port}: 403 'port', never resolved`, async () => {
      const h = await harness();
      const box = await openBox(h);
      await expectRefused(h, box.socket, `CONNECT ${API}:${port} HTTP/1.1\r\n\r\n`, [403]);
      assert.deepEqual(h.resolves, []);
      assert.deepEqual(h.logs.map((l) => [l.reason, l.key]), [['port', `${API}:${port}`]]);
    });
  }

  it('a host listed for 8443 only is refused on 443', async () => {
    const h = await harness();
    const box = await openBox(h);
    await expectRefused(h, box.socket, `CONNECT ${FILES}:443 HTTP/1.1\r\n\r\n`, [403]);
    assert.equal(h.logs[0]?.reason, 'port');
  });

  for (const target of ['127.0.0.1:443', '127.0.0.1:11434', '8.8.8.8:443', '169.254.169.254:80', '0.0.0.0:443',
    '[::1]:443', '[2607:6bc0::10]:443', '[::ffff:127.0.0.1]:443', '2130706433:443', '127.1:443', '0x7f000001:443']) {
    it(`an IP literal ${target}: 403 'ip-literal', never resolved`, async () => {
      const h = await harness();
      const box = await openBox(h);
      await expectRefused(h, box.socket, `CONNECT ${target} HTTP/1.1\r\n\r\n`, [403]);
      assert.deepEqual(h.resolves, []);
      assert.equal(h.logs[0]?.reason, 'ip-literal');
    });
  }

  const blockedAnswers: [string, string[]][] = [
    ['loopback', ['127.0.0.1']],
    ['loopback, not .1', ['127.3.2.1']],
    ['v6 loopback', ['::1']],
    ['unspecified', ['0.0.0.0']],
    ['metadata (link-local)', ['169.254.169.254']],
    ['v6 link-local', ['fe80::1']],
    ['10/8', ['10.1.2.3']],
    ['172.16/12', ['172.20.0.5']],
    ['192.168/16', ['192.168.1.10']],
    ['unique local', ['fd00::5']],
    ['v4-mapped loopback', ['::ffff:127.0.0.1']],
    ['CGNAT', ['100.64.1.1']],
    ['benchmarking 198.18/15', ['198.18.0.1']],
    ['NAT64 of a public address', ['64:ff9b::808:808']],
    ['6to4 of a public address', ['2002:808:808::1']],
    ['site-local fec0::/10', ['fec0::1']],
    ['public then loopback (rebinding)', [API_IP, '127.0.0.1']],
    ['loopback then public', ['127.0.0.1', API_IP]],
    ['a name, not an address', ['evil.example']],
  ];
  for (const [what, answer] of blockedAnswers) {
    it(`an allowed name that resolves to ${what}: 403 'blocked-address', nothing dialed`, async () => {
      const h = await harness({ dns: { [API]: answer } });
      const box = await openBox(h);
      await expectRefused(h, box.socket, `CONNECT ${API}:443 HTTP/1.1\r\n\r\n`, [403]);
      assert.deepEqual(h.resolves, [API]);
      assert.deepEqual(h.dials, []);
      assert.deepEqual(h.logs.map((l) => [l.reason, l.key]), [['blocked-address', `${API}:443`]]);
    });
  }

  it('a resolver error or an empty answer is 502, not a refusal', async () => {
    const h = await harness({ dns: { [API]: new Error('EAI_AGAIN'), [NPM]: [] } });
    const box = await openBox(h);
    await expectRefused(h, box.socket, `CONNECT ${API}:443 HTTP/1.1\r\n\r\n`, [502]);
    await expectRefused(h, box.socket, `CONNECT ${NPM}:443 HTTP/1.1\r\n\r\n`, [502]);
    assert.deepEqual(h.logs, []);
    assert.deepEqual(await box.close(), []);
  });

  it('a dial that fails is 502, not a refusal, and the 200 is never sent', async () => {
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
    const deadPort = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const h = await harness({ dialPort: deadPort });
    const box = await openBox(h);
    const c = await connectReq(h, box.socket, `${API}:443`);
    const { status } = await c.head();
    assert.equal(status, 502);
    await within(c.closed, 3000, 'close');
    assert.ok(!c.buf.toString('latin1').includes(' 200'));
    assert.equal(h.dials.length, 1);
    assert.deepEqual(h.logs, []);
  });

  const notConnect: [string, string][] = [
    [`GET http://${API}/v1/messages HTTP/1.1\r\nHost: ${API}\r\n\r\n`, `${API}:80`],
    [`GET https://${API}/v1/messages HTTP/1.1\r\nHost: ${API}\r\n\r\n`, `${API}:443`],
    [`POST http://${API}:443/ HTTP/1.1\r\nHost: ${API}\r\nContent-Length: 0\r\n\r\n`, `${API}:443`],
    ['GET http://127.0.0.1:11434/router HTTP/1.1\r\nHost: 127.0.0.1:11434\r\n\r\n', '127.0.0.1:11434'],
    [`GET / HTTP/1.1\r\nHost: ${API}\r\n\r\n`, '(not-connect)'],
    [`GET / HTTP/1.0\r\n\r\n`, '(not-connect)'],
    [`OPTIONS * HTTP/1.1\r\nHost: ${API}\r\n\r\n`, '(not-connect)'],
    [`TRACE / HTTP/1.1\r\nHost: ${API}\r\n\r\n`, '(not-connect)'],
    [`DELETE http://evil.example/ HTTP/1.1\r\n\r\n`, 'evil.example:80'],
    // userinfo is dropped from the key and never logged
    [`GET http://u:SECRET@evil.example/ HTTP/1.1\r\n\r\n`, 'evil.example:80'],
    [`GET https://SECRET@Evil.Example.:8443/x HTTP/1.1\r\n\r\n`, 'evil.example:8443'],
    // an absolute URI whose host is not a valid name or IP literal
    [`GET http://[zz/ HTTP/1.1\r\n\r\n`, '(not-connect)'],
    [`GET http:///SECRET HTTP/1.1\r\n\r\n`, '(not-connect)'],
    [`GET http://ev%41l..SECRET/ HTTP/1.1\r\n\r\n`, '(not-connect)'],
    [`GET http://-SECRET-.example/ HTTP/1.1\r\n\r\n`, '(not-connect)'],
    [`GET http://evil.example:99999/SECRET HTTP/1.1\r\n\r\n`, '(not-connect)'],
    [`GET http://evil.example:SECRET/ HTTP/1.1\r\n\r\n`, '(not-connect)'],
  ];
  for (const [req, key] of notConnect) {
    it(`a plain proxy request is 403 'not-connect': ${JSON.stringify(req.split('\r\n')[0])}`, async () => {
      const h = await harness();
      const box = await openBox(h);
      await expectRefused(h, box.socket, req, [403]);
      assert.deepEqual(h.resolves, []);
      assert.deepEqual(h.logs.map((l) => [l.reason, l.key]), [['not-connect', key]]);
      assert.ok(!JSON.stringify(h.logs).includes('SECRET'), JSON.stringify(h.logs));
      if (key === '(not-connect)') assert.deepEqual(h.logs.map((l) => [l.host, l.port]), [['', 0]]);
    });
  }

  for (const method of ['connect', 'Connect', 'CONNECTX', 'XCONNECT']) {
    it(`the method is case-sensitive and exact: ${method} is refused`, async () => {
      const h = await harness();
      const box = await openBox(h);
      await expectRefused(h, box.socket, `${method} ${API}:443 HTTP/1.1\r\n\r\n`, [400, 403]);
      assert.deepEqual(h.resolves, []);
    });
  }

  it('a GET pipelined before a CONNECT: 403 and close, the CONNECT never honoured', async () => {
    const h = await harness();
    const box = await openBox(h);
    await expectRefused(h, box.socket,
      `GET / HTTP/1.1\r\nHost: ${API}\r\n\r\nCONNECT ${API}:443 HTTP/1.1\r\n\r\n`, [403]);
    assert.deepEqual(h.resolves, []);
  });

  it('a TLS ClientHello sent straight at the proxy is 400 (malformed), nothing dialed', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    c.write(tlsLike(600));
    const { status } = await c.head();
    assert.equal(status, 400);
    await within(c.closed, 3000, 'close');
    assert.deepEqual(h.dials, []);
    assert.deepEqual(h.logs.map((l) => [l.reason, l.key, l.host, l.port]), [['malformed', '(malformed)', '', 0]]);
  });

  const malformed = [
    `CONNECT ${API} HTTP/1.1\r\n\r\n`,
    `CONNECT ${API}:443\r\n\r\n`,
    `CONNECT ${API}:443 HTTP/2.0\r\n\r\n`,
    `CONNECT ${API}:443 HTTP/1.1x\r\n\r\n`,
    `CONNECT ${API}:443 HTTP/1.1 extra\r\n\r\n`,
    `CONNECT http://${API}:443 HTTP/1.1\r\n\r\n`,
    `CONNECT ${API}:443/ HTTP/1.1\r\n\r\n`,
    `CONNECT user@${API}:443 HTTP/1.1\r\n\r\n`,
    `CONNECT ${API}:443@evil.example:443 HTTP/1.1\r\n\r\n`,
    `CONNECT evil.example:443 ${API}:443 HTTP/1.1\r\n\r\n`,
    `CONNECT ${API}:0443 HTTP/1.1\r\n\r\n`,
    `CONNECT ${API}:65536 HTTP/1.1\r\n\r\n`,
    `CONNECT api..anthropic.com:443 HTTP/1.1\r\n\r\n`,
    `CONNECT api%2eanthropic.com:443 HTTP/1.1\r\n\r\n`,
    `CONNECT ${API}\0:443 HTTP/1.1\r\n\r\n`,
    `CONNECT ::1:443 HTTP/1.1\r\n\r\n`,
    `\r\n\r\n`,
    `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`,
  ];
  for (const req of malformed) {
    it(`refused, nothing resolved or dialed: ${JSON.stringify(req.slice(0, 60))}`, async () => {
      const h = await harness();
      const box = await openBox(h);
      const status = await expectRefused(h, box.socket, req, [400, 403]);
      assert.deepEqual(h.resolves, []);
      // A 400 is 'malformed', logged under the shared key with nothing from the request.
      if (status === 400) {
        assert.deepEqual(h.logs.map((l) => [l.reason, l.key]), [['malformed', '(malformed)']]);
        assert.deepEqual(h.logs.map((l) => [l.host, l.port]), [['', 0]]);
      }
    });
  }

  it('a bare-LF request to a refused host is never tunnelled', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    c.write(`CONNECT evil.example:443 HTTP/1.1\nHost: ${API}:443\n\n`);
    // Either the proxy treats LF as a line end and refuses evil.example, or waits for CRLFCRLF; either way
    // nothing is resolved or dialed.
    await sleep(100);
    if (!c.isClosed && c.buf.length === 0) c.write('\r\n\r\n');
    await within(c.closed, 3000, 'close').catch(() => c.sock.destroy());
    assert.ok(!c.buf.toString('latin1').startsWith('HTTP/1.1 200') && !c.buf.toString('latin1').startsWith('HTTP/1.0 200'));
    assert.deepEqual(h.resolves, []);
    assert.deepEqual(h.dials, []);
  });

  it('after a refusal the connection is closed: a follow-up CONNECT on it goes nowhere', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    c.write(`CONNECT evil.example:443 HTTP/1.1\r\n\r\n`);
    assert.equal((await c.head()).status, 403);
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\n\r\n`);
    await within(c.closed, 3000, 'close');
    assert.deepEqual(h.resolves, []);
    assert.deepEqual(h.dials, []);
  });

  it('logged once per key per sandbox; close returns the keys in first-refusal order', async () => {
    const h = await harness();
    const a = await openBox(h, 'a');
    const b = await openBox(h, 'b');
    const reqs = [
      `CONNECT evil.example:443 HTTP/1.1\r\n\r\n`,
      `CONNECT EVIL.example.:443 HTTP/1.1\r\n\r\n`,
      `CONNECT evil.example:80 HTTP/1.1\r\n\r\n`,
      `CONNECT ${API}:80 HTTP/1.1\r\n\r\n`,
      `garbage one\r\n\r\n`,
      `garbage two, unique ${Math.random()}\r\n\r\n`,
      `CONNECT evil.example:443 HTTP/1.1\r\n\r\n`,
      `GET / HTTP/1.1\r\n\r\n`,
      `GET /other HTTP/1.1\r\n\r\n`,
    ];
    for (const r of reqs) await expectRefused(h, a.socket, r, [400, 403]);
    await expectRefused(h, b.socket, `CONNECT evil.example:443 HTTP/1.1\r\n\r\n`, [403]);
    const want = ['evil.example:443', 'evil.example:80', `${API}:80`, '(malformed)', '(not-connect)'];
    assert.deepEqual(h.logs.filter((l) => l.sandbox === 'a').map((l) => l.key), want);
    assert.deepEqual(h.logs.filter((l) => l.sandbox === 'b').map((l) => l.key), ['evil.example:443']);
    assert.deepEqual(await a.close(), want);
    assert.deepEqual(await a.close(), want);
    assert.deepEqual(await b.close(), ['evil.example:443']);
  });

  it('refusals carry no request bytes beyond the target', async () => {
    const h = await harness();
    const box = await openBox(h);
    await expectRefused(h, box.socket,
      `CONNECT evil.example:443 HTTP/1.1\r\nProxy-Authorization: Bearer sk-ant-SECRET\r\n\r\n`, [403]);
    assert.ok(!JSON.stringify(h.logs).includes('SECRET'));
  });
});

describe('slow clients and many connections', () => {
  it('a silent client is closed at headerTimeoutMs (default 10 s), not before, nothing dialed', async () => {
    const clock = new FakeClock(T0);
    const h = await harness({ clock });
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    await within(h.accepted(1), 3000, 'accepted, header timer armed');
    await clock.advanceAsync(9_999);
    await sleep(50);
    assert.equal(c.isClosed, false);
    await clock.advanceAsync(1);
    await within(c.closed, 3000, 'closed at 10 s');
    assert.deepEqual(h.dials, []);
  });

  it('trickled bytes do not extend the header timeout', async () => {
    const clock = new FakeClock(T0);
    const h = await harness({ clock });
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    await within(h.accepted(1), 3000, 'accepted, header timer armed');
    const req = `CONNECT ${API}:443 HTTP/1.1\r\n`;
    for (let i = 0; i < 9; i++) {
      c.write(req[i]!);
      await sleep(20);
      await clock.advanceAsync(1000);
    }
    await sleep(30);
    assert.equal(c.isClosed, false);
    await clock.advanceAsync(1000);
    await within(c.closed, 3000, 'closed at 10 s total');
    assert.deepEqual(h.resolves, []);
    assert.deepEqual(h.dials, []);
  });

  it('headerTimeoutMs is configurable', async () => {
    const clock = new FakeClock(T0);
    const h = await harness({ clock, headerTimeoutMs: 500 });
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    await within(h.accepted(1), 3000, 'accepted, header timer armed');
    await clock.advanceAsync(500);
    await within(c.closed, 3000, 'closed at 500 ms');
  });

  it('a head over 16 KiB without its end is cut, nothing dialed; a 12 KiB head is fine', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\nX-Pad: ${'a'.repeat(17 * 1024)}`);
    await within(c.closed, 3000, 'cut');
    if (c.buf.length > 0) {
      const line = c.buf.toString('latin1').split('\r\n')[0]!;
      assert.match(line, /^HTTP\/1\.[01] (400|431)/);
    }
    assert.deepEqual(h.dials, []);

    const ok = await connectReq(h, box.socket, `${API}:443`, `X-Pad: ${'b'.repeat(12 * 1024)}\r\n`);
    assert.equal((await ok.head()).status, 200);
  });

  it('many small header lines count toward the limit too', async () => {
    const h = await harness();
    const box = await openBox(h);
    const c = new Client(box.socket);
    await c.connected;
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\n`);
    for (let i = 0; i < 4000; i++) c.write(`X-${i}: y\r\n`);
    await within(c.closed, 3000, 'cut');
    assert.deepEqual(h.dials, []);
  });

  it('maxHeaderBytes is configurable', async () => {
    const h = await harness({ maxHeaderBytes: 1024 });
    const box = await openBox(h);
    await expectRefused(h, box.socket, `CONNECT ${API}:443 HTTP/1.1\r\nX-Pad: ${'a'.repeat(2000)}\r\n\r\n`, [400, 431]);
  });

  it('a stalled client does not hold up another', async () => {
    const h = await harness();
    const box = await openBox(h);
    const stalled = new Client(box.socket);
    await stalled.connected;
    stalled.write('CONNECT api.anth');
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    assert.equal(stalled.isClosed, false);
  });

  it('a client that resets mid-head leaves the proxy serving', async () => {
    const h = await harness();
    const box = await openBox(h);
    for (let i = 0; i < 20; i++) {
      const bad = new Client(box.socket);
      await bad.connected;
      bad.write('CONNECT api.anthropic.com:4');
      bad.sock.destroy();
    }
    const quick = new Client(box.socket);
    await quick.connected;
    quick.sock.destroy();
    await sleep(50);
    const c = await connectReq(h, box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
  });

  it('200 concurrent tunnels each carry their own bytes', async () => {
    const h = await harness();
    const box = await openBox(h);
    const n = 200;
    const clients = await Promise.all(Array.from({ length: n }, () => connectReq(h, box.socket, `${API}:443`)));
    const heads = await Promise.all(clients.map((c) => c.head(10_000)));
    assert.ok(heads.every((x) => x.status === 200));
    const lens = clients.map((c) => c.buf.length);
    const payloads = clients.map((_, i) => Buffer.concat([tlsLike(256), Buffer.from(`#${i}#`)]));
    clients.forEach((c, i) => c.write(payloads[i]!));
    await Promise.all(clients.map((c, i) => c.until(() => c.buf.length >= lens[i]! + payloads[i]!.length, 10_000, `echo ${i}`)));
    clients.forEach((c, i) => assert.ok(c.buf.subarray(lens[i]!).equals(payloads[i]!), `tunnel ${i}`));
    assert.equal(h.dials.length, n);
  });

  it('close with many live tunnels and half-sent heads resolves promptly and closes every connection', async () => {
    const h = await harness();
    const box = await openBox(h);
    const tunnels = await Promise.all(Array.from({ length: 50 }, () => connectReq(h, box.socket, `${API}:443`)));
    await Promise.all(tunnels.map((c) => c.head(10_000)));
    const halves: Client[] = [];
    for (let i = 0; i < 10; i++) {
      const c = new Client(box.socket);
      await c.connected;
      c.write('CONNECT api.anthropic');
      halves.push(c);
    }
    await expectRefused(h, box.socket, `CONNECT evil.example:443 HTTP/1.1\r\n\r\n`, [403]);
    await sleep(30);
    const refused = await within(box.close(), 2000, 'close');
    assert.deepEqual(refused, ['evil.example:443']);
    await within(Promise.all([...tunnels, ...halves].map((c) => c.closed)), 3000, 'all clients closed');
    await within(Promise.all(h.up.conns.map((u) => u.closed)), 3000, 'all upstreams closed');
    assert.equal(existsSync(box.socket), false);
  });
});

// ---- bounds (review try 1) ----------------------------------------------------------------------

/** Polls `pred` on real time; for state the Client cannot wait on (resolver calls). */
async function waitFor(pred: () => boolean, what: string, ms = 3000): Promise<void> {
  await within((async () => { while (!pred()) await sleep(5); })(), ms, what);
}

/** A local port nothing listens on. */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A proxy with its own resolve and dial, for the cases the harness's fixed ones cannot make. */
function bare(o: {
  resolve: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => net.Socket;
  clock?: Clock;
  maxPending?: number;
  maxLive?: number;
}): { proxy: EgressProxy; logs: Refusal[]; resolves: string[]; dials: string[]; clock: Clock } {
  const logs: Refusal[] = [];
  const resolves: string[] = [];
  const dials: string[] = [];
  const clock = o.clock ?? new FakeClock(T0);
  const proxy = new EgressProxy({
    runDir: freshRun(),
    clock,
    log: (r) => logs.push(r),
    resolve: (host) => { resolves.push(host); return o.resolve(host); },
    dial: (address, port) => { dials.push(address); return (o.dial ?? (() => new net.Socket()))(address, port); },
    ...(o.maxPending !== undefined ? { maxPending: o.maxPending } : {}),
    ...(o.maxLive !== undefined ? { maxLive: o.maxLive } : {}),
  });
  return { proxy, logs, resolves, dials, clock };
}

async function bareBox(proxy: EgressProxy): Promise<{ socket: string; close(): Promise<string[]> }> {
  const box = await proxy.open('sbx', ALLOW);
  after(() => within(box.close(), 3000, 'cleanup close').catch(() => {}));
  return box;
}

const never = (): Promise<string[]> => new Promise<string[]>(() => {});

async function connectTo(socket: string, target: string): Promise<Client> {
  const c = new Client(socket);
  await c.connected;
  c.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
  return c;
}

describe('bounds', () => {
  it(`refused keys are capped at MAX_REFUSED_KEYS, then one ${OVERFLOW_KEY}, then silence`, async () => {
    const h = await harness();
    const box = await openBox(h);
    await expectRefused(h, box.socket, `CONNECT evil.example:443 HTTP/1.1\r\n\r\n`, [403]);
    const total = MAX_REFUSED_KEYS + 5;
    for (let i = 1; i < total; i += 32) {
      const batch = [];
      for (let j = i; j < Math.min(i + 32, total); j++) {
        batch.push(expectRefused(h, box.socket, `CONNECT h${j}.evil.test:443 HTTP/1.1\r\n\r\n`, [403]));
      }
      await Promise.all(batch);
    }
    // Past the cap: a key seen before, a new name and a malformed request are answered, not logged.
    await expectRefused(h, box.socket, `CONNECT evil.example:443 HTTP/1.1\r\n\r\n`, [403]);
    await expectRefused(h, box.socket, `CONNECT later.evil.test:443 HTTP/1.1\r\n\r\n`, [403]);
    await expectRefused(h, box.socket, `garbage\r\n\r\n`, [400]);
    assert.equal(h.logs.length, MAX_REFUSED_KEYS + 1);
    assert.equal(new Set(h.logs.map((l) => l.key)).size, MAX_REFUSED_KEYS + 1);
    assert.deepEqual(h.logs[0]!.key, 'evil.example:443');
    const last = h.logs.at(-1)!;
    assert.deepEqual([last.key, last.host, last.port, last.reason], [OVERFLOW_KEY, '', 0, 'not-listed']);
    const keys = await box.close();
    assert.equal(keys.length, MAX_REFUSED_KEYS + 1);
    assert.deepEqual(keys, h.logs.map((l) => l.key));
    assert.deepEqual(h.resolves, []);
  });

  it('a resolver that never answers: closed at headerTimeoutMs from accept, nothing dialed', async () => {
    const t = bare({ resolve: never });
    const clock = t.clock as FakeClock;
    const box = await bareBox(t.proxy);
    const c = new Client(box.socket);
    await c.connected;
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\n\r\n`);
    await waitFor(() => t.resolves.length === 1, 'resolve called');
    await clock.advanceAsync(9_999);
    await sleep(30);
    assert.equal(c.isClosed, false);
    await clock.advanceAsync(1);
    await within(c.closed, 3000, 'closed at 10 s');
    assert.equal(c.buf.length, 0, 'no status after the timeout');
    assert.deepEqual(t.dials, []);
    assert.deepEqual(t.logs, []);
  });

  it('a dial that never connects: closed at headerTimeoutMs, the dialed socket destroyed', async () => {
    const pending: net.Socket[] = [];
    const t = bare({
      resolve: async () => [API_IP],
      dial: () => { const s = new net.Socket(); pending.push(s); return s; },
    });
    const clock = t.clock as FakeClock;
    const box = await bareBox(t.proxy);
    const c = await connectTo(box.socket, `${API}:443`);
    await waitFor(() => t.dials.length === 1, 'dial called');
    await clock.advanceAsync(10_000);
    await within(c.closed, 3000, 'closed at 10 s');
    await waitFor(() => pending[0]!.destroyed, 'the upstream socket destroyed');
    assert.ok(!c.buf.toString('latin1').includes(' 200'));
  });

  it('connections past maxPending are answered 503 at accept; a slot is freed only once its resolve settles', async () => {
    const settle: ((a: string[]) => void)[] = [];
    const t = bare({ resolve: () => new Promise<string[]>((r) => settle.push(r)), maxPending: 2 });
    const clock = t.clock as FakeClock;
    const box = await bareBox(t.proxy);
    const held = [await connectTo(box.socket, `${API}:443`), await connectTo(box.socket, `${NPM}:443`)];
    await waitFor(() => t.resolves.length === 2, 'two resolves');
    const extra = await connectTo(box.socket, `${FILES}:8443`);
    assert.equal((await extra.head()).status, 503);
    await within(extra.closed, 3000, 'extra closed');
    await sleep(30);
    assert.equal(t.resolves.length, 2, 'the extra request was never read');
    assert.deepEqual(t.logs, []);
    // The timer closes both connections, but their lookups still run: the slots stay taken.
    await clock.advanceAsync(10_000);
    await within(Promise.all(held.map((c) => c.closed)), 3000, 'held connections timed out');
    const still = await connectTo(box.socket, `${API}:443`);
    assert.equal((await still.head()).status, 503);
    // One lookup settles: one slot comes back.
    settle[0]!([API_IP]);
    await sleep(30);
    assert.deepEqual(t.dials, [], 'a late answer for a closed connection dials nothing');
    const again = await connectTo(box.socket, `${API}:443`);
    await waitFor(() => t.resolves.length === 3, 'a freed slot takes a new request');
    assert.equal(again.isClosed, false);
    const third = await connectTo(box.socket, `${NPM}:443`);
    assert.equal((await third.head()).status, 503);
  });

  it('connections past maxLive, tunnels included, are answered 503 at accept; a close frees a place', async () => {
    const up = await upstream();
    after(() => up.close());
    const t = bare({ resolve: async () => [API_IP], dial: () => net.connect(up.port, '127.0.0.1'), maxLive: 2 });
    const box = await bareBox(t.proxy);
    const a = await connectTo(box.socket, `${API}:443`);
    assert.equal((await a.head()).status, 200);
    const b = await connectTo(box.socket, `${API}:443`);
    assert.equal((await b.head()).status, 200);
    const extra = await connectTo(box.socket, `${API}:443`);
    assert.equal((await extra.head()).status, 503);
    await within(extra.closed, 3000, 'extra closed');
    assert.equal(t.resolves.length, 2);
    assert.deepEqual(t.logs, []);
    a.sock.destroy();
    await waitFor(() => up.conns.filter((c) => !c.sock.destroyed).length === 1, 'the first tunnel gone');
    await sleep(30);
    const c = await connectTo(box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    assert.equal(b.isClosed, false);
  });

  it('a tunnelled or answered connection does not hold a pending slot', async () => {
    const up = await upstream();
    after(() => up.close());
    const t = bare({ resolve: async () => [API_IP], dial: () => net.connect(up.port, '127.0.0.1'), maxPending: 1 });
    const box = await bareBox(t.proxy);
    const refused = await connectTo(box.socket, 'evil.example:443');
    assert.equal((await refused.head()).status, 403);
    await within(refused.closed, 3000, 'refused closed');
    const tunnels = [];
    for (let i = 0; i < 3; i++) {
      const c = await connectTo(box.socket, `${API}:443`);
      assert.equal((await c.head()).status, 200);
      tunnels.push(c);
    }
    assert.ok(tunnels.every((c) => !c.isClosed));
  });

  it('a failed dial falls back to the next vetted answer', async () => {
    const up = await upstream();
    after(() => up.close());
    const dead = await deadPort();
    const answers = ['160.79.104.10', '160.79.104.11', '160.79.104.12'];
    const t = bare({
      resolve: async () => answers,
      dial: (address) => {
        if (address === answers[0]) return net.connect(dead, '127.0.0.1');
        if (address === answers[1]) throw new Error('EADDRNOTAVAIL');
        return net.connect(up.port, '127.0.0.1');
      },
    });
    const box = await bareBox(t.proxy);
    const c = await connectTo(box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 200);
    assert.deepEqual(t.dials, answers);
    const headLen = c.buf.length;
    c.write('ping');
    await c.until(() => c.buf.length >= headLen + 4, 3000, 'echo through the third answer');
    assert.equal(c.buf.subarray(headLen).toString('latin1'), 'ping');
    assert.deepEqual(t.logs, []);
  });

  it('when every answer fails to dial: 502, each tried once, not a refusal', async () => {
    const dead = await deadPort();
    const answers = ['160.79.104.10', '2607:6bc0::10'];
    const t = bare({ resolve: async () => answers, dial: () => net.connect(dead, '127.0.0.1') });
    const box = await bareBox(t.proxy);
    const c = await connectTo(box.socket, `${API}:443`);
    assert.equal((await c.head()).status, 502);
    await within(c.closed, 3000, 'close');
    assert.deepEqual(t.dials, answers);
    assert.deepEqual(t.logs, []);
    assert.deepEqual(await box.close(), []);
  });
});
