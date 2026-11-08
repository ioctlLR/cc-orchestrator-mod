// Uploads and downloads through R2 (STEP-5-PLAN item 10; DESIGN §10). The connector's fleet_upload_link and
// fleet_download_link mint signed one-time links; fleetd decides who may have what (fleetd/src/uplink/files.ts).
// - /up/<t>: GET shows the upload page; the page's PUT stores the file at up/<uuid> in R2 with its uploader, recipient,
//   name and note, then nudges fleetd (upload_done), which pulls it into a parcel and deletes it.
// - /dl/<t>: GET shows a page with a Download button; its POST streams dl/<key>.
// Only the PUT and the POST use a link up: chat apps and phones GET links to preview them (owner rulings 2026-11-06:
// 100 MB a file, uploads 1 h, downloads 24 h, one use each; the bucket's lifecycle rules delete up/ after 7 days and
// dl/ after 1). /files/* is fleetd's, on the uplink key: list by prefix, get, put a dl/ object, delete an up/ one.
import type { Env } from './env.ts';
import { seal, unseal } from './app.ts';
import { shell, webCall } from './inbox.ts';
import { bearer, esc, safeEqual } from './util.ts';

export const FILE_MAX_BYTES = 100_000_000;   // Cloudflare's free-plan body limit is 100 MB, not MiB
export const UPLOAD_LINK_MS = 3_600_000;
export const DOWNLOAD_LINK_MS = 86_400_000;

interface UpLink { k: 'up'; s: string; to: string; note?: string; n: string; exp: number }
interface DlLink { k: 'dl'; key: string; name: string; n: string; exp: number }

const KEY = /^(up|dl)\/[0-9a-f-]{36}$/;
const up = (env: Env) => env.UPLINK.get(env.UPLINK.idFromName('fleet'));

/** A plain file name (parcels.ts isPlainName's rule). */
export function plainName(n: string): boolean {
  return n !== '' && new TextEncoder().encode(n).length <= 255 && !/[/\0\n\r]/.test(n) && n !== '.' && n !== '..' && n.toLowerCase() !== '.git';
}

export async function uploadLink(env: Env, googleSub: string, to: string, note?: string): Promise<string> {
  const t: UpLink = { k: 'up', s: googleSub, to, n: crypto.randomUUID(), exp: Date.now() + UPLOAD_LINK_MS, ...(note ? { note: note.slice(0, 500) } : {}) };
  return `${env.BASE}/up/${await seal(env.SESSION_KEY!, t as unknown as Record<string, unknown>)}`;
}

export async function downloadLink(env: Env, key: string, name: string): Promise<string> {
  const t: DlLink = { k: 'dl', key, name, n: crypto.randomUUID(), exp: Date.now() + DOWNLOAD_LINK_MS };
  return `${env.BASE}/dl/${await seal(env.SESSION_KEY!, t as unknown as Record<string, unknown>)}`;
}

async function link<T extends UpLink | DlLink>(env: Env, token: string, k: T['k']): Promise<T | null> {
  if (!env.SESSION_KEY) return null;
  const t = await unseal<T>(env.SESSION_KEY, token);
  return t && t.k === k ? t : null;
}

const gone = () => shell('Fleet', '<h1>Link not valid</h1><p>This link has expired or was already used. Ask the chat for a new one.</p>', 410);

/** A Content-Disposition that no name can break out of. */
export function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function filesFetch(req: Request, env: Env): Promise<Response | null> {
  const url = new URL(req.url);
  const m = /^\/(up|dl|files)(?:\/(.*))?$/.exec(url.pathname);
  if (!m) return null;
  const [, kind, rest = ''] = m;
  if (kind === 'files') return fleetdFiles(req, env, rest, url);
  if (kind === 'up') {
    const t = await link<UpLink>(env, rest, 'up');
    if (!t) return gone();
    if (req.method === 'GET') return shell('Fleet upload', UPLOAD_PAGE);
    if (req.method !== 'PUT') return new Response('method not allowed', { status: 405 });
    const size = Number(req.headers.get('Content-Length') ?? NaN);
    if (!Number.isInteger(size) || size < 0) return new Response('a length is required', { status: 411 });
    if (size > FILE_MAX_BYTES) return new Response('a file is at most 100 MB', { status: 413 });
    let name: string;
    try { name = decodeURIComponent(req.headers.get('X-File-Name') ?? ''); } catch { name = ''; }
    if (!plainName(name)) name = 'upload';
    if (!(await up(env).useOnce(t.n, t.exp))) return new Response('this link was already used', { status: 410 });
    // shortcut: a failed put still uses the link up; the person asks the chat for a new one.
    await env.FILES.put(`up/${crypto.randomUUID()}`, req.body, {
      customMetadata: { sub: t.s, to: t.to, name, ...(t.note ? { note: t.note } : {}) },
    });
    const r = await webCall(env, t.s, 'upload_done', {});
    return new Response(r.ok ? 'Uploaded. It is a parcel in the fleet now.' : 'Uploaded. The fleet is offline; it picks the file up when it is back (within 7 days).');
  }
  const t = await link<DlLink>(env, rest, 'dl');
  if (!t) return gone();
  if (req.method === 'GET') {
    return shell('Fleet download', `<h1>Download</h1><p>${esc(t.name)}</p><form method="post"><button>Download</button></form><p>The link works once.</p>`);
  }
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  if (!(await env.FILES.head(t.key))) {
    return shell('Fleet download', '<h1>Not ready yet</h1><p>The fleet is still sending the file. Go back and try again in a minute.</p>', 409);
  }
  if (!(await up(env).useOnce(t.n, t.exp))) return gone();
  const obj = await env.FILES.get(t.key);
  if (!obj) return gone();
  return new Response(obj.body, { headers: {
    'Content-Type': contentType(t.name), 'Content-Disposition': disposition(t.name), 'Content-Length': String(obj.size),
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
  } });
}

/** An APK gets Android's type so the phone offers to install it (D-P10); everything else stays opaque. */
export const contentType = (name: string) => (/\.apk$/i.test(name) ? 'application/vnd.android.package-archive' : 'application/octet-stream');

async function fleetdFiles(req: Request, env: Env, key: string, url: URL): Promise<Response> {
  const k = bearer(req);
  if (!env.UPLINK_KEY || k === undefined || !(await safeEqual(k, env.UPLINK_KEY))) return new Response('unauthorized', { status: 401 });
  if (key === '' && req.method === 'GET') {
    const prefix = url.searchParams.get('prefix') === 'dl/' ? 'dl/' : 'up/';
    const l = await env.FILES.list({ prefix, include: ['customMetadata'], limit: 100 });
    return Response.json({ objects: l.objects.map((o) => ({ key: o.key, size: o.size, meta: o.customMetadata ?? {} })) });
  }
  if (!KEY.test(key)) return new Response('bad key', { status: 400 });
  if (req.method === 'GET') {
    const o = await env.FILES.get(key);
    return o ? new Response(o.body, { headers: { 'Content-Length': String(o.size) } }) : new Response(null, { status: 404 });
  }
  if (req.method === 'PUT' && key.startsWith('dl/')) {
    const size = Number(req.headers.get('Content-Length') ?? NaN);
    if (!Number.isInteger(size) || size > FILE_MAX_BYTES) return new Response('too large or no length', { status: 413 });
    await env.FILES.put(key, req.body);
    return new Response(null, { status: 204 });
  }
  if (req.method === 'DELETE' && key.startsWith('up/')) { await env.FILES.delete(key); return new Response(null, { status: 204 }); }
  return new Response('method not allowed', { status: 405 });
}

// The page PUTs the file itself (streamed, so the Worker never holds it), naming it in a header.
const UPLOAD_PAGE = `<h1>Upload to the fleet</h1>
<p>Pick one file (at most 100 MB). It becomes a parcel in the fleet. The link works once.</p>
<p><input type="file" id="f"></p><p><button id="go">Upload</button></p><p id="msg" role="status"></p>
<script>
document.getElementById('go').onclick = async () => {
  const f = document.getElementById('f').files[0], msg = document.getElementById('msg');
  if (!f) { msg.textContent = 'Pick a file first.'; return; }
  msg.textContent = 'Uploading…';
  try {
    const r = await fetch(location.href, { method: 'PUT', body: f, headers: { 'X-File-Name': encodeURIComponent(f.name) } });
    msg.textContent = await r.text();
  } catch (e) { msg.textContent = 'Failed: ' + e; }
};
</script>`;

