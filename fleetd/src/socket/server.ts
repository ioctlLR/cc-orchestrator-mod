// The socket server (STEP-1-PLAN §2.6, §3 6b; DESIGN §2b Service, §11 channel 1; G7, G9, G10).
// Its rules (seams, check order, listen/close, peer credentials, handler ctx) are pinned in the
// header of test/socket/server.test.ts; the wire rules in protocol.test.ts.
//
// Security notes:
// - Peer credentials are read once per connection, at 'connection', and kept in a WeakMap keyed
//   by the socket. A connection whose credentials cannot be read is destroyed before any request.
// - The acting account always comes from the peer's uid (authorizePeer), never from a body or an
//   attachment's claimed account.
// - An attachment id is not a bearer token: the envelope accepts it only from the uid that
//   attached it, and answers any other uid exactly as for an unknown id (410).
// - The body cap is enforced while the body streams: past it nothing more is buffered, the client
//   is answered 413 and the connection is destroyed once that answer is flushed. A 404 is
//   answered the same way, without reading the body at all.
// - Idle connections close after IDLE_TIMEOUT_MS; at most MAX_CONNECTIONS are open.
// - An error that is not a CallError is logged and answered as a bare 500: its text can carry a
//   path or a key.

import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import type { ZodType } from 'zod';

import type { ConfigSource } from '../config/types.ts';
import type { Store } from '../store/store.ts';
import type { AttachmentRow } from '../store/attachments.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import {
  ACTING_CALLS, CallError, LATER_CALLS, MAX_BODY_BYTES, STATUS, authorizePeer, isActingCall,
  type BuiltinSpec, type CallSpec, type ErrCode, type ErrExtra, type HandlerCtx, type PeerCred,
} from './protocol.ts';
import { attachCall } from './handlers/attach.ts';
import { detachCall } from './handlers/detach.ts';
import { pollWakesCall } from './handlers/wakes.ts';

export interface ServerDeps {
  store: Store;
  /** Read with current() per request, so a reload takes effect without a restart. */
  config: ConfigSource;
  clock: Clock;
  /** Production: peerCred from ./peer.ts. */
  peerCred: (socket: net.Socket) => PeerCred;
  fleetUid: number;
  dev: boolean;
  /** Every call but attach, detach, poll_wakes and LATER_CALLS. */
  calls: CallSpec<any, any>[];
  /** Connection limits; the defaults are production's (tests shorten them). */
  limits?: { idleTimeoutMs?: number; maxConnections?: number };
}

/** A connection idle this long (no byte, or between requests past keep-alive) is closed. */
export const IDLE_TIMEOUT_MS = 30_000;
/** Connections past this many are refused at accept. */
export const MAX_CONNECTIONS = 256;
/** The sweeper's fallback interval when the config cannot be read, and its floor. */
const SWEEP_FALLBACK_MS = 5_000;
const SWEEP_MIN_MS = 50;

interface Route {
  name: string;
  acting: boolean;
  envelope: boolean;
  later?: number;
  precheck?: (body: Readonly<Record<string, unknown>>) => void;
  schema?: ZodType<unknown>;
  handler?: (req: unknown, ctx: HandlerCtx) => unknown;
}

const ROUTE = /^\/v1\/([^/?#]+)$/;
const CALL_NAME = /^[a-z][a-z0-9_]*$/;
const MAX_MESSAGE = 300;

/** One line, bounded: the band shows it as is. */
function oneLine(s: string): string {
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return t.length > MAX_MESSAGE ? `${t.slice(0, MAX_MESSAGE - 1)}…` : (t || 'error');
}

function schemaMessage(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.length ? i.path.map(String).join('.') : 'body'}: ${i.message}`).join('; ');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class SocketServer {
  readonly #deps: ServerDeps;
  readonly #routes = new Map<string, Route>();
  readonly #peers = new WeakMap<net.Socket, PeerCred>();
  readonly #http: http.Server;
  #socketPath: string | undefined;
  #socketIno: number | undefined;
  #sweeper: TimerHandle | undefined;
  #state: 'new' | 'listening' | 'closed' = 'new';

  constructor(deps: ServerDeps) {
    this.#deps = deps;
    const builtins: BuiltinSpec<any, any>[] = [attachCall(deps), detachCall(deps), pollWakesCall(deps)];
    const reserved = new Set<string>([...builtins.map((b) => b.name), ...Object.keys(LATER_CALLS)]);
    for (const b of builtins) {
      this.#routes.set(b.name, {
        name: b.name, acting: b.acting, envelope: b.envelope, precheck: b.precheck, schema: b.schema,
        handler: b.handler as Route['handler'],
      });
    }
    for (const [name, step] of Object.entries(LATER_CALLS)) {
      this.#routes.set(name, { name, acting: isActingCall(name), envelope: true, later: step });
    }
    for (const c of deps.calls) {
      if (typeof c.name !== 'string' || !CALL_NAME.test(c.name)) throw new Error(`socket call table: bad call name ${JSON.stringify(c.name)}`);
      if (reserved.has(c.name)) throw new Error(`socket call table: ${c.name} is built in or registered for a later step`);
      if (this.#routes.has(c.name)) throw new Error(`socket call table: ${c.name} is registered twice`);
      if (typeof c.acting !== 'boolean') throw new Error(`socket call table: ${c.name} has no acting flag`);
      if ((ACTING_CALLS as readonly string[]).includes(c.name) && !c.acting) {
        throw new Error(`socket call table: ${c.name} is an acting call (DESIGN §2b) and must be registered acting: true`);
      }
      if (typeof c.handler !== 'function' || !c.schema) throw new Error(`socket call table: ${c.name} needs a schema and a handler`);
      this.#routes.set(c.name, {
        name: c.name, acting: c.acting, envelope: true, schema: c.schema as ZodType<unknown>,
        handler: c.handler as Route['handler'],
      });
    }

    this.#http = http.createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (req, res) => {
      this.#onRequest(req, res).catch((error: unknown) => {
        log('error', 'socket: request failed', { error });
        this.#fail(res, 'internal', 'internal error');
      });
    });
    this.#http.timeout = deps.limits?.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.#http.maxConnections = deps.limits?.maxConnections ?? MAX_CONNECTIONS;
    this.#http.on('connection', (socket: net.Socket) => {
      try {
        const peer = deps.peerCred(socket);
        this.#peers.set(socket, { pid: peer.pid, uid: peer.uid, gid: peer.gid });
      } catch (error) {
        log('warn', 'socket: cannot read peer credentials; dropping the connection', { error });
        socket.destroy();
      }
    });
    this.#http.on('clientError', (_err, socket) => { socket.destroy(); });
  }

  /** Create the socket dir if missing (0750), replace a stale socket, bind under a umask holding
   * 0o117, chmod the socket 0660, and start the liveness sweeper. */
  async listen(socketPath: string): Promise<void> {
    if (this.#state !== 'new') throw new Error(`socket server: listen() after ${this.#state}`);
    const prevUmask = process.umask();
    try {
      makeSocketDir(path.dirname(socketPath));
      removeStaleSocket(socketPath);
      let onError!: (e: Error) => void;
      let onListening!: () => void;
      const bound = new Promise<void>((resolve, reject) => {
        onError = (e: Error): void => { this.#http.off('listening', onListening); reject(e); };
        onListening = (): void => { this.#http.off('error', onError); resolve(); };
      });
      this.#http.once('error', onError);
      this.#http.once('listening', onListening);
      // Never wider than 0o117 at any moment, and the previous bits kept.
      process.umask(prevUmask | 0o117);
      try {
        this.#http.listen(socketPath); // a Unix-path bind happens inside this call
      } catch (error) {
        this.#http.off('error', onError);
        this.#http.off('listening', onListening);
        throw error;
      } finally {
        process.umask(prevUmask);
      }
      await bound;
    } finally {
      process.umask(prevUmask);
    }
    this.#state = 'listening';
    this.#socketPath = socketPath;
    try {
      fs.chmodSync(socketPath, 0o660);
      this.#socketIno = fs.lstatSync(socketPath).ino;
      this.#armSweeper();
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  /** Stop accepting, end open connections, clear the sweeper and unlink the socket. */
  async close(): Promise<void> {
    if (this.#sweeper !== undefined) {
      this.#deps.clock.clearTimeout(this.#sweeper);
      this.#sweeper = undefined;
    }
    const was = this.#state;
    this.#state = 'closed';
    if (was !== 'listening') return;
    await new Promise<void>((resolve) => {
      this.#http.close(() => resolve());
      this.#http.closeAllConnections();
    });
    const p = this.#socketPath;
    if (p !== undefined) {
      try {
        const st = fs.lstatSync(p);
        // Only the socket this server bound: never another daemon's, never a file put there since.
        if (st.isSocket() && st.ino === this.#socketIno) fs.unlinkSync(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'socket: cannot unlink the socket', { error: e });
      }
    }
  }

  /** The next sweep, at the current config's poll_interval_ms (a reload takes effect at the next tick). */
  #armSweeper(): void {
    let ms = SWEEP_FALLBACK_MS;
    try {
      const v = this.#deps.config.current().policy.poll_interval_ms;
      if (typeof v === 'number' && Number.isFinite(v)) ms = Math.max(SWEEP_MIN_MS, v);
    } catch (error) {
      log('error', 'socket: cannot read poll_interval_ms for the sweeper', { error });
    }
    this.#sweeper = this.#deps.clock.setTimeout(() => {
      this.#sweeper = undefined;
      this.#sweep();
      if (this.#state === 'listening') this.#armSweeper();
    }, ms);
  }

  #sweep(): void {
    try {
      const { policy } = this.#deps.config.current();
      const ids = this.#deps.store.attachments.expire(this.#deps.clock.now(), policy.attachment_expiry_polls * policy.poll_interval_ms);
      if (ids.length) log('info', 'attachments expired', { count: ids.length });
    } catch (error) {
      log('error', 'socket: attachment sweep failed', { error });
    }
  }

  async #onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    req.on('error', () => undefined);
    const peer = this.#peers.get(req.socket);
    if (!peer) { req.socket.destroy(); return; }

    // 1. method and path; 2. the call.
    const m = req.method === 'POST' ? ROUTE.exec(req.url ?? '') : null;
    const route = m ? this.#routes.get(m[1]!) : undefined;
    if (!route) {
      // Answered without reading the body, and the connection closed: a 404 never drains.
      req.pause();
      this.#fail(res, 'not_found', m ? 'no such call' : 'not found: calls are POST /v1/<call>', {}, true);
      return;
    }

    // 3. the body, capped while it streams.
    const raw = await readCapped(req, () => {
      this.#fail(res, 'too_large', `the body is over ${MAX_BODY_BYTES} bytes`, {}, true);
    });
    if (raw === null) return;

    // 4. a JSON object.
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { body = undefined; }
    if (!isPlainObject(body)) { this.#fail(res, 'bad_request', 'the body must be a JSON object'); return; }

    const cfg = this.#deps.config.current();
    const auth = authorizePeer(peer, cfg.accounts.values(), this.#deps.fleetUid, this.#deps.dev);
    const ctx: HandlerCtx = { peer: { ...peer }, ...(auth.ok ? { actingAccount: auth.account } : {}) };

    // 5. the peer allowlist, acting calls only.
    if (route.acting && !auth.ok) {
      this.#fail(res, 'forbidden_peer', auth.reason === 'fleet-uid'
        ? "fleetd's own uid may not make this call" : 'this uid is not an account of this fleet', { reason: auth.reason });
      return;
    }

    try {
      // 6. the envelope (attach: its protocol).
      if (route.envelope) {
        const a = liveAttachment(this.#deps.store, body.attachment, peer.uid);
        if (!a) throw new CallError('reattach', 'no live attachment: attach again');
        ctx.attachment = a;
      }
      route.precheck?.(body);

      // 7. a call for a later step.
      if (route.later !== undefined) throw new CallError('not_implemented', `${route.name} is not implemented yet (build step ${route.later})`);

      // 8. the schema, on the body without the envelope.
      const { attachment: _envelope, ...rest } = body;
      const parsed = route.schema!.safeParse(rest);
      if (!parsed.success) throw new CallError('bad_request', schemaMessage(parsed.error.issues));

      // 9. the handler.
      const data = await route.handler!(parsed.data, ctx);
      this.#send(res, 200, { ok: true, data: data ?? null });
    } catch (error) {
      if (error instanceof CallError && Object.hasOwn(STATUS, error.code)) {
        this.#fail(res, error.code, error.message, error.extra);
      } else {
        log('error', 'socket: call failed', { call: route.name, error });
        this.#fail(res, 'internal', 'internal error');
      }
    }
  }

  /** Answer an error; with `close`, answer with `connection: close` and destroy the connection once flushed. */
  #fail(res: http.ServerResponse, code: ErrCode, message: string, extra: ErrExtra = {}, close = false): void {
    const error: Record<string, unknown> = { code, message: oneLine(message) };
    if (typeof extra.server_protocol === 'number') error.server_protocol = extra.server_protocol;
    if (extra.reason === 'fleet-uid' || extra.reason === 'not-an-account') error.reason = extra.reason;
    this.#send(res, STATUS[code], { ok: false, error }, close);
  }

  #send(res: http.ServerResponse, status: number, value: unknown, close = false): void {
    const sock = res.req.socket;
    if (res.headersSent || res.destroyed) {
      if (close) sock.destroy();
      return;
    }
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch (error) {
      log('error', 'socket: answer is not serializable', { error });
      status = 500;
      text = JSON.stringify({ ok: false, error: { code: 'internal', message: 'internal error' } });
    }
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)),
      ...(close ? { connection: 'close' } : {}),
    });
    if (close) {
      res.once('close', () => { sock.destroy(); }); // if the flush never completes
      res.end(text, () => { sock.destroy(); });
    } else {
      res.end(text);
    }
  }
}

/**
 * The envelope's attachment when it names a live one that the same uid attached; undefined
 * otherwise. An attachment id is not a bearer token: another uid presenting it is told only to
 * reattach, as for an unknown id, so it learns nothing about whether the id exists.
 */
function liveAttachment(store: Store, id: unknown, uid: number): AttachmentRow | undefined {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return undefined;
  const row = store.attachments.get(id);
  return row && row.peer_uid === uid && row.detached_at === null && row.expired_at === null ? row : undefined;
}

/**
 * The request body, or null once it is over MAX_BODY_BYTES (by its content-length or while it
 * streams): then nothing more is buffered or read, and `tooLarge` answers (and closes) at once.
 */
function readCapped(req: http.IncomingMessage, tooLarge: () => void): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const parts: Buffer[] = [];
    let size = 0;
    function over(): void {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.pause();
      tooLarge();
      resolve(null);
    }
    function onData(chunk: Buffer): void {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { over(); return; }
      parts.push(chunk);
    }
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) { over(); return; }
    req.on('data', onData);
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(parts, size)); } });
    req.on('close', () => { if (!settled) { settled = true; resolve(null); } });
  });
}

/**
 * Create the socket dir 0750 whatever the umask, chmodding only the levels this call created; an
 * existing dir keeps its mode (with a warning when it is wider than 0750). As main.ts's socket
 * component did.
 */
function makeSocketDir(dir: string): void {
  const first = fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  if (first === undefined) {
    const m = fs.statSync(dir).mode & 0o777;
    if (m & ~0o750) log('warn', 'socket dir is wider than 0750', { dir, mode: m.toString(8) });
    return;
  }
  const created: string[] = [];
  for (let d = dir; ; d = path.dirname(d)) {
    created.push(d);
    if (d === first || d === path.dirname(d)) break;
  }
  for (const d of created.reverse()) fs.chmodSync(d, 0o750);
}

/** Unlink a stale socket at the path; anything else there is refused and left alone. */
function removeStaleSocket(socket: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(socket);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (!st.isSocket()) throw new Error(`${socket} exists and is not a socket; not removing it`);
  fs.unlinkSync(socket);
}
