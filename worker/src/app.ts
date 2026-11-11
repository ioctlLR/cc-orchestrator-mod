// The web app (STEP-5-PLAN items 6, 8, 9): Google sign-in with a signed session cookie, the inbox and its item pages
// (inbox.ts), the actions they post, the page that turns on notifications, and the service worker.
import { googleAuthUrl, googleIdentity, html, problem } from './auth.ts';
import type { Env, Props } from './env.ts';
import { parseSub, vapidPublicKey } from './push.ts';
import { chatUrl, failText, fleetBody, inboxBody, itemBody, parseAct, reportText, shell, webCall } from './inbox.ts';
import { allowed, esc } from './util.ts';

const SESSION = 'fleet_session';
const LOGIN = 'fleet_login';
const SESSION_DAYS = 30;
/** Web-app sign-ins share Google's one redirect URI with the connector's; their state carries this prefix. */
export const APP_STATE = 'app.';

const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}

/** `<payload>.<mac>`, payload base64url JSON with `exp` (ms). */
export async function seal(key: string, v: Record<string, unknown>): Promise<string> {
  const p = b64u(enc.encode(JSON.stringify(v)));
  return `${p}.${await hmac(key, p)}`;
}

export async function unseal<T>(key: string, token: string | undefined, now = Date.now()): Promise<T | null> {
  const [p, mac] = (token ?? '').split('.');
  if (!p || !mac) return null;
  const want = await hmac(key, p);
  const a = enc.encode(want), b = enc.encode(mac);
  if (a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) return null;
  try {
    const v = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown };
    return typeof v.exp === 'number' && v.exp > now ? (v as T) : null;
  } catch { return null; }
}

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('Cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

export async function sessionOf(req: Request, env: Env): Promise<Props | null> {
  if (!env.SESSION_KEY) return null;
  const s = await unseal<Props & { exp: number }>(env.SESSION_KEY, cookie(req, SESSION));
  return s && allowed(env.ALLOWED_EMAILS, s.email) ? { google_sub: s.google_sub, email: s.email } : null;
}

const page = (title: string, body: string) => html(`<h1>${esc(title)}</h1>${body}`);
const redirect = (to: string, headers = new Headers()) => { headers.set('Location', to); return new Response(null, { status: 302, headers }); };

/** Routes under /app, /sw.js and the web app's /google/callback; null when the path is not the web app's. */
export async function appFetch(req: Request, env: Env): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path === '/sw.js' && req.method === 'GET') {
    return new Response(SW, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' } });
  }
  if (path === '/google/callback' && url.searchParams.get('state')?.startsWith(APP_STATE)) return callback(req, env);
  if (path !== '/app' && !path.startsWith('/app/')) return null;

  if (path === '/app/login' && req.method === 'GET') {
    if (!env.SESSION_KEY) return problem('the web app is not set up yet (no session key)', 503);
    const state = APP_STATE + crypto.randomUUID();
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const h = new Headers({ 'Set-Cookie': setCookie(LOGIN, await seal(env.SESSION_KEY, { state, verifier, exp: Date.now() + 600_000 }), 600) });
    return redirect(await googleAuthUrl(env, state, verifier), h);
  }

  const who = await sessionOf(req, env);
  if (path === '/app/subscribe' && req.method === 'POST') {
    if (!who) return new Response('sign in first', { status: 401 });
    // A JSON content type cannot be sent cross-site without a preflight; with SameSite=Lax this stops forged posts.
    if (!req.headers.get('Content-Type')?.startsWith('application/json')) return new Response('expected JSON', { status: 415 });
    const sub = parseSub(await req.json().catch(() => null));
    if (!sub) return new Response('not a push subscription', { status: 400 });
    await env.UPLINK.get(env.UPLINK.idFromName('fleet')).subscribe(who.google_sub, sub);
    // The subject is what fleetd's account config (google_sub) and OWNER_GOOGLE_SUB need; read it from `wrangler tail`.
    console.log(JSON.stringify({ subscribed: who.google_sub, endpointHost: new URL(sub.endpoint).host }));
    return new Response(null, { status: 204 });
  }
  if (path === '/app/act' && req.method === 'POST') {
    if (!who) return new Response('sign in first', { status: 401 });
    if (!req.headers.get('Content-Type')?.startsWith('application/json')) return new Response('expected JSON', { status: 415 });
    const origin = req.headers.get('Origin');
    if (origin !== null && origin !== env.BASE) return new Response('cross-origin', { status: 403 });
    const act = parseAct(await req.json().catch(() => null));
    if (!act) return new Response('not an action this page sends', { status: 400 });
    const r = await webCall(env, who.google_sub, act.call, act.body);
    if (r.ok) return new Response(null, { status: 204 });
    return new Response(failText(r), { status: r.error.code === 'offline' ? 503 : r.error.code === 'not_found' ? 404 : 409 });
  }
  if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
  if (!who) return redirect('/app/login');
  if (path === '/app') {
    const r = await webCall(env, who.google_sub, 'issues', {});
    const items = r.ok && typeof r.data === 'object' && r.data !== null ? (r.data as { items?: unknown }).items : undefined;
    return shell('Fleet inbox', r.ok ? inboxBody(who.email, Array.isArray(items) ? items : [], url.searchParams.get('resolved') === '1')
      : `<h1>Fleet</h1><p class="err">${esc(failText(r))}</p><p><a href="/app/notifications">Notifications</a></p>`);
  }
  if (path === '/app/fleet') {
    const r = await webCall(env, who.google_sub, 'status', {});
    return shell('Fleet: running', r.ok ? fleetBody(r.data) : `<p><a href="/app">← Inbox</a></p><p class="err">${esc(failText(r))}</p>`);
  }
  // Opening marks the item seen and mints its link nonce. shortcut: a GET, so a cross-site top-level link can mark an
  // item seen (nothing more); move the marking to a POST from the page if that ever matters.
  const item = /^\/app\/item\/(\d{1,12})$/.exec(path);
  if (item) {
    const id = Number(item[1]);
    const r = await webCall(env, who.google_sub, 'issue_open', { id });
    if (!r.ok) return shell('Fleet item', `<p><a href="/app">← Inbox</a></p><p class="err">${esc(failText(r))}</p>`, r.error.code === 'not_found' ? 404 : 200);
    const d = r.data as { pending?: { kind?: unknown; task?: unknown }[] };
    const check = d.pending?.find((p) => p.kind === 'check' && typeof p.task === 'number');
    let report: string | undefined;
    if (check) {
      const rep = await webCall(env, who.google_sub, 'result', { task: check.task, artifact: 'report' });
      report = rep.ok ? reportText(rep.data) : rep.error.code === 'not_found' ? 'No report for this check yet: reload if it just opened. A check opened before reports existed has none.' : failText(rep);
    }
    const l = await webCall(env, who.google_sub, 'issue_link', { id });
    const nonce = l.ok ? (l.data as { nonce?: unknown }).nonce : undefined;
    const link = typeof nonce === 'string' ? chatUrl(id, nonce) : null;
    return shell('Fleet item', itemBody(r.data, report, link));
  }
  if (path === '/app/notifications') {
    if (!env.VAPID_PRIVATE_KEY) return page('Fleet', '<p>Notifications are not set up yet (no VAPID key).</p>');
    return page('Fleet notifications', `<p><a href="/app">← Inbox</a></p><p>Signed in as ${esc(who.email)}.</p>
<p><button id="on">Enable notifications</button></p><p id="msg" role="status"></p>
<script>
const key = ${JSON.stringify(vapidPublicKey(env.VAPID_PRIVATE_KEY))};
const msg = document.getElementById('msg');
const raw = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
document.getElementById('on').onclick = async () => {
  try {
    const p = await Notification.requestPermission();
    // Chrome's quiet permission UI shows only an icon in the address bar and resolves 'default' (owner, 2026-11-05).
    if (p === 'default') { msg.textContent = 'Chrome may have put the request behind the icon in the address bar: tap it, allow notifications, then tap Enable notifications again.'; return; }
    if (p !== 'granted') { msg.textContent = 'Notifications are blocked for this site; allow them in the site settings.'; return; }
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw(key) });
    const r = await fetch('/app/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) });
    msg.textContent = r.ok ? 'Notifications are on for this device.' : 'Could not save the subscription (' + r.status + ').';
  } catch (e) { msg.textContent = 'Failed: ' + e; }
};
</script>`);
  }
  return new Response('not found', { status: 404 });
}

async function callback(req: Request, env: Env): Promise<Response> {
  if (!env.SESSION_KEY) return problem('the web app is not set up yet (no session key)', 503);
  const q = new URL(req.url).searchParams;
  const login = await unseal<{ state: string; verifier: string }>(env.SESSION_KEY, cookie(req, LOGIN));
  if (!login || login.state !== q.get('state')) return problem('this sign-in expired or was started in another browser; start again');
  if (q.get('error') || !q.get('code')) return problem('Google sign-in was not completed');
  const who = await googleIdentity(q.get('code')!, login.verifier, env);
  if (typeof who === 'string') return problem(who, 502);
  if (!allowed(env.ALLOWED_EMAILS, who.email)) return problem('this Google account is not allowed', 403);
  const h = new Headers();
  h.append('Set-Cookie', setCookie(SESSION, await seal(env.SESSION_KEY, { ...who, exp: Date.now() + SESSION_DAYS * 86_400_000 }), SESSION_DAYS * 86_400));
  h.append('Set-Cookie', setCookie(LOGIN, '', 0));
  return redirect('/app', h);
}

const SW = `self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'fleet', body: e.data ? e.data.text() : '' }; }
  // An ask's notice gets buttons (DESIGN §9): Approve grants once; task and type scopes are on the item's page.
  const actions = d.ask ? [{ action: 'approve', title: 'Approve once' }, { action: 'deny', title: 'Deny' }] : [];
  e.waitUntil(self.registration.showNotification(d.title || 'fleet', { body: d.body || '', tag: d.tag, actions, data: { url: d.url || '/app', ask: d.ask } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  if ((e.action === 'approve' || e.action === 'deny') && d.ask) {
    e.waitUntil(fetch('/app/act', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call: e.action, ask: d.ask }) })
      .then(async (r) => r.ok ? (e.action === 'approve' ? 'Approved once.' : 'Denied.') : await r.text())
      .catch((x) => 'Failed: ' + x)
      .then((msg) => self.registration.showNotification('fleet: ask ' + d.ask, { body: msg, tag: e.notification.tag, data: { url: d.url } })));
    return;
  }
  e.waitUntil(clients.openWindow(d.url || '/app'));
});
`;
