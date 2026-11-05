// Sub-item 6b: the socket server framework (STEP-1-PLAN §2.6, §3 item 6 → 6b; DESIGN §2b Service,
// §11 channel 1; G7, G9). The other 6b files: protocol.test.ts (wire shape and status codes),
// attach.test.ts (attach, envelope, liveness, detach), allowlist.test.ts (authorizePeer, the peer
// allowlist, the two-uid end-to-end test). The harness is test/helpers/socket-client.ts.
//
// Seams (src/socket/server.ts, src/socket/protocol.ts, src/socket/handlers/{attach,detach,poll}.ts):
//
//   // server.ts
//   export interface ServerDeps {
//     store: Store; config: ConfigSource /* read with current() per request */; clock: Clock;
//     peerCred: (socket: net.Socket) => PeerCred /* production: peerCred from ./peer.ts */;
//     fleetUid: number; dev: boolean;
//     calls: CallSpec<any, any>[]   /* every call but attach, detach, poll_wakes and LATER_CALLS */;
//   }
//   export class SocketServer {
//     constructor(deps: ServerDeps);      // throws on a bad call table (below)
//     listen(socketPath: string): Promise<void>;
//     close(): Promise<void>;
//   }
//   // protocol.ts: everything in §2.6, plus (added here, stated for the implementer):
//   export type ErrCode = ... | 'too_large' /*413*/;               // the body cap (G7) needs a code
//   Err.error.reason?: 'fleet-uid' | 'not-an-account'              // on a 403 from the allowlist
//   export class CallError extends Error { constructor(code: ErrCode, message: string); readonly code: ErrCode }
//   export const LATER_CALLS: Readonly<Record<string, number>>     // call → the build step that implements it
//   // handlers/attach.ts
//   export function projectForCwd(cwd: string, projects: ReadonlyMap<ProjectKey, ProjectConfig>): ProjectKey | null
//
// Pinned here (the plan is silent):
// - The server registers attach, detach and poll_wakes (from handlers/) and every LATER_CALLS name
//   (answering 501) itself. `calls` holds the rest (6c's handlers; stubs in these tests). The
//   constructor throws when `calls` repeats a name, uses a built-in or LATER_CALLS name, or gives a
//   name in ACTING_CALLS `acting: false` (the allowlist must not hang on one flag in 6c's table).
// - listen(path): creates the socket's dir 0750 if it is missing (each level it creates, whatever
//   the umask; an existing dir keeps its mode, as main.ts's socket component did), unlinks a stale
//   socket at the path (anything else there: listen rejects and leaves it), listens, then chmods the
//   socket 0660 (DESIGN §2b), whatever the umask. Around the bind it sets the process umask to one
//   holding at least 0o117 (so the socket is never wider than 0660, even before the chmod) and
//   restores the previous umask afterwards, on failure too; the tests observe the umask in effect
//   when net.Server.prototype.listen is called (a Unix-path bind happens inside that call). An
//   existing dir wider than 0750 keeps its mode (the socket is still 0660). It starts the liveness sweeper:
//   clock.setInterval at policy.json poll_interval_ms. close(): stops accepting, ends open
//   connections, clears the sweeper (no timer left on the clock) and unlinks the socket.
// - Peer credentials are read once per connection, at 'connection', through deps.peerCred; a
//   keep-alive connection keeps them. When peerCred throws, the connection is destroyed and no
//   handler runs; the server keeps serving other connections.
// - A handler's return value is answered 200 `{ ok: true, data }`. A thrown CallError is answered
//   with its code and message at the code's status. Any other throw is 500 `internal`, and its
//   message is logged, not answered (an error's text can carry a path or a key).
// - Handler ctx: `peer` is the connection's PeerCred; `attachment` the envelope's live
//   AttachmentRow (every call but attach); `actingAccount` is authorizePeer's account whenever it
//   accepts the peer, for every call (so 6c's `endpoints` can tell an allowlisted peer, G10), and
//   undefined when it refuses one; an acting call never reaches its handler without it.
// - The handler receives the body parsed by its schema, with the envelope's `attachment` removed
//   first (so a strict schema need not name it).
// Added by the 6b implementation review (2026-10-20):
// - A 404 is answered without reading the body, with `connection: close`, and the connection is
//   destroyed once the answer is flushed (as a 413 is): a 404 never drains a body.
// - Connection limits (ServerDeps.limits, defaults IDLE_TIMEOUT_MS 30 s and MAX_CONNECTIONS 256):
//   an idle connection (no byte sent) is closed after idleTimeoutMs; connections past
//   maxConnections are refused at accept.
// - The sweeper reads poll_interval_ms from the current config at each tick (a reload changes the
//   next interval).
// - An attachment is bound to the uid that attached it: an envelope from another uid is 410
//   `reattach`, as for an unknown id (attach.test.ts "envelope"). Two tests below were changed for
//   this ruling: "a fresh connection reads them again" and "a non-acting call carries
//   actingAccount ..." used one peer's attachment from other uids.

import { describe, it, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { SocketServer } from '../../src/socket/server.ts';
import { ACTING_CALLS, LATER_CALLS, PROTOCOL, type CallSpec, type PeerCred } from '../../src/socket/protocol.ts';
import {
  BOOM_SECRET, PEERS, call, closeAll, startTestServer, staticSource, stubCalls, loadHarnessConfig, type Seen,
} from '../helpers/socket-client.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { FLEET_UID } from '../helpers/config-tree.ts';
import { removeTree } from '../helpers/tmp.ts';

afterEach(closeAll);

const mode = (p: string): number => statSync(p).mode & 0o777;

describe('listen and close', () => {
  const umask0 = process.umask();
  after(() => { process.umask(umask0); });

  for (const umask of [0o000, 0o077, 0o022]) {
    it(`creates the socket dir 0750 and the socket 0660 whatever the umask (umask ${umask.toString(8).padStart(3, '0')})`, async () => {
      process.umask(umask);
      try {
        const h = await startTestServer({ socketPath: (root) => join(root, 'run', 'sub', 'fleetd.sock') });
        assert.equal(mode(join(h.root, 'run')), 0o750, 'each created level is 0750');
        assert.equal(mode(join(h.root, 'run', 'sub')), 0o750);
        assert.ok(lstatSync(h.socket).isSocket());
        assert.equal(mode(h.socket), 0o660);
      } finally {
        process.umask(umask0);
      }
    });
  }

  /** Run fn with net.Server.prototype.listen wrapped to record the umask in effect at each call. */
  async function umaskAtListen<T>(fn: () => Promise<T>): Promise<{ result: T | Error; seen: number[] }> {
    const seen: number[] = [];
    const orig = net.Server.prototype.listen;
    net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
      const u = process.umask(0);
      process.umask(u);
      seen.push(u);
      return (orig as (...a: unknown[]) => net.Server).apply(this, args);
    } as typeof orig;
    try {
      return { result: await fn().catch((e: Error) => e), seen };
    } finally {
      net.Server.prototype.listen = orig;
    }
  }

  for (const before of [0o000, 0o022, 0o002]) {
    it(`binds under a umask holding 0o117 and restores the previous one (${before.toString(8).padStart(3, '0')})`, async () => {
      process.umask(before);
      try {
        const { result, seen } = await umaskAtListen(() => startTestServer());
        assert.ok(!(result instanceof Error), String(result));
        assert.ok(seen.length >= 1, 'listen was called');
        for (const u of seen) assert.equal(u & 0o117, 0o117, `umask at bind ${u.toString(8)}`);
        assert.equal(process.umask(before), before, 'the previous umask is back after listen');
        assert.equal(mode((result as { socket: string }).socket), 0o660);
      } finally {
        process.umask(umask0);
      }
    });
  }

  it('restores the umask when listen fails', async () => {
    process.umask(0o000);
    const root = mkdtempSync(join(tmpdir(), 'fleetd-sock-'));
    const clock = new FakeClock(T0);
    const store = memoryStore(clock);
    try {
      const p = join(root, 'fleetd.sock');
      writeFileSync(p, 'keep me');
      const server = new SocketServer({
        store, config: staticSource(loadHarnessConfig(root)), clock, peerCred: () => PEERS.owner,
        fleetUid: FLEET_UID, dev: false, calls: [],
      });
      await assert.rejects(server.listen(p));
      assert.equal(process.umask(0o000), 0o000, 'umask unchanged after a failed listen');
      await server.close().catch(() => undefined);
    } finally {
      process.umask(umask0);
      store.close();
      removeTree(root);
    }
  });

  it('a pre-existing socket dir wider than 0750 keeps its mode; the socket is still 0660', async () => {
    process.umask(0o000);
    try {
      const h = await startTestServer({ socketPath: (root) => { const d = join(root, 'wide'); mkdirSync(d); chmodSync(d, 0o777); return join(d, 'fleetd.sock'); } });
      assert.equal(mode(join(h.root, 'wide')), 0o777);
      assert.equal(mode(h.socket), 0o660);
    } finally {
      process.umask(umask0);
    }
  });

  it('an existing socket dir keeps its mode', async () => {
    const h = await startTestServer({ socketPath: (root) => { chmodSync(root, 0o711); return join(root, 'fleetd.sock'); } });
    assert.equal(mode(h.root), 0o711);
    assert.equal(mode(h.socket), 0o660);
  });

  it('replaces a stale socket left by a dead process', async () => {
    const h = await startTestServer({
      socketPath: (root) => {
        const p = join(root, 'run', 'fleetd.sock');
        mkdirSync(join(root, 'run'), { mode: 0o750 });
        // A child that binds the socket and dies by SIGKILL, so the file stays behind.
        const r = spawnSync(process.execPath, ['-e',
          `require('net').createServer().listen(${JSON.stringify(p)}, () => process.kill(process.pid, 'SIGKILL'))`]);
        assert.equal(r.signal, 'SIGKILL');
        assert.ok(lstatSync(p).isSocket(), 'precondition: a stale socket file');
        return p;
      },
    });
    const r = await h.call('status', { attachment: await h.attach() });
    assert.equal(r.status, 200);
  });

  it('refuses to remove a non-socket at the socket path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleetd-sock-'));
    const clock = new FakeClock(T0);
    const store = memoryStore(clock);
    try {
      const p = join(root, 'fleetd.sock');
      writeFileSync(p, 'keep me');
      const server = new SocketServer({
        store, config: staticSource(loadHarnessConfig(root)), clock, peerCred: () => PEERS.owner,
        fleetUid: FLEET_UID, dev: false, calls: [],
      });
      await assert.rejects(server.listen(p));
      assert.equal(readFileSync(p, 'utf8'), 'keep me');
      await server.close().catch(() => undefined);
    } finally {
      store.close();
      removeTree(root);
    }
  });

  it('close() unlinks the socket and leaves no timer on the clock', async () => {
    const h = await startTestServer();
    assert.ok(h.clock.pending >= 1, 'the sweeper runs on the injected clock');
    await h.server.close();
    assert.equal(existsSync(h.socket), false);
    assert.equal(h.clock.pending, 0);
    await assert.rejects(call(h.socket, 'status', {}));
  });

  it('close() ends a kept-alive connection', async () => {
    const h = await startTestServer();
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const id = await h.attach();
      const r = await call(h.socket, 'status', { attachment: id }, { agent });
      assert.equal(r.status, 200);
      await h.server.close(); // must resolve although a keep-alive socket is open
    } finally {
      agent.destroy();
    }
  });
});

describe('call table', () => {
  async function construct(calls: CallSpec<any, any>[]): Promise<void> {
    const h = await startTestServer({ noListen: true });
    new SocketServer({
      store: h.store, config: staticSource(h.cfg), clock: h.clock, peerCred: () => PEERS.owner,
      fleetUid: FLEET_UID, dev: false, calls,
    });
  }
  const spec = (name: string, acting: boolean): CallSpec<any, any> => ({ name, acting, schema: z.object({}), handler: () => ({}) });

  it('accepts the stub table', async () => {
    await construct(stubCalls([]));
  });

  it('refuses a duplicate name', async () => {
    await assert.rejects(construct([spec('status', false), spec('status', false)]));
  });

  for (const name of ['attach', 'detach', 'poll_wakes', ...Object.keys(LATER_CALLS)]) {   // 4k: `token` left LATER_CALLS
    it(`refuses a call named ${name} (built in or later)`, async () => {
      await assert.rejects(construct([spec(name, ACTING_CALLS.includes(name as never))]));
    });
  }

  for (const name of ACTING_CALLS.filter((n) => !(n in LATER_CALLS))) {
    it(`refuses ${name} registered with acting: false`, async () => {
      await assert.rejects(construct([spec(name, false)]));
    });
  }
});

describe('peer credentials', () => {
  it('are read once per connection: a keep-alive connection keeps its first peer', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const before = h.peerReads;
      h.peer = PEERS.owner;
      const a = await call(h.socket, 'status', { attachment: id }, { agent });
      h.peer = PEERS.fleet; // a new read would see this
      const b = await call(h.socket, 'status', { attachment: id }, { agent });
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal(h.peerReads - before, 1, 'one read for one connection');
      const [sa, sb] = h.seen.filter((s) => s.name === 'status');
      assert.deepEqual(sa?.peer, PEERS.owner);
      assert.deepEqual(sb?.peer, PEERS.owner);
      assert.equal(sb?.actingAccount, 'owner');
    } finally {
      agent.destroy();
    }
  });

  it('a fresh connection reads them again', async () => {
    const h = await startTestServer();
    // Each peer on its own attachment: an attachment is bound to the uid that attached it.
    const mine = await h.attach({}, PEERS.owner);
    const hers = await h.attach({ account: 'second' }, PEERS.second);
    const before = h.peerReads;
    assert.equal((await h.call('status', { attachment: mine }, PEERS.owner)).status, 200);
    assert.equal((await h.call('status', { attachment: hers }, PEERS.second)).status, 200);
    assert.equal(h.peerReads - before, 2);
    const s = h.seen.filter((x) => x.name === 'status');
    assert.deepEqual(s.map((x) => x.peer.uid), [PEERS.owner.uid, PEERS.second.uid]);
  });

  it('a peerCred that throws destroys the connection and runs no handler; others are still served', async () => {
    let fail = false;
    let ref: { peer: PeerCred } | undefined;
    const h = await startTestServer({
      peerCred: () => {
        if (fail) throw new Error('peerCred: socket has no usable fd');
        return ref?.peer ?? PEERS.owner;
      },
    });
    ref = h;
    const id = await h.attach();
    fail = true;
    await assert.rejects(call(h.socket, 'approve', { attachment: id, ask: 1 }));
    assert.equal(h.seen.length, 0);
    fail = false;
    const r = await call(h.socket, 'approve', { attachment: id, ask: 1 });
    assert.equal(r.status, 200);
    assert.equal(h.seen.length, 1);
  });
});

describe('handlers', () => {
  it('answers a handler value 200 { ok: true, data }, with ctx and the parsed body', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const r = await h.call('approve', { attachment: id, ask: 7 });
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /^application\/json/);
    assert.deepEqual(r.json, { ok: true, data: { call: 'approve', acting_account: 'owner' } });
    const s = h.seen.at(-1) as Seen;
    assert.deepEqual(s.req, { ask: 7 }, 'the envelope is removed before the schema sees the body');
    assert.deepEqual(s.peer, PEERS.owner);
    assert.equal(s.attachment?.id, id);
    assert.equal(s.attachment?.account, 'owner');
    assert.equal(s.actingAccount, 'owner');
  });

  it('a non-acting call carries actingAccount for an allowlisted peer and none otherwise', async () => {
    const h = await startTestServer({ dev: true }); // the fleet uid attaches only under --dev
    // Each peer on an attachment it made (the fleet uid's claims `owner`); a uid that is neither
    // an account nor fleetd's cannot attach at all (allowlist.test.ts), so it never reaches status.
    for (const [peer, account, want] of [[PEERS.owner, 'owner', 'owner'], [PEERS.second, 'second', 'second'], [PEERS.fleet, 'owner', undefined]] as const) {
      const id = await h.attach({ account }, peer);
      const r = await h.call('status', { attachment: id }, peer);
      assert.equal(r.status, 200, `status from uid ${peer.uid}`);
      assert.equal(h.seen.at(-1)?.actingAccount, want, `actingAccount for uid ${peer.uid}`);
      assert.equal(r.json.data.acting_account, want ?? null);
    }
  });

  it('a thrown plain Error is 500 internal, and its message is not answered', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const r = await h.call('boom', { attachment: id });
    assert.equal(r.status, 500);
    assert.equal(r.json?.ok, false);
    assert.equal(r.json?.error?.code, 'internal');
    assert.equal(r.text.includes('secret detail'), false, 'no error text in the answer');
    assert.equal(r.text.includes('router.key'), false);
    assert.equal(BOOM_SECRET.includes('secret detail'), true);
    // The server is still up.
    assert.equal((await h.call('status', { attachment: id })).status, 200);
  });

  it('config is read per request (a reload takes effect without a restart)', async () => {
    const h = await startTestServer();
    let cfg = h.cfg;
    const server = new SocketServer({
      store: h.store, config: { current: () => cfg, on: () => {}, close: () => {} }, clock: h.clock,
      peerCred: () => PEERS.owner, fleetUid: FLEET_UID, dev: false, calls: stubCalls([]),
    });
    const sock = join(h.root, 'second.sock');
    await server.listen(sock);
    try {
      const at = (await call(sock, 'attach', { session_id: 's-reload', cwd: '/', account: 'owner', protocol: PROTOCOL })).json;
      assert.equal(at?.data?.poll_interval_ms, 2000);
      cfg = { ...cfg, policy: { ...cfg.policy, poll_interval_ms: 3000 } };
      const at2 = (await call(sock, 'attach', { session_id: 's-reload-2', cwd: '/', account: 'owner', protocol: PROTOCOL })).json;
      assert.equal(at2?.data?.poll_interval_ms, 3000);
    } finally {
      await server.close();
    }
  });
});

describe('connections (implementation review)', () => {
  /** A raw connection: resolves with what the server sent once it closes, or rejects after ms. */
  function rawConnect(sock: string, send: string | Buffer | undefined, ms: number): Promise<{ data: string; closedAfterMs: number }> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const parts: Buffer[] = [];
      const s = net.connect(sock);
      const timer = setTimeout(() => { s.destroy(); reject(new Error(`the server kept the connection open past ${ms} ms`)); }, ms);
      s.on('connect', () => { if (send !== undefined) s.write(send); });
      s.on('data', (d: Buffer) => parts.push(d));
      s.on('error', () => undefined);
      s.on('close', () => { clearTimeout(timer); resolve({ data: Buffer.concat(parts).toString('utf8'), closedAfterMs: Date.now() - t0 }); });
    });
  }

  async function serverWith(h: { store: any; cfg: any; clock: any; root: string }, limits: { idleTimeoutMs?: number; maxConnections?: number }, name: string) {
    let reads = 0;
    const server = new SocketServer({
      store: h.store, config: staticSource(h.cfg), clock: h.clock, peerCred: () => { reads++; return PEERS.owner; },
      fleetUid: FLEET_UID, dev: false, calls: stubCalls([]), limits,
    });
    const sock = join(h.root, name);
    await server.listen(sock);
    return { server, sock, reads: () => reads };
  }

  it('a 404 is answered without draining the body, with connection: close, and the connection is closed', async () => {
    const h = await startTestServer();
    // Headers promise 64 MiB; only a little is sent and the client never ends. A server that
    // drained the body would keep the connection open waiting for the rest.
    for (const path of ['/v1/nope', '/nope']) {
      const head = `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${64 * 1024 * 1024}\r\n\r\n`;
      const r = await rawConnect(h.socket, head + ' '.repeat(4096), 5000);
      assert.match(r.data, /^HTTP\/1\.1 404 /, r.data.slice(0, 200));
      assert.match(r.data, /\r\nconnection: close\r\n/i);
      assert.match(r.data, /"code":"not_found"/);
    }
    // Still serving.
    assert.equal((await h.call('status', { attachment: await h.attach() })).status, 200);
  });

  it('a 404 with a chunked body is answered and closed too', async () => {
    const h = await startTestServer();
    const head = 'POST /v1/nope HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n';
    const r = await rawConnect(h.socket, head + '1000\r\n' + 'x'.repeat(4096) + '\r\n', 5000);
    assert.match(r.data, /^HTTP\/1\.1 404 /);
    assert.match(r.data, /\r\nconnection: close\r\n/i);
  });

  it('an idle connection that never sends a byte is closed after the idle timeout', async () => {
    const h = await startTestServer({ noListen: true });
    const s = await serverWith(h, { idleTimeoutMs: 200 }, 'idle.sock');
    try {
      const r = await rawConnect(s.sock, undefined, 5000);
      assert.equal(r.data, '');
      assert.ok(r.closedAfterMs >= 150, `closed after ${r.closedAfterMs} ms`);
    } finally {
      await s.server.close();
    }
  });

  it('connections past maxConnections are refused; a freed slot is reused', async () => {
    const h = await startTestServer({ noListen: true });
    const s = await serverWith(h, { maxConnections: 1 }, 'max.sock');
    try {
      const first = net.connect(s.sock);
      first.on('error', () => undefined);
      await new Promise<void>((resolve) => first.on('connect', () => resolve()));
      for (let i = 0; i < 100 && s.reads() < 1; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(s.reads(), 1, 'the first connection was accepted');
      await assert.rejects(call(s.sock, 'attach', { session_id: 'm', cwd: '/', account: 'owner', protocol: PROTOCOL }));
      assert.equal(s.reads(), 1, 'the refused connection never reached the server');
      await new Promise<void>((resolve) => { first.on('close', () => resolve()); first.destroy(); });
      let r;
      for (let i = 0; i < 50; i++) {
        r = await call(s.sock, 'attach', { session_id: `m${i}`, cwd: '/', account: 'owner', protocol: PROTOCOL }).catch(() => undefined);
        if (r) break;
        await new Promise((res) => setTimeout(res, 10));
      }
      assert.equal(r?.status, 200);
    } finally {
      await s.server.close();
    }
  });

  it('the production defaults are 30 s idle and 256 connections', async () => {
    const { IDLE_TIMEOUT_MS, MAX_CONNECTIONS } = await import('../../src/socket/server.ts');
    assert.equal(IDLE_TIMEOUT_MS, 30_000);
    assert.equal(MAX_CONNECTIONS, 256);
  });
});

describe('sweeper interval (implementation review)', () => {
  it('reads poll_interval_ms from the current config at each tick', async () => {
    const h = await startTestServer({ noListen: true });
    let cfg = h.cfg; // poll_interval_ms 2000, attachment_expiry_polls 3
    const server = new SocketServer({
      store: h.store, config: { current: () => cfg, on: () => {}, close: () => {} }, clock: h.clock,
      peerCred: () => PEERS.owner, fleetUid: FLEET_UID, dev: false, calls: stubCalls([]),
    });
    const sock = join(h.root, 'sweep.sock');
    await server.listen(sock);
    try {
      // A reload to 500 ms × 1: the tick already armed (at +2000) runs, then they come every 500 ms.
      cfg = { ...cfg, policy: { ...cfg.policy, poll_interval_ms: 500, attachment_expiry_polls: 1 } };
      h.clock.advance(2000);
      const id = (await call(sock, 'attach', { session_id: 'sw', cwd: '/', account: 'owner', protocol: PROTOCOL })).json.data.attachment as string;
      h.clock.advance(1000);
      // A fixed 2000 ms interval would not tick again before +4000; a 500 ms one ticked at +3000.
      assert.equal(h.store.attachments.get(id)?.expired_at, h.clock.now(), 'expired at the +3000 tick');
    } finally {
      await server.close();
    }
    assert.equal(h.clock.pending, 0);
  });
});
