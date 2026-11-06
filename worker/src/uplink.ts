// The uplink (DESIGN §11 channel 4; STEP-5-PLAN §3): fleetd keeps one outbound WebSocket to this Durable
// Object, and connector and web-app calls go down it. One instance (idFromName('fleet')). Hibernation API,
// so an idle socket costs no duration. Pending calls live in memory: a call in flight keeps the object awake.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';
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

export class Uplink extends DurableObject<Env> {
  readonly #pending = new Map<string, Pending>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // fleetd's keepalive is answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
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

  override async webSocketMessage(_ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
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
