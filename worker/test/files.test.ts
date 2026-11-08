// Item 10 (src/files.ts): one-time links used up only by the acting request, never by the GET a preview makes.
import { env as testEnv } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import { contentType, disposition, downloadLink, uploadLink } from '../src/files.ts';
import { mcpHandler } from '../src/mcp.ts';

const env = testEnv as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;
const pathOf = (u: string) => u.replace(env.BASE, 'https://fleet.test');

async function connect(answer: (f: Record<string, unknown>) => object): Promise<WebSocket> {
  const res = await worker.fetch('https://fleet.test/uplink', { headers: { Upgrade: 'websocket', Authorization: 'Bearer test-uplink-key' } });
  const ws = res.webSocket!;
  ws.accept();
  ws.addEventListener('message', (e) => {
    const f = JSON.parse(e.data as string) as Record<string, unknown>;
    if (typeof f.id === 'string') ws.send(JSON.stringify({ id: f.id, ...answer(f) }));
  });
  return ws;
}

describe('upload links', () => {
  it('GET shows the page and uses nothing; the first PUT stores the file; a second is refused', async () => {
    const calls: string[] = [];
    const ws = await connect((f) => { calls.push(String(f.call)); return { ok: true, data: { pulling: true } }; });
    const url = pathOf(await uploadLink(env, 'owner-sub', 'owner', 'a note'));
    expect((await worker.fetch(url)).status).toBe(200);
    expect((await worker.fetch(url)).status).toBe(200);
    const put = () => worker.fetch(url, { method: 'PUT', body: 'hello', headers: { 'X-File-Name': encodeURIComponent('ré"port.txt') } });
    const r = await put();
    expect(r.status).toBe(200);
    expect(await r.text()).toMatch(/parcel/);
    expect(calls).toEqual(['upload_done']);
    const l = await env.FILES.list({ prefix: 'up/', include: ['customMetadata'] });
    expect(l.objects).toHaveLength(1);
    expect(l.objects[0]!.customMetadata).toEqual({ sub: 'owner-sub', to: 'owner', name: 'ré"port.txt', note: 'a note' });
    expect((await put()).status).toBe(410);
    ws.close();
  });

  it('refuses a forged or expired link, and a file over the cap', async () => {
    expect((await worker.fetch('https://fleet.test/up/forged.token')).status).toBe(410);
    const url = pathOf(await uploadLink(env, 'owner-sub', 'owner'));
    const big = await worker.fetch(url, { method: 'PUT', body: 'x', headers: { 'Content-Length': String(101 * 1024 * 1024) } }).catch(() => null);
    if (big) expect(big.status).toBe(413);
  });
});

describe('download links', () => {
  it('gives an APK Android\'s type and everything else octet-stream', () => {
    expect(contentType('app-debug.APK')).toBe('application/vnd.android.package-archive');
    expect(contentType('report.apk.txt')).toBe('application/octet-stream');
  });

  it('not ready leaves the link usable; then one download, then refused', async () => {
    const key = `dl/${crypto.randomUUID()}`;
    const url = pathOf(await downloadLink(env, key, 'f\n"x.bin'));
    expect((await worker.fetch(url)).status).toBe(200);
    expect((await worker.fetch(url, { method: 'POST' })).status).toBe(409);
    await env.FILES.put(key, 'bytes');
    const r = await worker.fetch(url, { method: 'POST' });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('bytes');
    expect(r.headers.get('Content-Disposition')).toBe(disposition('f\n"x.bin'));
    expect((await worker.fetch(url, { method: 'POST' })).status).toBe(410);
  });

  it('disposition cannot be broken out of', () => {
    expect(disposition('a"b\r\nc.txt')).toBe(`attachment; filename="a_b__c.txt"; filename*=UTF-8''a%22b%0D%0Ac.txt`);
  });
});

describe('fleetd\'s /files routes', () => {
  it('need the uplink key; list up/, get, put dl/, delete up/ only', async () => {
    const auth = { Authorization: 'Bearer test-uplink-key' };
    expect((await worker.fetch('https://fleet.test/files?prefix=up/')).status).toBe(401);
    const key = `up/${crypto.randomUUID()}`;
    await env.FILES.put(key, 'u', { customMetadata: { sub: 's', to: 'owner', name: 'n' } });
    const list = (await (await worker.fetch('https://fleet.test/files?prefix=up/', { headers: auth })).json()) as { objects: { key: string }[] };
    expect(list.objects.map((o) => o.key)).toContain(key);
    expect(await (await worker.fetch(`https://fleet.test/files/${key}`, { headers: auth })).text()).toBe('u');
    const dl = `dl/${crypto.randomUUID()}`;
    expect((await worker.fetch(`https://fleet.test/files/${dl}`, { method: 'PUT', body: 'd', headers: auth })).status).toBe(204);
    expect((await worker.fetch(`https://fleet.test/files/${dl}`, { method: 'DELETE', headers: auth })).status).toBe(405);
    expect((await worker.fetch(`https://fleet.test/files/${key}`, { method: 'PUT', body: 'x', headers: auth })).status).toBe(405);
    expect((await worker.fetch(`https://fleet.test/files/${key}`, { method: 'DELETE', headers: auth })).status).toBe(204);
    expect((await worker.fetch('https://fleet.test/files/../x', { headers: auth })).status).not.toBe(200);
  });
});

describe('the connector\'s link tools', () => {
  const call = (name: string, args: object) => mcpHandler.fetch(
    new Request('https://fleet.test/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
    env, { props: { google_sub: 'owner-sub', email: 'a@example.com' } } as never);

  it('fleet_download_link sends fleetd a dl/ key and returns a link for it', async () => {
    const frames: Record<string, unknown>[] = [];
    const ws = await connect((f) => { frames.push(f); return { ok: true, data: { note: 'n', data: { name: 'f.bin', bytes: 5, ready: true } } }; });
    const out = (await (await call('fleet_download_link', { parcel: 3, name: 'f.bin' })).json()) as { result: { content: { text: string }[] } };
    const res = JSON.parse(out.result.content[0]!.text) as { link: string; ready: boolean };
    expect(frames[0]).toMatchObject({ channel: 'connector', call: 'download_link', body: { parcel: 3, name: 'f.bin' } });
    expect(String((frames[0]!.body as { key: string }).key)).toMatch(/^dl\/[0-9a-f-]{36}$/);
    expect(res.link.startsWith(`${env.BASE}/dl/`)).toBe(true);
    expect(res.ready).toBe(true);
    ws.close();
  });

  it('fleet_cancel and fleet_retry send fleetd { task }, a digit string as a number', async () => {
    const frames: Record<string, unknown>[] = [];
    const ws = await connect((f) => { frames.push(f); return { ok: true, data: {} }; });
    await call('fleet_cancel', { id: 12 });
    await call('fleet_retry', { id: '34' });
    expect(frames.map((f) => [f.call, f.body])).toEqual([['cancel', { task: 12 }], ['retry', { task: 34 }]]);
    ws.close();
  });

  it('fleet_upload_link passes fleetd\'s refusal through', async () => {
    const ws = await connect(() => ({ ok: false, error: { code: 'bad_request', message: 'unknown recipient x' } }));
    const out = (await (await call('fleet_upload_link', { to: 'x' })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0]!.text).toMatch(/unknown recipient/);
    ws.close();
  });
});
