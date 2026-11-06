// Web Push with WebCrypto only: RFC 8291 message encryption (aes128gcm, RFC 8188) and RFC 8292 VAPID (ES256).
// Written here because the zero-dependency library on npm (@pushforge/builder 2.0.5) still sends the legacy
// `aesgcm` draft encoding. test/push.test.ts decrypts what this sends as a browser does.

export interface Sub { endpoint: string; p256dh: string; auth: string }
/** What the service worker shows (app.ts SW: title, body, tag, data.url; with `ask`, Approve/Deny buttons). */
export interface Notice { title: string; body: string; tag?: string; url?: string; ask?: number }

const enc = new TextEncoder();
const b64uDecode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64uEncode = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

/** The applicationServerKey a browser subscribes with: 0x04 ‖ x ‖ y of the VAPID key (a JWK, as JSON). */
export function vapidPublicKey(privateJwk: string): string {
  const k = JSON.parse(privateJwk) as { x: string; y: string };
  return b64uEncode(cat(new Uint8Array([4]), b64uDecode(k.x), b64uDecode(k.y)));
}

async function hkdf(ikm: ArrayBuffer | Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}

/** RFC 8291 §3–4: one aes128gcm record for the subscription's keys. */
export async function encrypt(s: Sub, plaintext: Uint8Array): Promise<Uint8Array> {
  const uaPub = b64uDecode(s.p256dh), auth = b64uDecode(s.auth);
  const ua = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey) as ArrayBuffer);
  const ecdh = await crypto.subtle.deriveBits({ name: 'ECDH', public: ua } as unknown as SubtleCryptoDeriveKeyAlgorithm, as.privateKey, 256);
  const ikm = await hkdf(ecdh, auth, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(plaintext, new Uint8Array([2]))));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

/** RFC 8292: `vapid t=<ES256 JWT>, k=<public key>` for the endpoint's origin, valid 12 hours. */
export async function vapidAuth(privateJwk: string, subject: string, endpoint: string, now = Date.now()): Promise<string> {
  const jwk = JSON.parse(privateJwk) as JsonWebKey;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64uEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64uEncode(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64uEncode(sig)}, k=${vapidPublicKey(privateJwk)}`;
}

/** Sends one notice to one subscription; returns the push service's HTTP status. */
export async function sendPush(privateJwk: string, subject: string, s: Sub, n: Notice, f: typeof fetch = fetch): Promise<number> {
  const body = await encrypt(s, enc.encode(JSON.stringify(n)));
  const r = await f(s.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(privateJwk, subject, s.endpoint),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(24 * 3600), Urgency: 'high',
      ...(n.tag ? { Topic: topicOf(n.tag) } : {}),
    },
    body,
  });
  return r.status;
}

/** A push Topic header (RFC 8030 §5.4: at most 32 base64url characters) from a tag, so a newer push replaces a queued one. */
const topicOf = (tag: string) => tag.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);

/** A subscription a browser sent, validated: an https endpoint and both keys. */
export function parseSub(v: unknown): Sub | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof o.endpoint !== 'string' || !o.endpoint.startsWith('https://') || o.endpoint.length > 2048) return null;
  const p256dh = o.keys?.p256dh, auth = o.keys?.auth;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100) return null;
  return { endpoint: o.endpoint, p256dh, auth };
}
