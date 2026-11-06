// Web Push, the web app's session and the watchdog (STEP-5-PLAN items 6 and 7, Worker half).
import { env as testEnv, runInDurableObject } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { seal } from '../src/app.ts';
import type { Env } from '../src/env.ts';
import { type Sub, sendPush, vapidPublicKey } from '../src/push.ts';
import { SILENCE_MS, type Uplink } from '../src/uplink.ts';

const env = testEnv as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;
const stub = () => env.UPLINK.get(env.UPLINK.idFromName('fleet'));
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const raw = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const enc = new TextEncoder();

/** A browser's side of a subscription: its ECDH key pair and auth secret. */
async function browser(endpoint = 'https://push.example/sub-1') {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { keys, pub, auth, sub: { endpoint, p256dh: b64u(pub), auth: b64u(auth) } as Sub };
}

/** RFC 8291 decryption of an aes128gcm body, as a browser does it. */
async function decrypt(body: Uint8Array, b: Awaited<ReturnType<typeof browser>>): Promise<string> {
  const salt = body.slice(0, 16), idlen = body[20]!, asPub = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, b.keys.privateKey, 256);
  const hkdf = async (ikm: ArrayBuffer | Uint8Array, s: Uint8Array, info: Uint8Array, bits: number) =>
    crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: s, info },
      await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bits);
  const keyInfo = new Uint8Array([...enc.encode('WebPush: info\0'), ...b.pub, ...asPub]);
  const ikm = await hkdf(ecdh, b.auth, keyInfo, 256);
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 96);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct));
  let end = plain.length - 1;
  while (plain[end] === 0) end--;   // padding, then the 0x02 delimiter of the last record
  expect(plain[end]).toBe(2);
  return new TextDecoder().decode(plain.slice(0, end));
}

/** A fetch that records requests and answers with `status`. */
function recorder(status = 201) {
  const calls: { url: string; headers: Headers; body: Uint8Array }[] = [];
  const f = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: new Uint8Array(await new Response(init?.body).arrayBuffer()) });
    return new Response(null, { status });
  }) as typeof fetch;
  return { calls, f };
}

describe('Web Push', () => {
  it('encrypts a notice a browser can decrypt, signed with VAPID', async () => {
    const b = await browser();
    const r = recorder();
    expect(await sendPush(env.VAPID_PRIVATE_KEY!, 'mailto:x@example.invalid', b.sub, { title: 'T', body: 'B', tag: 'i1', url: 'https://f/app' }, r.f)).toBe(201);
    const c = r.calls[0]!;
    expect(c.url).toBe(b.sub.endpoint);
    expect(c.headers.get('Content-Encoding')).toBe('aes128gcm');
    expect(c.headers.get('Authorization')).toMatch(/^vapid t=.+, k=/);
    expect(c.headers.get('Authorization')).toContain(vapidPublicKey(env.VAPID_PRIVATE_KEY!));
    // The VAPID JWT verifies against the public key and names the push service's origin.
    const [h, p, s] = /t=([^,]+)/.exec(c.headers.get('Authorization')!)![1]!.split('.') as [string, string, string];
    const pub = await crypto.subtle.importKey('raw', raw(vapidPublicKey(env.VAPID_PRIVATE_KEY!)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, raw(s), enc.encode(`${h}.${p}`))).toBe(true);
    expect(JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')))).toMatchObject({ aud: 'https://push.example', sub: 'mailto:x@example.invalid' });
    expect(JSON.parse(await decrypt(c.body, b))).toEqual({ title: 'T', body: 'B', tag: 'i1', url: 'https://f/app' });
  });

  it('a 410 from the push service drops the subscription', async () => {
    const b = await browser('https://push.example/gone');
    await stub().subscribe('gone-sub', b.sub);
    expect(await stub().subCount('gone-sub')).toBe(1);
    await runInDurableObject(stub(), async (o: Uplink) => {
      o.sendFetch = recorder(410).f;
      expect(await o.push('gone-sub', { title: 't', body: 'b' })).toBe(0);
    });
    expect(await stub().subCount('gone-sub')).toBe(0);
  });

  it("fleetd's push frames over the uplink: push_subs answers the count, push sends", async () => {
    const b = await browser('https://push.example/frames');
    await stub().subscribe('frame-sub', b.sub);
    const r = recorder();
    await runInDurableObject(stub(), (o: Uplink) => { o.sendFetch = r.f; });
    const res = await worker.fetch('https://fleet.test/uplink', { headers: { Upgrade: 'websocket', Authorization: 'Bearer test-uplink-key' } });
    const ws = res.webSocket!;
    ws.accept();
    const answer = new Promise<unknown>((ok) => ws.addEventListener('message', (e) => ok(JSON.parse(e.data as string))));
    ws.send(JSON.stringify({ type: 'push_subs', google_sub: 'frame-sub' }));
    expect(await answer).toEqual({ type: 'push_subs', google_sub: 'frame-sub', count: 1 });
    ws.send(JSON.stringify({ type: 'push', google_sub: 'frame-sub', title: 'Issue 7', body: 'done', tag: '7', url: 'https://f/app/item/7' }));
    await expect.poll(() => r.calls.length).toBe(1);
    expect(JSON.parse(await decrypt(r.calls[0]!.body, b))).toMatchObject({ title: 'Issue 7', tag: '7' });
    ws.send(JSON.stringify({ type: 'push', google_sub: 'frame-sub', title: 'Ask', body: 'npm publish', tag: '8', ask: 42 }));
    await expect.poll(() => r.calls.length).toBe(2);
    expect(JSON.parse(await decrypt(r.calls[1]!.body, b))).toMatchObject({ title: 'Ask', ask: 42 });
    ws.close();
  });
});

describe('the web app', () => {
  const session = async (sub = 'web-sub', email = 'a@example.com') =>
    `fleet_session=${await seal('test-session-key', { google_sub: sub, email, exp: Date.now() + 60_000 })}`;

  it('sends a signed-out person to sign in, and serves the service worker', async () => {
    const r = await worker.fetch('https://fleet.test/app', { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('Location')).toBe('/app/login');
    const login = await worker.fetch('https://fleet.test/app/login', { redirect: 'manual' });
    expect(login.headers.get('Location')).toMatch(/^https:\/\/accounts\.google\.com\/.*state=app\./);
    expect(login.headers.get('Set-Cookie')).toMatch(/fleet_login=.*HttpOnly; Secure; SameSite=Lax/);
    expect(await (await worker.fetch('https://fleet.test/sw.js')).text()).toContain('showNotification');
  });

  it('subscribe needs a valid session for an allowed address', async () => {
    const b = await browser('https://push.example/web');
    const post = (cookie?: string) => worker.fetch('https://fleet.test/app/subscribe', {
      method: 'POST', body: JSON.stringify({ endpoint: b.sub.endpoint, keys: { p256dh: b.sub.p256dh, auth: b.sub.auth } }),
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    });
    expect((await post()).status).toBe(401);
    expect((await post('fleet_session=forged.mac')).status).toBe(401);
    expect((await post(await session('web-sub', 'c@example.com'))).status).toBe(401);
    expect((await post(await session())).status).toBe(204);
    expect(await stub().subCount('web-sub')).toBe(1);
    const page = await worker.fetch('https://fleet.test/app/notifications', { headers: { Cookie: await session() } });
    expect(await page.text()).toContain(vapidPublicKey(env.VAPID_PRIVATE_KEY!));
  });
});

describe('the watchdog', () => {
  const post = (path: string, body: object, key?: string) => worker.fetch(`https://fleet.test${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: key ? { Authorization: `Bearer ${key}` } : {},
  });

  it('refuses a missing or wrong key, including the uplink key', async () => {
    const a = { service: 'fleetd', state: 'open', text: 'down' };
    expect((await post('/watchdog/alert', a)).status).toBe(401);
    expect((await post('/watchdog/alert', a, 'test-uplink-key')).status).toBe(401);
    expect((await post('/watchdog/beat', { at: 1 }, 'nope')).status).toBe(401);
  });

  it('alerts the owner, then one silence alert per silence, then a recovery', async () => {
    const b = await browser('https://push.example/owner');
    await stub().subscribe('owner-sub', b.sub);
    const r = recorder();
    await runInDurableObject(stub(), (o: Uplink) => { o.sendFetch = r.f; });
    expect(await (await post('/watchdog/alert', { service: 'fleetd', state: 'open', text: 'gave up' }, 'test-watchdog-key')).json()).toEqual({ sent: 1 });
    expect(JSON.parse(await decrypt(r.calls[0]!.body, b))).toMatchObject({ title: 'fleet watchdog: fleetd open', body: 'gave up' });

    const t0 = 1_800_000_000;   // seconds, as the watchdog sends them
    expect((await post('/watchdog/beat', { at: t0 }, 'test-watchdog-key')).status).toBe(204);
    expect(await stub().checkSilence(t0 * 1000 + SILENCE_MS)).toBe(false);
    expect(await stub().checkSilence(t0 * 1000 + SILENCE_MS + 1)).toBe(true);
    expect(await stub().checkSilence(t0 * 1000 + SILENCE_MS + 300_000)).toBe(false);
    expect(r.calls.length).toBe(2);
    expect(JSON.parse(await decrypt(r.calls[1]!.body, b)).title).toBe('fleet watchdog: host silent');
    await post('/watchdog/beat', { at: t0 + 3600 }, 'test-watchdog-key');
    expect(r.calls.length).toBe(3);
    expect(JSON.parse(await decrypt(r.calls[2]!.body, b)).title).toBe('fleet watchdog: host back');
    await post('/watchdog/beat', { at: t0 + 3900 }, 'test-watchdog-key');
    expect(r.calls.length).toBe(3);
  });
});
