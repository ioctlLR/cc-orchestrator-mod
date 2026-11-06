// The uplink (DESIGN §11 channel 4; STEP-5-PLAN §3): fleetd keeps one outbound WebSocket to this Durable
// Object, and connector and web-app calls go down it. One instance (idFromName('fleet')). Hibernation API,
// so an idle socket costs no duration. Pending calls live in memory: a call in flight keeps the object awake.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';
import { type Notice, type Sub, sendPush } from './push.ts';
import { isPlainObject } from './util.ts';

export type Channel = 'connector' | 'web';
export interface CallFrame { channel: Channel; google_sub: string; call: string; body: Record<string, unknown> }
export type Reply = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

export const CALL_TIMEOUT_MS = 25_000;
const OFFLINE: Reply = { ok: false, error: { code: 'offline', message: 'fleet offline' } };

interface Pending { ws: WebSocket; resolve: (r: Reply) => void; timer: ReturnType<typeof setTimeout> }

/** Parses one frame from fleetd: a reply to a pending call, or null (anything else is ignored). */
export function parseReply(raw: string | ArrayBuffer): { id: string; reply: Reply } | null {
  let m: unknown;
  try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return null; }
  if (!isPlainObject(m) || typeof m.id !== 'string') return null;
  if (m.ok === true) return { id: m.id, reply: { ok: true, data: m.data ?? null } };
  if (m.ok === false && isPlainObject(m.error)) {
    const code = typeof m.error.code === 'string' ? m.error.code : 'error';
    const message = typeof m.error.message === 'string' ? m.error.message : 'error';
    return { id: m.id, reply: { ok: false, error: { code, message } } };
  }
  return null;
}

/** The watchdog alerts after this long without a heartbeat (owner, 2026-11-05: beats every 5 min, alert after 15). */
export const SILENCE_MS = 15 * 60 * 1000;

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

/** fleetd's own frames (not replies): a push to send, or a question about a person's subscriptions. */
export function parseControl(raw: string | ArrayBuffer):
  { type: 'push'; google_sub: string; notice: Notice } | { type: 'push_subs'; google_sub: string } | null {
  let m: unknown;
  try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return null; }
  if (!isPlainObject(m)) return null;
  const sub = str(m.google_sub, 256);
  if (sub === undefined) return null;
  if (m.type === 'push_subs') return { type: 'push_subs', google_sub: sub };
  if (m.type !== 'push') return null;
  const title = str(m.title, 200), body = str(m.body ?? '', 2000);
  if (title === undefined || body === undefined) return null;
  const tag = str(m.tag, 200), url = str(m.url, 2048);
  const ask = typeof m.ask === 'number' && Number.isInteger(m.ask) && m.ask > 0 ? m.ask : undefined;
  return { type: 'push', google_sub: sub, notice: { title, body, ...(tag ? { tag } : {}), ...(url ? { url } : {}), ...(ask ? { ask } : {}) } };
}

export class Uplink extends DurableObject<Env> {
  readonly #pending = new Map<string, Pending>();

  /** How pushes reach the push services; tests replace it. */
  sendFetch: typeof fetch = (...a) => fetch(...a);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // fleetd's keepalive is answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, google_sub TEXT NOT NULL,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used_links (n TEXT PRIMARY KEY, exp INTEGER NOT NULL);`);
  }

  // ---- Web Push (STEP-5-PLAN item 6): subscriptions live here so alerts work while fleetd is down. ----

  async subscribe(googleSub: string, s: Sub): Promise<void> {
    this.ctx.storage.sql.exec(`INSERT INTO push_subs (endpoint, google_sub, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET google_sub = excluded.google_sub, p256dh = excluded.p256dh, auth = excluded.auth`,
    s.endpoint, googleSub, s.p256dh, s.auth, Date.now());
  }

  async subCount(googleSub: string): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM push_subs WHERE google_sub = ?', googleSub).one().n;
  }

  /** Pushes a notice to every subscription of one person; a 404 or 410 drops that subscription. Returns how many took it. */
  async push(googleSub: string, n: Notice): Promise<number> {
    const jwk = this.env.VAPID_PRIVATE_KEY;
    if (!jwk) { console.log(JSON.stringify({ push: 'no VAPID key; not sent', title: n.title })); return 0; }
    const subs = this.ctx.storage.sql.exec<{ endpoint: string; p256dh: string; auth: string }>(
      'SELECT endpoint, p256dh, auth FROM push_subs WHERE google_sub = ?', googleSub).toArray();
    let sent = 0;
    for (const s of subs) {
      try {
        const status = await sendPush(jwk, this.env.VAPID_SUBJECT, s, n, this.sendFetch);
        if (status === 404 || status === 410) this.ctx.storage.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
        else if (status >= 200 && status < 300) sent++;
        else console.log(JSON.stringify({ push: 'refused', status }));
      } catch (e) {
        console.log(JSON.stringify({ push: 'failed', error: String(e) }));
      }
    }
    return sent;
  }

  /** Uses up a one-time link (item 10): true the first time for `n`, false after. Expired rows are dropped. */
  async useOnce(n: string, exp: number): Promise<boolean> {
    this.ctx.storage.sql.exec('DELETE FROM used_links WHERE exp < ?', Date.now());
    return this.ctx.storage.sql.exec('INSERT OR IGNORE INTO used_links (n, exp) VALUES (?, ?)', n, exp).rowsWritten > 0;
  }

  // ---- The watchdog (STEP-5-PLAN item 7). ----

  #get(k: string): number | undefined {
    return this.ctx.storage.sql.exec<{ v: number }>('SELECT v FROM state WHERE k = ?', k).toArray()[0]?.v;
  }
  #set(k: string, v: number | undefined): void {
    if (v === undefined) this.ctx.storage.sql.exec('DELETE FROM state WHERE k = ?', k);
    else this.ctx.storage.sql.exec('INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }
  #toOwner(n: Notice): Promise<number> {
    return this.push(this.env.OWNER_GOOGLE_SUB ?? '', { url: `${this.env.BASE}/app`, ...n });
  }

  async alert(a: { service: string; state: 'open' | 'resolved'; text: string }): Promise<number> {
    return this.#toOwner({ title: `fleet watchdog: ${a.service} ${a.state}`, body: a.text, tag: `watchdog-${a.service}` });
  }

  /** A heartbeat; after a silence alert, it also sends the recovery. */
  async beat(at: number): Promise<void> {
    this.#set('last_beat', at);
    if (this.#get('silence_for') !== undefined) {
      this.#set('silence_for', undefined);
      await this.#toOwner({ title: 'fleet watchdog: host back', body: `Heartbeats resumed at ${new Date(at).toISOString()}.`, tag: 'watchdog-silence' });
    }
  }

  /** The cron's check: one alert per silence longer than SILENCE_MS. */
  async checkSilence(now: number): Promise<boolean> {
    const last = this.#get('last_beat');
    if (last === undefined || now - last <= SILENCE_MS || this.#get('silence_for') === last) return false;
    this.#set('silence_for', last);
    await this.#toOwner({ title: 'fleet watchdog: host silent', body: `No heartbeat since ${new Date(last).toISOString()}.`, tag: 'watchdog-silence' });
    return true;
  }

  /** The upgrade, already authenticated by the Worker. A new socket replaces the old one. */
  override async fetch(_req: Request): Promise<Response> {
    for (const old of this.ctx.getWebSockets()) {
      try { old.close(1012, 'replaced by a new uplink'); } catch { /* already closing */ }
      this.#failAll(old);
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** One call down the uplink (RPC from the Worker). Answers `offline` at once with no socket. */
  async call(frame: CallFrame): Promise<Reply> {
    const ws = this.ctx.getWebSockets().find((s) => s.readyState === WebSocket.OPEN);
    if (!ws) return OFFLINE;
    const id = crypto.randomUUID();
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve({ ok: false, error: { code: 'timeout', message: `fleet did not answer within ${CALL_TIMEOUT_MS / 1000} s` } });
      }, CALL_TIMEOUT_MS);
      this.#pending.set(id, { ws, resolve, timer });
      try {
        ws.send(JSON.stringify({ id, ...frame }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        resolve(OFFLINE);
      }
    });
  }

  /** Whether fleetd is connected now. */
  async connected(): Promise<boolean> {
    return this.ctx.getWebSockets().some((s) => s.readyState === WebSocket.OPEN);
  }

  override async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    const c = parseControl(msg);
    if (c?.type === 'push') { await this.push(c.google_sub, c.notice); return; }
    if (c?.type === 'push_subs') {
      ws.send(JSON.stringify({ type: 'push_subs', google_sub: c.google_sub, count: await this.subCount(c.google_sub) }));
      return;
    }
    const r = parseReply(msg);
    const p = r && this.#pending.get(r.id);
    if (!r || !p) return;
    clearTimeout(p.timer);
    this.#pending.delete(r.id);
    p.resolve(r.reply);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> { this.#failAll(ws); }
  override async webSocketError(ws: WebSocket): Promise<void> { this.#failAll(ws); }

  /** Calls sent on a socket that is gone will never be answered: they fail as offline now. */
  #failAll(ws: WebSocket): void {
    for (const [id, p] of this.#pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      this.#pending.delete(id);
      p.resolve(OFFLINE);
    }
  }
}
