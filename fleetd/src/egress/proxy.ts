// The CONNECT egress proxy on a Unix socket, one per sandbox (STEP-2-PLAN §2.5, §3 "3a", §6 G48;
// DESIGN §4 Bootstrap "Egress", §6 Sandboxes, D-P6). Its rules (socket and dir checks, one request
// per connection, statuses, keys, the header limits, close) are pinned in the header of
// test/egress/proxy.test.ts; the allowlist's in test/egress/allowlist.test.ts.
//
// Security notes:
// - Only the request line is read; every header (Host included) is ignored and never forwarded.
// - The allowlist decides before any DNS: a refused target is never resolved. An allowed name is
//   resolved once, by its normalized form; if any answer is blocked nothing is dialed, and only a
//   vetted address (an IP literal) is dialed, so the dial cannot re-resolve.
// - The head read is bounded in bytes (a buffer grown as bytes arrive, never past maxHeaderBytes).
//   One clock timer runs from accept until the 200 or the answer, so neither a trickling client
//   nor a resolver or dial that never answers can hold a connection; trickled bytes do not extend
//   it. After the head the connection is paused and its data listener gone, so nothing past the
//   head is ever parsed: it is tunnel bytes or unread.
// - At most maxPending slots per sandbox: a connection holds one from accept until its 200 or
//   answer, and past that while its resolve still runs (a lookup cannot be cancelled, so slow DNS
//   cannot queue unbounded lookups on libuv's threadpool). At most maxLive client connections per
//   sandbox, tunnels included. Past either, a connection is answered 503 at accept, unread.
// - A refusal logs the target's normalized key only; a malformed request logs "(malformed)" with
//   host '' and port 0, and a plain proxy request's userinfo, path and headers are never kept. At
//   most MAX_REFUSED_KEYS keys are kept per sandbox; past that one "(overflow)" key, then none.
// - A tunnel never terminates TLS and has no idle timeout; either side closing ends both.

import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import {
  MALFORMED_KEY, isBlockedAddress, parseAllow, parseAuthority, type Allowlist, type RefusalReason,
} from './allowlist.ts';

export interface Refusal {
  /** The id given to open(). */
  sandbox: string;
  /** Normalized as allowlist.ts does; '' when the request names no target. */
  host: string;
  /** 0 when the request names no target. */
  port: number;
  reason: RefusalReason;
  /** The dedupe key. */
  key: string;
  /** clock.now() when refused. */
  at: number;
}

export interface EgressDeps {
  /** paths.egressRun (`<state>/proxy`, outside every sandbox mask); sockets go in <runDir>/egress/. */
  runDir: string;
  /** Default: dns.lookup(host, { all: true }). */
  resolve?: (host: string) => Promise<string[]>;
  /** Default: net.connect({ host: address, port }). Always given an IP literal. */
  dial?: (address: string, port: number) => net.Socket;
  log: (r: Refusal) => void;
  clock: Clock;
  headerTimeoutMs?: number;
  maxHeaderBytes?: number;
  /** The owner the egress dir must have; default process.getuid(). */
  uid?: number;
  /** Connections per sandbox not yet tunnelled or answered; default MAX_PENDING. */
  maxPending?: number;
  /** Client connections per sandbox, tunnels included; default MAX_LIVE. */
  maxLive?: number;
  /** Test seam: called once per accepted connection, after its header timer is armed. */
  onAccept?: (sandbox: string) => void;
}

export interface EgressBox { socket: string; close(): Promise<string[]> }

/** A connection must be tunnelled (200) or answered within this long of being accepted. */
export const HEADER_TIMEOUT_MS = 10_000;
/** Connections per sandbox between accept and their 200 or answer; past it, 503 at accept. */
export const MAX_PENDING = 256;
/** Client connections per sandbox, established tunnels included; past it, 503 at accept. */
export const MAX_LIVE = 1024;
/** Refused keys kept (and logged) per sandbox; past it one OVERFLOW_KEY, then nothing new. */
export const MAX_REFUSED_KEYS = 1024;
export const OVERFLOW_KEY = '(overflow)';
/** The request head, through its CRLFCRLF, may be at most this many bytes. */
export const MAX_HEADER_BYTES = 16_384;
/** sun_path holds 108 bytes, one of them the terminating NUL. */
export const SUN_PATH_MAX = 107;
/** How long the probe of a live socket at our path may stay open after hanging up. */
const PROBE_LINGER_MS = 5_000;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NOT_CONNECT_KEY = '(not-connect)';
const CRLFCRLF = Buffer.from('\r\n\r\n', 'latin1');
// method SP request-target SP HTTP-version: the method a token, the target printable ASCII.
const REQUEST_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+) ([\x21-\x7e]+) HTTP\/1\.[01]$/;
const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request', 403: 'Forbidden', 431: 'Request Header Fields Too Large', 502: 'Bad Gateway',
  503: 'Service Unavailable',
};
/** The head buffer's first size; it doubles as needed up to maxHeaderBytes. */
const HEAD_START_BYTES = 1024;

/** A client connection: its timer until the 200 or answer, and the pending slot it holds. */
interface Conn {
  sock: net.Socket;
  timer: TimerHandle | undefined;
  /** Holds a pending slot. */
  pending: boolean;
  /** Tunnelled, answered or gone. */
  settled: boolean;
  /** Its resolve has not settled yet. */
  resolving: boolean;
}

interface Box {
  id: string;
  allow: Allowlist;
  server: net.Server;
  socket: string;
  ino: number;
  /** Every live socket of this sandbox: clients and their upstreams. */
  sockets: Set<net.Socket>;
  /** Refused keys in first-refusal order, at most MAX_REFUSED_KEYS plus OVERFLOW_KEY. */
  refused: string[];
  seen: Set<string>;
  overflowed: boolean;
  /** Pending slots held (by connections, or by resolves that outlived theirs). */
  pending: number;
  /** Client connections open, tunnels included. */
  live: number;
  closing?: Promise<string[]>;
}

const defaultResolve = async (host: string): Promise<string[]> =>
  (await dns.promises.lookup(host, { all: true, order: 'verbatim' })).map((a) => a.address);

const defaultDial = (address: string, port: number): net.Socket => net.connect({ host: address, port });

export class EgressProxy {
  readonly #runDir: string;
  readonly #resolve: (host: string) => Promise<string[]>;
  readonly #dial: (address: string, port: number) => net.Socket;
  readonly #log: (r: Refusal) => void;
  readonly #clock: Clock;
  readonly #headerTimeoutMs: number;
  readonly #maxHeaderBytes: number;
  readonly #uid: number;
  readonly #maxPending: number;
  readonly #maxLive: number;
  readonly #onAccept: ((sandbox: string) => void) | undefined;
  /** Live sandboxes by id; null while an open() is in progress. */
  readonly #boxes = new Map<string, Box | null>();

  constructor(d: EgressDeps) {
    this.#runDir = d.runDir;
    this.#resolve = d.resolve ?? defaultResolve;
    this.#dial = d.dial ?? defaultDial;
    this.#log = d.log;
    this.#clock = d.clock;
    this.#headerTimeoutMs = d.headerTimeoutMs ?? HEADER_TIMEOUT_MS;
    this.#maxHeaderBytes = d.maxHeaderBytes ?? MAX_HEADER_BYTES;
    // No getuid (not POSIX): no dir can match, so open() fails closed.
    this.#uid = d.uid ?? process.getuid?.() ?? -1;
    this.#maxPending = d.maxPending ?? MAX_PENDING;
    this.#maxLive = d.maxLive ?? MAX_LIVE;
    this.#onAccept = d.onAccept;
  }

  /** Listen on <runDir>/egress/<id>.sock for the sandbox `id`, allowing `allow` ("host" or "host:port"). */
  async open(id: string, allow: string[]): Promise<EgressBox> {
    // Everything that can be checked without the filesystem is, first.
    if (typeof id !== 'string' || !ID.test(id)) throw new Error(`egress: bad sandbox id ${JSON.stringify(id)}`);
    const list = parseAllow(allow);
    const dir = path.join(this.#runDir, 'egress');
    const socket = path.join(dir, `${id}.sock`);
    if (Buffer.byteLength(socket) > SUN_PATH_MAX) {
      throw new Error(`egress: socket path ${socket} is over the ${SUN_PATH_MAX}-byte sun_path limit`);
    }
    if (this.#boxes.has(id)) throw new Error(`egress: sandbox ${id} already has a proxy`);
    this.#boxes.set(id, null);
    try {
      ensureEgressDir(dir, this.#uid);
      await clearStaleSocket(socket, this.#clock);
      const box = await this.#listen(id, list, socket);
      this.#boxes.set(id, box);
      return { socket, close: () => this.#close(box) };
    } catch (error) {
      this.#boxes.delete(id);
      throw error;
    }
  }

  async #listen(id: string, allow: Allowlist, socket: string): Promise<Box> {
    const server = net.createServer();
    const box: Box = {
      id, allow, server, socket, ino: 0, sockets: new Set(), refused: [], seen: new Set(), overflowed: false, pending: 0, live: 0,
    };
    server.on('connection', (sock) => this.#accept(box, sock));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => log('warn', 'egress: listener error', { sandbox: id, error }));
    try {
      box.ino = fs.lstatSync(socket).ino;
    } catch (error) {
      await this.#close(box);
      throw error;
    }
    return box;
  }

  /** Stop listening, destroy every connection, unlink the socket; the refused keys, the same on every call. */
  #close(box: Box): Promise<string[]> {
    box.closing ??= (async () => {
      const closed = new Promise<void>((resolve) => box.server.close(() => resolve()));
      for (const s of box.sockets) s.destroy();
      await closed;
      try {
        const st = fs.lstatSync(box.socket);
        // Only the socket this proxy bound (libuv usually unlinks it on close already).
        if (st.isSocket() && st.ino === box.ino) fs.unlinkSync(box.socket);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log('warn', 'egress: cannot unlink the socket', { sandbox: box.id, error: e });
      }
      if (this.#boxes.get(box.id) === box) this.#boxes.delete(box.id);
      return [...box.refused];
    })();
    return box.closing;
  }

  // ---- one connection ----------------------------------------------------------------------------

  #accept(box: Box, sock: net.Socket): void {
    sock.on('error', () => undefined);
    if (box.closing) {
      sock.destroy();
      return;
    }
    box.sockets.add(sock);
    sock.once('close', () => box.sockets.delete(sock));
    if (box.pending >= this.#maxPending || box.live >= this.#maxLive) {
      answer(sock, 503);
      return;
    }
    box.live++;
    sock.once('close', () => { box.live--; });
    box.pending++;
    const conn: Conn = { sock, timer: undefined, pending: true, settled: false, resolving: false };
    conn.timer = this.#clock.setTimeout(() => {
      conn.timer = undefined;
      sock.destroy();
    }, this.#headerTimeoutMs);
    sock.once('close', () => this.#settle(box, conn));

    const max = this.#maxHeaderBytes;
    let head = Buffer.alloc(0);
    let len = 0;
    const onData = (chunk: Buffer): void => {
      const take = Math.min(max - len, chunk.length);
      if (len + take > head.length) {
        const grown = Buffer.alloc(Math.min(max, Math.max(len + take, head.length * 2, HEAD_START_BYTES)));
        head.copy(grown, 0, 0, len);
        head = grown;
      }
      chunk.copy(head, len, 0, take);
      const from = Math.max(0, len - 3);
      len += take;
      const end = head.subarray(0, len).indexOf(CRLFCRLF, from);
      if (end < 0 && len < max) return;
      // The head is complete or over the limit: stop reading, whatever follows stays unread.
      sock.off('data', onData);
      sock.pause();
      if (end < 0) {
        this.#refuse(box, conn, 431, 'malformed', MALFORMED_KEY);
        return;
      }
      const rest = Buffer.concat([head.subarray(end + 4, len), chunk.subarray(take)]);
      void this.#request(box, conn, head.subarray(0, end), rest).catch((error: unknown) => {
        log('error', 'egress: request failed', { sandbox: box.id, error });
        sock.destroy();
      });
    };
    sock.on('data', onData);
    this.#onAccept?.(box.id);
  }

  /** The connection is tunnelled, answered or gone: stop its timer and free its slot (see #release). */
  #settle(box: Box, conn: Conn): void {
    if (conn.timer !== undefined) this.#clock.clearTimeout(conn.timer);
    conn.timer = undefined;
    conn.settled = true;
    this.#release(box, conn);
  }

  /** The slot is freed once the connection is settled and its resolve (if any) has settled too. */
  #release(box: Box, conn: Conn): void {
    if (conn.pending && conn.settled && !conn.resolving) {
      conn.pending = false;
      box.pending--;
    }
  }

  #answer(box: Box, conn: Conn, status: number): void {
    this.#settle(box, conn);
    answer(conn.sock, status);
  }

  /** `head` is the request head without its CRLFCRLF; `rest` the bytes after it. */
  async #request(box: Box, conn: Conn, head: Buffer, rest: Buffer): Promise<void> {
    const eol = head.indexOf('\r\n');
    const m = REQUEST_LINE.exec((eol < 0 ? head : head.subarray(0, eol)).toString('latin1'));
    if (!m) {
      this.#refuse(box, conn, 400, 'malformed', MALFORMED_KEY);
      return;
    }
    const method = m[1]!;
    const target = m[2]!;
    if (method !== 'CONNECT') {
      const a = absoluteUriAuthority(target);
      this.#refuse(box, conn, 403, 'not-connect', a?.key ?? NOT_CONNECT_KEY, a?.host ?? '', a?.port ?? 0);
      return;
    }
    const v = box.allow.check(target);
    if (!v.ok) {
      const { host, port } = splitKey(v.key);
      this.#refuse(box, conn, v.reason === 'malformed' ? 400 : 403, v.reason, v.key, host, port);
      return;
    }

    let answers: string[];
    conn.resolving = true;
    try {
      answers = await this.#resolve(v.host);
    } catch {
      conn.resolving = false;
      this.#answer(box, conn, 502);
      return;
    } finally {
      // A lookup outlives a timed-out connection: its slot is held until the lookup settles.
      conn.resolving = false;
      this.#release(box, conn);
    }
    // The timer or close() may have ended the connection while the resolver ran.
    if (conn.sock.destroyed || box.closing) {
      conn.sock.destroy();
      return;
    }
    if (!Array.isArray(answers) || answers.length === 0) {
      this.#answer(box, conn, 502);
      return;
    }
    // Any blocked answer refuses the name: a rebinding resolver may mix a public and a private one.
    if (answers.some((a) => isBlockedAddress(a))) {
      this.#refuse(box, conn, 403, 'blocked-address', v.key, v.host, v.port);
      return;
    }
    this.#tunnel(box, conn, [...answers], v.port, rest);
  }

  /** Dial the vetted answers in order until one connects (502 when none does), then splice. */
  #tunnel(box: Box, conn: Conn, answers: string[], port: number, rest: Buffer): void {
    const { sock } = conn;
    let up: net.Socket | undefined;
    let connected = false;
    sock.once('close', (hadError) => {
      if (up === undefined) return;
      if (connected && !hadError) finish(up);
      else up.destroy();
    });
    const attempt = (i: number): void => {
      if (sock.destroyed || box.closing) return;
      if (i >= answers.length) {
        this.#answer(box, conn, 502);
        return;
      }
      let next: net.Socket;
      try {
        next = this.#dial(answers[i]!, port);
      } catch {
        attempt(i + 1);
        return;
      }
      up = next;
      box.sockets.add(next);
      next.on('error', () => undefined);
      // A failure before connect moves to the next answer; destroy() alone emits no error.
      const early = (): void => {
        next.destroy();
        attempt(i + 1);
      };
      next.once('error', early);
      next.once('close', (hadError) => {
        box.sockets.delete(next);
        if (connected && up === next) {
          if (hadError) sock.destroy();
          else finish(sock);
        }
      });
      next.once('connect', () => {
        next.off('error', early);
        if (sock.destroyed || box.closing) {
          next.destroy();
          return;
        }
        connected = true;
        this.#settle(box, conn);
        // The 200 goes first, then the bytes that came with the head, then the pipes.
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) next.write(rest);
        sock.pipe(next);
        next.pipe(sock);
      });
    };
    attempt(0);
  }

  /** Record the refusal (once per key, bounded), answer `status` and close. */
  #refuse(box: Box, conn: Conn, status: number, reason: RefusalReason, key: string, host = '', port = 0): void {
    this.#record(box, reason, key, host, port);
    this.#answer(box, conn, status);
  }

  #record(box: Box, reason: RefusalReason, key: string, host: string, port: number): void {
    if (box.seen.has(key)) return;
    let r: Refusal = { sandbox: box.id, host, port, reason, key, at: this.#clock.now() };
    if (box.refused.length >= MAX_REFUSED_KEYS) {
      // Unique targets must not grow the log without bound: one marker, then silence.
      if (box.overflowed) return;
      box.overflowed = true;
      r = { ...r, host: '', port: 0, key: OVERFLOW_KEY };
    } else {
      box.seen.add(key);
    }
    box.refused.push(r.key);
    try {
      this.#log(r);
    } catch (error) {
      log('warn', 'egress: the refusal log failed', { sandbox: box.id, error });
    }
  }
}

/** Answer a bare status and close once it is flushed. */
function answer(sock: net.Socket, status: number): void {
  if (sock.destroyed) return;
  sock.write(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  finish(sock);
}

/** End the socket and destroy it once its writes are flushed (a peer that never closes cannot hold it). */
function finish(s: net.Socket): void {
  if (s.destroyed) return;
  s.end();
  if (s.writableFinished) s.destroy();
  else s.once('finish', () => s.destroy());
}

/** "host:port" (an IPv6 host bracketed) to its parts; a key with no port is a placeholder: '' and 0. */
function splitKey(key: string): { host: string; port: number } {
  const i = key.lastIndexOf(':');
  if (i < 0) return { host: '', port: 0 };
  return { host: key.slice(0, i), port: Number(key.slice(i + 1)) };
}

/** The authority of an http:// or https:// absolute URI, userinfo dropped, default port filled; else null. */
function absoluteUriAuthority(target: string): ReturnType<typeof parseAuthority> {
  const m = /^(https?):\/\/([^/?#]*)/i.exec(target);
  if (!m) return null;
  const auth = m[2]!;
  return parseAuthority(auth.slice(auth.lastIndexOf('@') + 1), m[1]!.toLowerCase() === 'https' ? 443 : 80);
}

/** Create the egress dir 0700 if missing; refuse one that is not ours alone (lstat, never followed). */
function ensureEgressDir(dir: string, uid: number): void {
  if (lstatOrNull(dir) === null) {
    const first = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode is cut by the umask; set 0700 on the dir only when this call created it.
    if (first !== undefined) fs.chmodSync(dir, 0o700);
  }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) throw new Error(`egress: ${dir} is a symlink; refusing it`);
  if (!st.isDirectory()) throw new Error(`egress: ${dir} is not a directory`);
  if (st.uid !== uid) throw new Error(`egress: ${dir} is owned by uid ${st.uid}, not ${uid}`);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`egress: ${dir} has mode ${(st.mode & 0o777).toString(8)}, wider than 700; leaving it`);
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Unlink a socket at the path whose listener died; a live socket or anything else rejects, left alone. */
async function clearStaleSocket(socket: string, clock: Clock): Promise<void> {
  const st = lstatOrNull(socket);
  if (st === null) return;
  if (!st.isSocket()) throw new Error(`egress: ${socket} exists and is not a socket; leaving it`);
  const code = await new Promise<string>((resolve) => {
    const probe = net.connect(socket);
    probe.on('error', () => undefined);
    probe.once('connect', () => {
      // A polite hang-up: destroying at once could make the live owner's first write fail (EPIPE)
      // and take it down. Read and drop what it sends; give up on it after a while.
      probe.resume();
      probe.end();
      const t = clock.setTimeout(() => probe.destroy(), PROBE_LINGER_MS);
      probe.once('close', () => clock.clearTimeout(t));
      resolve('live');
    });
    probe.once('error', (e: NodeJS.ErrnoException) => {
      probe.destroy();
      resolve(e.code ?? 'error');
    });
  });
  if (code === 'ENOENT') return;
  if (code !== 'ECONNREFUSED') throw new Error(`egress: ${socket} is in use (${code}); leaving it`);
  const again = lstatOrNull(socket);
  if (again !== null && again.isSocket() && again.ino === st.ino) fs.unlinkSync(socket);
}
