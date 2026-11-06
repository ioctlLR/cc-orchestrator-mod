// The uplink (STEP-5-PLAN §3; DESIGN §11 channel 4): one outbound WebSocket from fleetd to the Worker's Durable
// Object, so the LAN takes no inbound connection. `<url>/uplink`, https → wss (http only to a loopback host, for
// tests and a local `wrangler dev`). The key goes in an `Authorization: Bearer` header on the upgrade (Node 22's
// WebSocket takes undici's `{ headers }` init). Reconnects with backoff (1 s doubling to 60 s, ±20% jitter, reset
// by a connection that lasted 60 s); sends `{ type: 'ping' }` every 30 s. Each incoming text frame is one call for
// the dispatcher; its reply goes back on the same socket. A frame of another type (`pong`) is ignored.
//
// Settings: `<configDir>/worker.json` { "url": "https://<worker>.workers.dev" } and `<configDir>/uplink.key` (mode 600,
// one line of printable ASCII, the Worker's UPLINK_KEY secret). No worker.json: the uplink is off. They are not in
// config.example/, whose test requires every file there to be read by the config loader (this reads them at start).
// The account's `google_sub` (accounts/<a>.json, the `sub` of the person's Google sign-in) maps calls and pushes;
// config.example's accounts carry none (G455's test pins owner.json's keys), so an example fleet has no uplink account.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { readRouterKey } from '../router/router-key.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';

export const PING_MS = 30_000;
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
const STABLE_MS = 60_000;
const MAX_FRAME = 1024 * 1024;

const WorkerSchema = z.strictObject({ url: z.url() });

/** worker.json and uplink.key; undefined when worker.json is absent (the uplink is off); throws a readable error when either is bad. */
// shortcut: read once at start (no hot reload like the watched config); a change needs a fleetd restart.
export function readUplinkConfig(configDir: string): { url: string; base: string; key: string } | undefined {
  const file = path.join(configDir, 'worker.json');
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`${file}: cannot be read`);
  }
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { throw new Error(`${file}: invalid JSON`); }
  const r = WorkerSchema.safeParse(doc);
  if (!r.success) throw new Error(`${file}: ${z.prettifyError(r.error)}`);
  const url = uplinkUrl(r.data.url);
  const k = readRouterKey(path.join(configDir, 'uplink.key'));
  if (!k.ok) throw new Error(k.message.replace('router key file', 'uplink key file'));
  return { url, base: r.data.url, key: k.key };
}

/** The Worker's base URL as the uplink's WebSocket URL; plain http only to a loopback host. */
export function uplinkUrl(base: string): string {
  const u = new URL(base);
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:' && loopback) u.protocol = 'ws:';
  else throw new Error(`worker.json: url must be https (http only for a loopback host): ${u.protocol}//${u.host}`);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/uplink`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

/** What the client needs of a WebSocket: the standard surface. */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}
export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike;

/** Production: Node 22's global WebSocket with the header init (an undici extension the DOM types don't declare). */
export const nodeSocket: SocketFactory = (url, headers) =>
  new (WebSocket as unknown as new (u: string, init: { headers: Record<string, string> }) => SocketLike)(url, { headers });

export interface UplinkDeps {
  url: string;
  key: string;
  clock: Clock;
  dispatch: (frame: unknown) => Promise<unknown>;
  socket?: SocketFactory;
  random?: () => number;
  /** Called on each connect (the upload pull, item 10). */
  onConnect?: () => void;
}

export class UplinkClient {
  readonly #d: UplinkDeps;
  #ws: SocketLike | undefined;
  #retry: TimerHandle | undefined;
  #ping: TimerHandle | undefined;
  #backoff = BACKOFF_MIN_MS;
  #openedAt: number | undefined;
  #stopped = true;

  constructor(d: UplinkDeps) { this.#d = d; }

  get connected(): boolean { return this.#ws?.readyState === 1; }

  /** A typed frame fleetd sends unasked (`{ type: 'push', … }`); false when not connected or the send throws. */
  send(frame: { type: string } & Record<string, unknown>): boolean {
    const ws = this.#ws;
    if (ws === undefined || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(frame)); return true; } catch { return false; }
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#retry !== undefined) this.#d.clock.clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#teardown();
  }

  #connect(): void {
    this.#retry = undefined;
    let ws: SocketLike;
    try {
      ws = (this.#d.socket ?? nodeSocket)(this.#d.url, { Authorization: `Bearer ${this.#d.key}` });
    } catch (error) {
      log('warn', 'uplink: cannot open the socket', { error: String(error) });
      this.#schedule();
      return;
    }
    this.#ws = ws;
    ws.onopen = () => {
      if (this.#ws !== ws) return;
      this.#openedAt = this.#d.clock.now();
      log('info', 'uplink: connected');
      try { this.#d.onConnect?.(); } catch (error) { log('warn', 'uplink: onConnect failed', { error: String(error) }); }
      this.#ping = this.#d.clock.setInterval(() => { try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* onclose follows */ } }, PING_MS);
    };
    ws.onmessage = (ev) => { if (this.#ws === ws) void this.#onFrame(ws, ev.data); };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      const lasted = this.#openedAt === undefined ? 0 : this.#d.clock.now() - this.#openedAt;
      this.#teardown();
      if (lasted >= STABLE_MS) this.#backoff = BACKOFF_MIN_MS;
      log('info', 'uplink: disconnected', { lasted_ms: lasted });
      this.#schedule();
    };
  }

  /** The next try after the current backoff (±20%), then the backoff doubles up to its cap. */
  #schedule(): void {
    if (this.#stopped) return;
    const jitter = 1 + ((this.#d.random ?? Math.random)() * 0.4 - 0.2);
    const ms = Math.round(this.#backoff * jitter);
    this.#backoff = Math.min(this.#backoff * 2, BACKOFF_MAX_MS);
    this.#retry = this.#d.clock.setTimeout(() => this.#connect(), ms);
  }

  #teardown(): void {
    if (this.#ping !== undefined) this.#d.clock.clearInterval(this.#ping);
    this.#ping = undefined;
    this.#openedAt = undefined;
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
    }
  }

  async #onFrame(ws: SocketLike, data: unknown): Promise<void> {
    if (typeof data !== 'string' || data.length > MAX_FRAME) { log('warn', 'uplink: a non-text or oversized frame dropped'); return; }
    let frame: unknown;
    try { frame = JSON.parse(data); } catch { log('warn', 'uplink: a frame that is not JSON dropped'); return; }
    if (typeof frame === 'object' && frame !== null && 'type' in frame) return;   // pong and other control frames
    let reply: unknown;
    try {
      reply = await this.#d.dispatch(frame);
    } catch (error) {
      log('error', 'uplink: dispatch failed', { error });
      return;
    }
    if (reply === undefined || this.#ws !== ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(reply)); } catch { /* the socket closed meanwhile; the Worker times the call out */ }
  }
}
