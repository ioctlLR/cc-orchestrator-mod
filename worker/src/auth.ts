// The authorization page (STEP-5-PLAN §2): consent first, then Google sign-in, then completeAuthorization
// with the Google subject (the library's upstream flow, docs/upstream-sign-in.md). Only addresses on
// ALLOWED_EMAILS get through; fleetd maps the subject to an account (item 4).
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import type { Env, Props } from './env.ts';
import { allowed, esc, isPlainObject } from './util.ts';

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export const html = (body: string, status = 200, headers = new Headers()) => {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fleet sign-in</title><body style="font:16px system-ui;max-width:32rem;margin:2rem auto;padding:0 16px">${body}`, { status, headers });
};
export const problem = (msg: string, status = 400) => html(`<h1>Can't sign in</h1><p>${esc(msg)}</p>`, status);

export function consentPage(d: ConsentDescription, handle: string): string {
  return `<h1>Allow ${esc(d.clientName)} to use your fleet?</h1>
<p>${d.clientDomain ? `Published by <b>${esc(d.clientDomain)}</b>.` : 'This app registered itself; its name is not verified.'}
Access goes to <b>${esc(d.redirectHost)}</b>.</p>
${d.redirectIsLoopback ? '<p><b>This sends access to an app on your computer.</b> Continue only if you just started signing in from it.</p>' : ''}
<p>Next you sign in with Google.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></p></form>`;
}

async function s256(v: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The claims of an ID token received straight from Google's token endpoint over TLS (OIDC Core §3.1.3.7
 *  allows TLS in place of the signature check then). Returns the verified identity or an error message. */
export function idClaims(idToken: unknown, clientId: string, now = Date.now()): Props | string {
  if (typeof idToken !== 'string') return 'Google returned no ID token';
  const part = idToken.split('.')[1];
  let c: unknown;
  try { c = JSON.parse(atob((part ?? '').replace(/-/g, '+').replace(/_/g, '/'))); } catch { return 'unreadable ID token'; }
  if (!isPlainObject(c)) return 'unreadable ID token';
  if (!GOOGLE_ISSUERS.has(String(c.iss))) return 'ID token from the wrong issuer';
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(clientId)) return 'ID token for another client';
  if (typeof c.exp !== 'number' || c.exp * 1000 < now) return 'ID token expired';
  if (c.email_verified !== true || typeof c.email !== 'string') return 'Google account has no verified email';
  if (typeof c.sub !== 'string' || c.sub === '') return 'ID token has no subject';
  return { google_sub: c.sub, email: c.email };
}

const callbackUrl = (env: Env) => `${env.BASE}/google/callback`;

/** Google's authorization URL for one sign-in (PKCE S256), returning to /google/callback. */
export async function googleAuthUrl(env: Env, state: string, verifier: string): Promise<string> {
  const g = new URL(GOOGLE_AUTH);
  g.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: callbackUrl(env), response_type: 'code', scope: 'openid email',
    state, code_challenge: await s256(verifier), code_challenge_method: 'S256', prompt: 'select_account',
  }).toString();
  return g.toString();
}

/** Exchanges Google's code for the verified identity, or an error message. */
export async function googleIdentity(code: string, verifier: string, env: Env): Promise<Props | string> {
  const r = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: verifier,
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: callbackUrl(env),
    }),
  });
  if (!r.ok) return `Google refused the sign-in (${r.status})`;
  return idClaims(((await r.json()) as { id_token?: unknown }).id_token, env.GOOGLE_CLIENT_ID);
}

export const authHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/authorize') return req.method === 'POST' ? await approve(req, env) : await ask(req, env);
      if (url.pathname === '/google/callback' && req.method === 'GET') return await callback(req, env);
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectUri) {
        return Response.redirect(authorizationErrorRedirect({ redirectUri: e.redirectUri, state: e.state, issuer: env.BASE }, e.code, e.description), 302);
      }
      if (e instanceof AuthorizationError) return problem(e.description ?? e.code);
      if (e instanceof CimdFetchError) return problem("the app's metadata could not be fetched");
      throw e;
    }
    return new Response('not found', { status: 404 });
  },
};

async function ask(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const ar = await oauth.parseAuthRequest(req);
  const d = await oauth.describeConsent(ar);
  const c = await oauth.beginConsent(ar);
  return html(consentPage(d, c.handle), 200, c.headers);
}

async function approve(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await req.formData();
  const handle = String(form.get('handle') ?? '');
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const ok = await oauth.approveConsent(req, handle, { scope: ['mcp'] });
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const { state, headers } = await oauth.beginUpstream(ok.request, { data: { verifier }, headers: ok.headers });
  headers.set('Location', await googleAuthUrl(env, state, verifier));
  return new Response(null, { status: 302, headers });
}

async function callback(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
  const q = new URL(req.url).searchParams;
  const deny = (why: string) => {
    headers.set('Location', authorizationErrorRedirect(original, 'access_denied', why));
    return new Response(null, { status: 302, headers });
  };
  if (q.get('error') || !q.get('code')) return deny('Google sign-in was not completed');
  const who = await googleIdentity(q.get('code')!, data.verifier, env);
  if (typeof who === 'string') return problem(who, 502);
  if (!allowed(env.ALLOWED_EMAILS, who.email)) return deny('this Google account is not allowed');
  const { redirectTo } = await oauth.completeAuthorization({
    request: original, userId: who.google_sub, metadata: { email: who.email }, scope: original.scope, props: who,
  });
  headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers });
}
