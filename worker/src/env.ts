import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { Uplink } from './uplink.ts';

export interface Env {
  OAUTH_KV: KVNamespace;
  UPLINK: DurableObjectNamespace<Uplink>;
  /** Uploads (up/) and downloads (dl/) in transit (item 10); the bucket's lifecycle rules expire them. */
  FILES: R2Bucket;
  OAUTH_PROVIDER: OAuthHelpers;
  /** The Worker's own origin, e.g. https://cc-orchestrator.example.com (no trailing slash). */
  BASE: string;
  /** Comma-separated Google addresses allowed to sign in. Empty: nobody. */
  ALLOWED_EMAILS: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** fleetd's bearer key for /uplink. Unset: the uplink refuses everyone. */
  UPLINK_KEY?: string;
  /** HMAC key for the web app's session cookie. Unset: the web app refuses sign-in. */
  SESSION_KEY?: string;
  /** The watchdog's bearer key for /watchdog/*, distinct from UPLINK_KEY. Unset: refused. */
  WATCHDOG_KEY?: string;
  /** The VAPID key pair's private half as a JWK (JSON text); the public key is derived from it. */
  VAPID_PRIVATE_KEY?: string;
  /** VAPID `sub`: a mailto: or https: contact for the push services. */
  VAPID_SUBJECT: string;
  /** The Google subject whose subscriptions receive watchdog alerts. */
  OWNER_GOOGLE_SUB?: string;
}

/** What completeAuthorization stores and every /mcp call receives as ctx.props. */
export interface Props { google_sub: string; email: string }
