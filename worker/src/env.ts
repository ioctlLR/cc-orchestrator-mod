import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { Uplink } from './uplink.ts';

export interface Env {
  OAUTH_KV: KVNamespace;
  UPLINK: DurableObjectNamespace<Uplink>;
  OAUTH_PROVIDER: OAuthHelpers;
  /** The Worker's own origin, e.g. https://cc-orchestrator.example.com (no trailing slash). */
  BASE: string;
  /** Comma-separated Google addresses allowed to sign in. Empty: nobody. */
  ALLOWED_EMAILS: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** fleetd's bearer key for /uplink. Unset: the uplink refuses everyone. */
  UPLINK_KEY?: string;
}

/** What completeAuthorization stores and every /mcp call receives as ctx.props. */
export interface Props { google_sub: string; email: string }
