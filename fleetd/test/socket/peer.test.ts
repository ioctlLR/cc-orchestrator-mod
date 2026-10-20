// Item 6a: SO_PEERCRED through the native addon (STEP-1-PLAN §3 item 6 → 6a, §6).
// Seam: src/socket/peer.ts exports peerCred(socket) (reads socket._handle.fd) and peerCredFd(fd)
// (the raw addon call); the addon is build/Release/fleet_native.node.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';

import { peerCred, peerCredFd } from '../../src/socket/peer.ts';
import { collect, outerGid, outerUid, runAsSecondUid, secondUidSkipReason } from '../helpers/userns.ts';

type PeerCred = ReturnType<typeof peerCred>;

const NODE = '/usr/bin/node';
const CHILD_TIMEOUT_MS = 15_000;

// World-searchable temp dirs under /tmp, not the repo or a scratchpad: the second-uid client cannot
// traverse the owner's 0750 home (§0).
const dirs: string[] = [];
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function socketDir(): string {
  const d = mkdtempSync('/tmp/fleet-peer-');
  chmodSync(d, 0o711);
  dirs.push(d);
  return d;
}

type Reply = { atConnect: PeerCred | { error: string }; atRequest: PeerCred | { error: string }; extra?: Record<string, number> };

function credOrError(fn: () => PeerCred): PeerCred | { error: string } {
  try {
    return fn();
  } catch (e) {
    return { error: String((e as Error)?.stack ?? e) };
  }
}

/** An http.Server on a Unix socket that answers every request with the peer's credentials, read
 * once at `connection` and again at the request (same fd). `extra` adds facts computed at request
 * time, while the client is known to be connected. */
async function startServer(extra?: () => Record<string, number>) {
  const path = join(socketDir(), 'fleetd.sock');
  const atConnect = new WeakMap<net.Socket, PeerCred | { error: string }>();
  let connections = 0;
  const server = http.createServer((req, res) => {
    const sock = req.socket;
    const body: Reply = {
      atConnect: atConnect.get(sock) ?? { error: 'no credentials recorded at connection' },
      atRequest: credOrError(() => peerCred(sock)),
    };
    if (extra) {
      try {
        body.extra = extra();
      } catch (e) {
        body.extra = {};
        body.atRequest = { error: `extra: ${String(e)}` };
      }
    }
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
  });
  server.on('connection', (sock: net.Socket) => {
    connections++;
    atConnect.set(sock, credOrError(() => peerCred(sock)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
  return {
    path,
    server,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// The client: plain CommonJS for `node -e`, no repo files. Makes FLEET_N sequential POSTs over one
// keep-alive connection to FLEET_SOCK and prints one JSON line: { pid, replies: [Reply...] }.
const CLIENT = String.raw`
const http = require('node:http');
const socketPath = process.env.FLEET_SOCK;
const n = Number(process.env.FLEET_N || '1');
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
function one() {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/v1/peer', method: 'POST', agent,
      headers: { 'content-type': 'application/json' } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('bad reply: ' + buf)); } });
    });
    req.on('error', reject);
    req.end('{}');
  });
}
(async () => {
  const replies = [];
  for (let i = 0; i < n; i++) replies.push(await one());
  agent.destroy();
  process.stdout.write(JSON.stringify({ pid: process.pid, uid: process.getuid(), replies }) + '\n');
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(2); });
`;

type ClientOut = { pid: number; uid: number; replies: Reply[] };

async function runClient(child: ChildProcess): Promise<ClientOut> {
  children.push(child);
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  try {
    const r = await collect(child);
    assert.equal(r.code, 0, `client exited ${r.code ?? r.signal}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    return JSON.parse(r.stdout.trim()) as ClientOut;
  } finally {
    clearTimeout(timer);
  }
}

function sameUserClient(socketPath: string, n: number): ChildProcess {
  return spawn(NODE, ['-e', CLIENT], {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin', FLEET_SOCK: socketPath, FLEET_N: String(n) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function assertCred(c: PeerCred | { error: string }, label: string): PeerCred {
  assert.ok(!('error' in c), `${label}: peerCred threw on the server: ${'error' in c ? c.error : ''}`);
  return c;
}

test('self-connection: a same-uid child client is reported with this uid/gid and the child pid', { timeout: 30_000 }, async () => {
  const srv = await startServer();
  try {
    const child = sameUserClient(srv.path, 1);
    const out = await runClient(child);
    assert.equal(out.replies.length, 1);
    const reply = out.replies[0]!;
    for (const [label, c] of [['at connection', reply.atConnect], ['at request', reply.atRequest]] as const) {
      const cred = assertCred(c, label);
      assert.deepEqual(Object.keys(cred).sort(), ['gid', 'pid', 'uid'], `${label}: PeerCred has exactly pid, uid, gid`);
      assert.equal(cred.uid, process.getuid!(), `${label}: uid`);
      assert.equal(cred.gid, process.getgid!(), `${label}: gid`);
      assert.equal(cred.pid, child.pid, `${label}: pid is the child's`);
      assert.notEqual(cred.pid, process.pid, `${label}: pid is not the server's`);
      assert.equal(cred.pid, out.pid, `${label}: pid matches what the client reports`);
    }
  } finally {
    await srv.close();
  }
});

test('keep-alive: two requests on one connection carry the same credentials', { timeout: 30_000 }, async () => {
  const srv = await startServer();
  try {
    const child = sameUserClient(srv.path, 2);
    const out = await runClient(child);
    assert.equal(srv.connections(), 1, 'both requests used one connection (otherwise this proves nothing)');
    assert.equal(out.replies.length, 2);
    const [a, b] = out.replies as [Reply, Reply];
    const first = assertCred(a.atRequest, 'request 1');
    const second = assertCred(b.atRequest, 'request 2');
    assert.deepEqual(second, first);
    assert.deepEqual(assertCred(a.atConnect, 'connection'), first);
    assert.deepEqual(first, { pid: child.pid, uid: process.getuid!(), gid: process.getgid!() });
  } finally {
    await srv.close();
  }
});

test('peerCred on a socket with no _handle.fd throws a clear error', () => {
  // An unconnected net.Socket has no handle at all.
  assert.throws(() => peerCred(new net.Socket()), /fd/i);
  // A handle without an fd, and one with fd -1 (a Pipe handle that is not open), must not reach the addon.
  const noFd = Object.assign(new net.Socket(), { _handle: {} });
  assert.throws(() => peerCred(noFd), /fd/i);
  const negFd = Object.assign(new net.Socket(), { _handle: { fd: -1 } });
  assert.throws(() => peerCred(negFd), /fd/i);
  const notInt = Object.assign(new net.Socket(), { _handle: { fd: '3' } });
  assert.throws(() => peerCred(notInt), /fd/i);
});

test('a non-socket fd throws with code ENOTSOCK', () => {
  const d = socketDir();
  const file = join(d, 'not-a-socket');
  writeFileSync(file, 'x');
  const fd = openSync(file, 'r');
  try {
    assert.throws(() => peerCredFd(fd), (e: unknown) => {
      assert.ok(e instanceof Error, 'throws an Error');
      assert.equal((e as NodeJS.ErrnoException).code, 'ENOTSOCK');
      return true;
    });
    // Through peerCred too: a socket whose handle fd is a file.
    const fake = Object.assign(new net.Socket(), { _handle: { fd } });
    assert.throws(() => peerCred(fake), { code: 'ENOTSOCK' });
  } finally {
    closeSync(fd);
  }
});

test('peerCredFd refuses a fd that is not a whole number in [0, INT_MAX] without querying any fd', () => {
  // A query would end in an errno code (ENOTSOCK, EBADF) or a result; a refusal has an ERR_ code.
  // napi_get_value_int32 would have turned 3.5 into 3 and NaN, Infinity, 2**32, -0.5 into 0.
  for (const fd of [3.5, NaN, Infinity, -Infinity, 2 ** 32, 2 ** 31, -0.5, -1]) {
    assert.throws(() => peerCredFd(fd), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }, `fd ${fd}`);
  }
  for (const fd of ['3', undefined, null, 3n, {}] as unknown as number[]) {
    assert.throws(() => peerCredFd(fd), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }, `fd ${String(fd)}`);
  }
  assert.throws(() => (peerCredFd as () => unknown)(), { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }, 'no argument');
});

const skipSecondUid = secondUidSkipReason();
if (skipSecondUid) console.log(`skipping second-uid peer test: ${skipSecondUid}`);

test('second uid: a client in a user namespace is reported with its outer uid, not ours', { skip: skipSecondUid ?? false, timeout: 30_000 }, async () => {
  let child: ChildProcess | undefined;
  // uid_map is read at request time: the client is connected, so namespace setup is done.
  const srv = await startServer(() => ({ outerUid: outerUid(child!.pid!), outerGid: outerGid(child!.pid!) }));
  try {
    chmodSync(srv.path, 0o666); // this test only: the second uid must be able to connect
    child = runAsSecondUid(CLIENT, { FLEET_SOCK: srv.path, FLEET_N: '1' });
    const out = await runClient(child);
    assert.equal(out.uid, 1, 'the client ran as inner uid 1');
    const reply = out.replies[0]!;
    const cred = assertCred(reply.atConnect, 'at connection');
    assert.deepEqual(assertCred(reply.atRequest, 'at request'), cred);
    const outer = reply.extra?.outerUid;
    assert.equal(typeof outer, 'number', 'outer uid computed from /proc/<pid>/uid_map');
    assert.notEqual(cred.uid, process.getuid!(), 'reported uid is not the server uid');
    assert.equal(cred.uid, outer, 'reported uid is the outer uid from the client uid_map');
    assert.equal(cred.gid, reply.extra?.outerGid, 'reported gid is the outer gid from the client gid_map');
    assert.equal(cred.pid, child.pid, 'pid is the client pid');
    console.log(`second-uid client pid ${cred.pid} reported as uid ${cred.uid} gid ${cred.gid}`);
  } finally {
    await srv.close();
  }
});
