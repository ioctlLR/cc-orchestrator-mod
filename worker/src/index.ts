// The fleet's Worker (DESIGN §9, §11 channel 4; STEP-5-PLAN items 2, 3, 5): the claude.ai connector
// behind OAuth (claude.ai signs in with a client metadata document, SPIKE §17), Google sign-in for people,
// and the uplink fleetd dials.
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { appFetch } from './app.ts';
import { filesFetch } from './files.ts';
import { authHandler } from './auth.ts';
import type { Env } from './env.ts';
import { mcpHandler } from './mcp.ts';
import { bearer, safeEqual } from './util.ts';

export { Uplink } from './uplink.ts';

/** GET /uplink: fleetd's WebSocket, with its bearer key. Handled before the OAuth provider. */
export async function uplinkUpgrade(req: Request, env: Env): Promise<Response> {
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('expected a WebSocket upgrade', { status: 426 });
  const key = bearer(req);
  if (!env.UPLINK_KEY || key === undefined || !(await safeEqual(key, env.UPLINK_KEY))) {
    return new Response('unauthorized', { status: 401 });
  }
  return env.UPLINK.get(env.UPLINK.idFromName('fleet')).fetch(req);
}

/** POST /watchdog/alert and /watchdog/beat (STEP-5-PLAN item 7), on the watchdog's own key. */
export async function watchdog(req: Request, env: Env, path: string): Promise<Response> {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const key = bearer(req);
  if (!env.WATCHDOG_KEY || key === undefined || !(await safeEqual(key, env.WATCHDOG_KEY))) {
    return new Response('unauthorized', { status: 401 });
  }
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const up = env.UPLINK.get(env.UPLINK.idFromName('fleet'));
  if (path === '/watchdog/beat') {
    await up.beat(typeof b?.at === 'number' ? b.at * 1000 : Date.now());
    return new Response(null, { status: 204 });
  }
  if (path === '/watchdog/alert' && b && typeof b.service === 'string' && (b.state === 'open' || b.state === 'resolved')) {
    const sent = await up.alert({ service: b.service.slice(0, 64), state: b.state, text: String(b.text ?? '').slice(0, 2000) });
    return Response.json({ sent });
  }
  return new Response('bad request', { status: 400 });
}

let provider: OAuthProvider<Env> | undefined;

export default {
  async scheduled(_c: ScheduledController, env: Env): Promise<void> {
    await env.UPLINK.get(env.UPLINK.idFromName('fleet')).checkSilence(Date.now());
  },

  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === '/uplink') return uplinkUpgrade(req, env);
    if (path.startsWith('/watchdog/')) return watchdog(req, env, path);
    const files = await filesFetch(req, env);
    if (files) return files;
    const app = await appFetch(req, env);
    if (app) return app;
    provider ??= new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcpHandler as never,
      defaultHandler: authHandler as never,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      // CIMD only: claude.ai uses it, and MCP 2026-07-28 deprecates DCR (STEP-5-PLAN §2).
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ['mcp'],
      requiredScopes: ['mcp'],
      resourceMetadata: { resource: `${env.BASE}/mcp`, authorization_servers: [env.BASE] },
    });
    return provider.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
