// A client for fleetd's Unix socket, and a harness that starts a SocketServer for the socket tests
// (STEP-1-PLAN §1 Test layout, §2.6, §3 item 6 → 6b).
//
// Client half (node:http only; usable by any test, the daemon end-to-end test included):
//   call(socketPath, name, body)  POST /v1/<name> with a JSON body → { status, json, text }, as the
//                                 mod's `$.http.fetch({ socketPath })` does.
//   request(socketPath, opts)     the raw form: any method, path, body (string or Buffer), headers,
//                                 chunked (no content-length), for the protocol tests.
// Both use `agent: false` unless given an agent: Node 22's global agent keeps connections alive,
// and the server reads peer credentials once per connection (§2.6), so a reused connection would
// carry the previous call's peer. `json` is undefined when the answer is not JSON. A write error
// (EPIPE, ECONNRESET) that arrives after the response has started is ignored, so a server that
// answers 413 before reading the whole body is still seen answering.
//
// Harness half (startTestServer): a SocketServer (src/socket/server.ts) on a temp socket with a
// FakeClock shared by the in-memory store and the server, a config loaded by the real loader from
// the basic tree plus the overlay below, an injected peerCred driven by `h.peer`, and stub
// handlers for the calls 6c will implement (the server takes a call table, so 6b's tests test the
// framework, not the handlers). Close every harness with `afterEach(closeAll)`.
//
// The overlay on test/fixtures/config/basic:
//   accounts: owner (unix_user afward → OWNER_UID), second (unix_user sam → SECOND_UID)
//   policy:   poll_interval_ms 2000, attachment_expiry_polls 3 (not the defaults, so a server
//             that ignores policy.json shows)
//   projects (checkouts absolute, under <root>/work, never created on disk: the cwd → project map
//   is lexical, fleetd as `fleet` cannot stat the owner's tree, DESIGN §2b):
//     local/afward/scratch      owner  <root>/work/scratch
//     local/afward/scratch-two  owner  <root>/work/scratch-two     (a sibling sharing a prefix)
//     github/o/nested           second <root>/work/scratch/vendor/nested   (inside scratch)
//     local/afward/none         owner  (no checkout)
//
// Stub calls (stubCalls): approve, deny, grants, revoke (acting: true); status, create_task
// (acting: false); raise (acting: false) throws `new CallError(body.code, 'raised ' + body.code)`;
// boom (acting: false) throws a plain Error whose message is BOOM_SECRET. Every stub records
// { name, req, peer, attachment, actingAccount } in `h.seen` and answers
// { call: name, acting_account: ctx.actingAccount ?? null }. Schemas: approve
// z.strictObject({ ask: z.number().int() }); deny z.strictObject({ ask: z.number().int(),
// notes: z.string().optional() }); grants, status z.strictObject({}); revoke
// z.strictObject({ grant: z.number().int() }); create_task z.looseObject({}); raise
// z.strictObject({ code: z.string() }); boom z.strictObject({}).

import http from 'node:http';
import type net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { SocketServer } from '../../src/socket/server.ts';
import { CallError, PROTOCOL, type CallSpec, type ErrCode, type PeerCred } from '../../src/socket/protocol.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { ConfigSource, FleetConfig } from '../../src/config/types.ts';
import type { AttachmentRow } from '../../src/store/attachments.ts';
import type { Store } from '../../src/store/store.ts';
import { FakeClock } from './clock.ts';
import { T0, memoryStore } from './store.ts';
import { basicJson, copyBasic, fakeUsers, loadDeps, OWNER_UID, FLEET_UID, type ConfigTreeSpec } from './config-tree.ts';
import { removeTree } from './tmp.ts';

// ---------------------------------------------------------------- client

export interface Reply { status: number; json: any; text: string; headers: http.IncomingHttpHeaders }

export interface RequestOpts {
  method?: string;
  path: string;
  body?: string | Buffer;
  headers?: Record<string, string>;
  /** Send the body in 64 KiB chunks with no content-length (transfer-encoding: chunked). */
  chunked?: boolean;
  /** An http.Agent (e.g. keep-alive) instead of a fresh connection per request. */
  agent?: http.Agent | false;
  timeoutMs?: number;
}

export function request(socketPath: string, opts: RequestOpts): Promise<Reply> {
  const body = opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body);
  const headers: Record<string, string> = { ...opts.headers };
  if (body !== undefined && !opts.chunked) headers['content-length'] = String(body.length);
  return new Promise<Reply>((resolve, reject) => {
    let responded = false;
    const req = http.request({
      socketPath, method: opts.method ?? 'POST', path: opts.path, headers,
      agent: opts.agent ?? false, timeout: opts.timeoutMs ?? 10_000,
    });
    req.on('response', (res) => {
      responded = true;
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json: any;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, json, text, headers: res.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`request ${opts.path} timed out`)));
    req.on('error', (e) => { if (!responded) reject(e); });
    if (body !== undefined && opts.chunked) {
      for (let i = 0; i < body.length; i += 65_536) req.write(body.subarray(i, i + 65_536));
    } else if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

/** POST /v1/<name> with `body` as JSON. */
export function call(socketPath: string, name: string, body: unknown = {}, opts: { agent?: http.Agent | false } = {}): Promise<Reply> {
  return request(socketPath, {
    path: `/v1/${name}`, body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, agent: opts.agent,
  });
}

// ---------------------------------------------------------------- harness

export { OWNER_UID, FLEET_UID };
export const SECOND_UID = 1001;
export const OTHER_UID = 4242;
export const POLL_MS = 2000;
export const EXPIRY_POLLS = 3;
export const BOOM_SECRET = 'boom: secret detail /home/fleet/router.key';

export const PEERS = {
  owner: { pid: 5001, uid: OWNER_UID, gid: OWNER_UID },
  second: { pid: 5002, uid: SECOND_UID, gid: SECOND_UID },
  fleet: { pid: 5003, uid: FLEET_UID, gid: FLEET_UID },
  other: { pid: 5004, uid: OTHER_UID, gid: OTHER_UID },
} as const satisfies Record<string, PeerCred>;

export interface Seen {
  name: string; req: unknown; peer: PeerCred; attachment?: AttachmentRow; actingAccount?: string;
}

export function stubCalls(seen: Seen[]): CallSpec<any, any>[] {
  const stub = (name: string, acting: boolean, schema: z.ZodType<any>): CallSpec<any, any> => ({
    name, acting, schema,
    handler: (req, ctx) => {
      seen.push({ name, req, peer: ctx.peer, attachment: ctx.attachment, actingAccount: ctx.actingAccount });
      return { call: name, acting_account: ctx.actingAccount ?? null };
    },
  });
  return [
    stub('approve', true, z.strictObject({ ask: z.number().int() })),
    stub('deny', true, z.strictObject({ ask: z.number().int(), notes: z.string().optional() })),
    stub('grants', true, z.strictObject({})),
    stub('revoke', true, z.strictObject({ grant: z.number().int() })),
    stub('status', false, z.strictObject({})),
    stub('create_task', false, z.looseObject({})),
    {
      name: 'raise', acting: false, schema: z.strictObject({ code: z.string() }),
      handler: (req: { code: string }) => { throw new CallError(req.code as ErrCode, `raised ${req.code}`); },
    },
    {
      name: 'boom', acting: false, schema: z.strictObject({}),
      handler: async () => { await Promise.resolve(); throw new Error(BOOM_SECRET); },
    },
  ];
}

/** A minimal acting body for each stubbed acting call. */
export const ACTING_BODIES: Record<string, Record<string, unknown>> = {
  approve: { ask: 1 }, deny: { ask: 1 }, grants: {}, revoke: { grant: 1 },
};

export interface HarnessOpts {
  fleetUid?: number;
  dev?: boolean;
  /** Users the loader resolves (default afward → OWNER_UID, sam → SECOND_UID). */
  users?: Record<string, number>;
  /** Loader deps' fleetUid/dev (default: the server's). */
  loaderFleetUid?: number;
  loaderDev?: boolean;
  /** Extra overlay on top of the harness overlay. */
  overlay?: ConfigTreeSpec;
  /** The call table (default stubCalls(h.seen)). */
  calls?: (seen: Seen[]) => CallSpec<any, any>[];
  /** Replace the injected peerCred (default: returns h.peer, counting reads). */
  peerCred?: (socket: net.Socket) => PeerCred;
  /** Socket path (default <root>/run/fleetd.sock, a dir the server creates). */
  socketPath?: (root: string) => string;
  /** Do not call listen() (construction-only tests). */
  noListen?: boolean;
}

export interface Harness {
  root: string;
  socket: string;
  clock: FakeClock;
  store: Store;
  cfg: FleetConfig;
  server: SocketServer;
  seen: Seen[];
  /** The peer the injected peerCred reports for the next connection. */
  peer: PeerCred;
  /** How many times the injected peerCred ran. */
  peerReads: number;
  /** call() on this socket, with `peer` set first (default PEERS.owner). */
  call(name: string, body?: unknown, peer?: PeerCred): Promise<Reply>;
  /** attach and return the attachment id (asserting 200); defaults: chat, owner, cwd /, PROTOCOL. */
  attach(over?: Record<string, unknown>, peer?: PeerCred): Promise<string>;
  close(): Promise<void>;
}

const open: Harness[] = [];

/** Close every harness started since the last closeAll (use in afterEach/after). */
export async function closeAll(): Promise<void> {
  const hs = open.splice(0);
  for (const h of hs) await h.close();
}

let sessionSeq = 0;

export function harnessOverlay(root: string): ConfigTreeSpec {
  const work = join(root, 'work');
  return {
    accounts: {
      owner: basicJson('accounts/owner.json'),
      second: { ...basicJson('accounts/second.json'), unix_user: 'sam' },
    },
    policy: { poll_interval_ms: POLL_MS, attachment_expiry_polls: EXPIRY_POLLS },
    projects: {
      'local/afward/scratch': { account: 'owner', checkout: join(work, 'scratch') },
      'local/afward/scratch-two': { account: 'owner', checkout: join(work, 'scratch-two') },
      'github/o/nested': { account: 'second', checkout: join(work, 'scratch', 'vendor', 'nested') },
      'local/afward/none': { account: 'owner' },
      'local/afward/plain': { account: 'owner', checkout: join(work, 'plain') },   // no merge.json (G63's null)
    },
    // create_task refuses a project with no merge target (2026-11-06); the assignable ones get scratch's merge.json.
    merge: {
      'local/afward/scratch-two': basicJson('projects/local/afward/scratch.merge.json'),
      'github/o/nested': basicJson('projects/local/afward/scratch.merge.json'),
    },
  };
}

function mergeSpec(a: ConfigTreeSpec, b: ConfigTreeSpec = {}): ConfigTreeSpec {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    out[k] = prev && typeof prev === 'object' && v && typeof v === 'object' && !Array.isArray(v) ? { ...prev, ...v } : v;
  }
  return out as ConfigTreeSpec;
}

/** The config the harness loads, for a test that needs it without a server. */
export function loadHarnessConfig(root: string, opts: HarnessOpts = {}): FleetConfig {
  const configDir = copyBasic(join(root, 'config'), mergeSpec(harnessOverlay(root), opts.overlay));
  const fleetUid = opts.loaderFleetUid ?? opts.fleetUid ?? FLEET_UID;
  const dev = opts.loaderDev ?? opts.dev ?? false;
  return loadConfig(configDir, loadDeps({
    users: fakeUsers(opts.users ?? { afward: OWNER_UID, sam: SECOND_UID }), fleetUid, dev,
  }));
}

export function staticSource(cfg: FleetConfig): ConfigSource {
  return { current: () => cfg, on: () => {}, close: () => {} };
}

export async function startTestServer(opts: HarnessOpts = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'fleetd-sock-'));
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  let cfg: FleetConfig;
  try {
    cfg = loadHarnessConfig(root, opts);
  } catch (e) {
    store.close();
    removeTree(root);
    throw e;
  }
  const seen: Seen[] = [];
  const socket = opts.socketPath ? opts.socketPath(root) : join(root, 'run', 'fleetd.sock');
  let closed = false;
  const h = {
    root, socket, clock, store, cfg, seen, peer: PEERS.owner as PeerCred, peerReads: 0,
  } as Harness;
  const peerCred = opts.peerCred ?? ((_s: net.Socket): PeerCred => { h.peerReads++; return h.peer; });
  h.close = async () => {
    if (closed) return;
    closed = true;
    // A test may already have closed the server itself (and asserted on it); a second close's
    // error is not this cleanup's business.
    try { if (!opts.noListen) await h.server.close().catch(() => undefined); } finally {
      store.close();
      removeTree(root);
    }
  };
  try {
    h.server = new SocketServer({
      store, config: staticSource(cfg), clock, peerCred,
      fleetUid: opts.fleetUid ?? FLEET_UID, dev: opts.dev ?? false,
      calls: (opts.calls ?? stubCalls)(seen),
    });
    if (!opts.noListen) await h.server.listen(socket);
  } catch (e) {
    closed = true;
    store.close();
    removeTree(root);
    throw e;
  }
  open.push(h);
  h.call = (name, body = {}, peer = PEERS.owner) => {
    h.peer = peer;
    return call(socket, name, body);
  };
  h.attach = async (over = {}, peer = PEERS.owner) => {
    const body = { session_id: `sess-${++sessionSeq}`, cwd: '/', account: 'owner', protocol: PROTOCOL, ...over };
    const r = await h.call('attach', body, peer);
    if (r.status !== 200 || r.json?.ok !== true || typeof r.json?.data?.attachment !== 'string') {
      throw new Error(`attach failed: ${r.status} ${r.text}`);
    }
    return r.json.data.attachment as string;
  };
  return h;
}

/** A fresh session id. */
export function newSessionId(): string {
  return `sess-${++sessionSeq}`;
}
