// The fleet's Worker (DESIGN §9, §11 channel 4; STEP-5-PLAN items 2, 3, 5): the claude.ai connector
// behind OAuth (claude.ai signs in with a client metadata document, SPIKE §17), Google sign-in for people,
// and the uplink fleetd dials.
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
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

let provider: OAuthProvider<Env> | undefined;

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(req.url).pathname === '/uplink') return uplinkUpgrade(req, env);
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
