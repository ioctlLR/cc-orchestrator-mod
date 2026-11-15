import { env as testEnv } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { idClaims } from '../src/auth.ts';
import type { Env } from '../src/env.ts';
import { mcpHandler, SEND_MAX_BYTES, TOOLS, toolResult, utf8Base64 } from '../src/mcp.ts';
import { parseReply } from '../src/uplink.ts';
import { allowed, esc, safeEqual } from '../src/util.ts';

const env = testEnv as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;
const stub = () => env.UPLINK.get(env.UPLINK.idFromName('fleet'));
const b64u = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = (c: object) => `${b64u({ alg: 'RS256' })}.${b64u(c)}.sig`;

async function connect(key = 'test-uplink-key'): Promise<WebSocket> {
  const res = await worker.fetch('https://fleet.test/uplink', { headers: { Upgrade: 'websocket', Authorization: `Bearer ${key}` } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return ws;
}

/** Answers every call frame with `answer(frame)`. */
function serve(ws: WebSocket, answer: (f: Record<string, unknown>) => object): void {
  ws.addEventListener('message', (e) => {
    const f = JSON.parse(e.data as string) as Record<string, unknown>;
    if (typeof f.id === 'string') ws.send(JSON.stringify({ id: f.id, ...answer(f) }));
  });
}

describe('helpers', () => {
  it('safeEqual, allowed, esc', async () => {
    expect(await safeEqual('abc', 'abc')).toBe(true);
    expect(await safeEqual('abc', 'abd')).toBe(false);
    expect(await safeEqual('abc', 'abcd')).toBe(false);
    expect(allowed('a@example.com, B@Example.com', 'b@example.com')).toBe(true);
    expect(allowed('a@example.com', 'c@example.com')).toBe(false);
    expect(allowed('', '')).toBe(false);
    expect(esc(`<a href="x">'&`)).toBe('&#60;a href=&#34;x&#34;&#62;&#39;&#38;');
  });

  it('idClaims accepts only a fresh, verified Google token for this client', () => {
    const good = { iss: 'https://accounts.google.com', aud: 'cid', exp: Date.now() / 1000 + 60, email: 'a@example.com', email_verified: true, sub: '123' };
    expect(idClaims(token(good), 'cid')).toEqual({ google_sub: '123', email: 'a@example.com' });
    expect(idClaims(token({ ...good, aud: 'other' }), 'cid')).toMatch(/another client/);
    expect(idClaims(token({ ...good, iss: 'https://evil' }), 'cid')).toMatch(/issuer/);
    expect(idClaims(token({ ...good, email_verified: false }), 'cid')).toMatch(/verified/);
    expect(idClaims(token({ ...good, exp: 1 }), 'cid')).toMatch(/expired/);
    expect(idClaims('garbage', 'cid')).toMatch(/unreadable/);
    expect(idClaims(undefined, 'cid')).toMatch(/no ID token/);
  });

  it('parseReply and toolResult', () => {
    expect(parseReply('{"id":"x","ok":true,"data":{"n":1}}')).toEqual({ id: 'x', reply: { ok: true, data: { n: 1 } } });
    expect(parseReply('{"id":"x","ok":false,"error":{"code":"bad_request","message":"no"}}'))
      .toEqual({ id: 'x', reply: { ok: false, error: { code: 'bad_request', message: 'no' } } });
    expect(parseReply('{"type":"pong"}')).toBeNull();
    expect(parseReply('not json')).toBeNull();
    expect(toolResult({ ok: false, error: { code: 'offline', message: 'fleet offline' } }))
      .toEqual({ content: [{ type: 'text', text: 'fleet: fleet offline (offline)' }], isError: true });
  });

  it('the connector tools and their fleetd calls', () => {
    expect(Object.fromEntries(TOOLS.map((t) => [t.name, t.call]))).toEqual({
      fleet_assign: 'create_task', fleet_status: 'status', fleet_result: 'result', fleet_answer: 'answer',
      fleet_cancel: 'cancel', fleet_retry: 'retry', fleet_unseen: 'unseen', fleet_parcel_list: 'parcel_list',
      fleet_parcel_read: 'parcel_read', fleet_issue: 'issue', fleet_mark_seen: 'mark_seen',
      fleet_upload_link: 'upload_link', fleet_download_link: 'download_link',
      fleet_parcel_send: 'parcel_send', fleet_parcel_import: 'parcel_import',
    });
    for (const t of TOOLS) expect(t.inputSchema.additionalProperties).toBe(false);
  });
});

describe('parcels from claude.ai (owner, 2026-11-15)', () => {
  const call = (sub: string, name: string, args: object) => mcpHandler.fetch(
    new Request('https://fleet.test/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
    env, { props: { google_sub: sub, email: 'a@example.com' } } as never);
  const result = async (r: Response) => ((await r.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;

  it('send converts a file\'s text to UTF-8 base64 and passes the rest; both accounts reach fleetd', async () => {
    const frames: Record<string, unknown>[] = [];
    const ws = await connect();
    serve(ws, (f) => { frames.push(f); return { ok: true, data: { note: 'n', data: { parcel: 1 } } }; });
    const page = '<h1>Café ☕</h1>';
    const items = [{ kind: 'text', text: 'hi' }, { kind: 'link', url: 'https://example.com/' }, { kind: 'file', name: 'page.html', text: page }, { kind: 'file', name: 'b.bin', base64: 'AAE=' }];
    expect((await result(await call('owner-sub', 'fleet_parcel_send', { note: 'look', items }))).isError).toBeUndefined();
    await call('second-sub', 'fleet_parcel_send', { to: 'Andrew', note: 'back', items: [] });
    expect(frames.map((f) => [f.google_sub, f.call])).toEqual([['owner-sub', 'parcel_send'], ['second-sub', 'parcel_send']]);
    const sent = (frames[0]!.body as { items: { base64?: string }[] }).items;
    expect(sent[2]).toEqual({ kind: 'file', name: 'page.html', base64: utf8Base64(page) });
    expect(new TextDecoder().decode(Uint8Array.from(atob(sent[2]!.base64!), (c) => c.charCodeAt(0)))).toBe(page);
    expect(sent[3]).toEqual(items[3]);
    expect(frames[1]!.body).toEqual({ to: 'Andrew', note: 'back', items: [] });
    ws.close();
  });

  it('refuses, sending nothing: over the cap (pointing at fleet_upload_link), a git item, a file with both or neither', async () => {
    const frames: unknown[] = [];
    const ws = await connect();
    serve(ws, (f) => { frames.push(f); return { ok: true, data: {} }; });
    const big = await result(await call('owner-sub', 'fleet_parcel_send', { note: 'n', items: [{ kind: 'file', name: 'a.md', text: 'é'.repeat(SEND_MAX_BYTES / 2) }] }));
    expect(big.isError).toBe(true);
    expect(big.content[0]!.text).toMatch(/fleet_upload_link/);
    const git = await result(await call('owner-sub', 'fleet_parcel_send', { note: 'n', items: [{ kind: 'git', name: 'r', bundle_base64: 'eA==' }] }));
    expect(git.content[0]!.text).toMatch(/git/);
    expect((await result(await call('owner-sub', 'fleet_parcel_send', { note: 'n', items: '[]' }))).isError).toBe(true);
    for (const f of [{ kind: 'file', name: 'x', text: 'a', base64: 'YQ==' }, { kind: 'file', name: 'x' }]) {
      expect((await result(await call('owner-sub', 'fleet_parcel_send', { note: 'n', items: [f] }))).isError).toBe(true);
    }
    expect(frames).toEqual([]);
    ws.close();
  });

  it('import maps straight to parcel_import', async () => {
    const frames: Record<string, unknown>[] = [];
    const ws = await connect();
    serve(ws, (f) => { frames.push(f); return { ok: true, data: {} }; });
    await call('second-sub', 'fleet_parcel_import', { parcel: 4, project: 'local/x/app' });
    expect(frames.map((f) => [f.google_sub, f.call, f.body])).toEqual([['second-sub', 'parcel_import', { parcel: 4, project: 'local/x/app' }]]);
    ws.close();
  });
});

describe('the uplink', () => {
  it('refuses a non-upgrade and a wrong key', async () => {
    expect((await worker.fetch('https://fleet.test/uplink')).status).toBe(426);
    const bad = await worker.fetch('https://fleet.test/uplink', { headers: { Upgrade: 'websocket', Authorization: 'Bearer nope' } });
    expect(bad.status).toBe(401);
    const none = await worker.fetch('https://fleet.test/uplink', { headers: { Upgrade: 'websocket' } });
    expect(none.status).toBe(401);
  });

  it('answers offline at once with no socket', async () => {
    expect(await stub().call({ channel: 'connector', google_sub: 's', call: 'status', body: {} }))
      .toEqual({ ok: false, error: { code: 'offline', message: 'fleet offline' } });
  });

  it('round-trips a call through fleetd\'s socket', async () => {
    const ws = await connect();
    let seen: Record<string, unknown> | undefined;
    serve(ws, (f) => { seen = f; return { ok: true, data: { running: 2 } }; });
    const r = await stub().call({ channel: 'connector', google_sub: 'sub-1', call: 'status', body: { x: 1 } });
    expect(r).toEqual({ ok: true, data: { running: 2 } });
    expect(seen).toMatchObject({ channel: 'connector', google_sub: 'sub-1', call: 'status', body: { x: 1 } });
    ws.close();
  });

  it('a new socket replaces the old one', async () => {
    const first = await connect();
    const closed = new Promise<number>((res) => first.addEventListener('close', (e) => res(e.code)));
    const second = await connect();
    expect(await closed).toBe(1012);
    serve(second, () => ({ ok: true, data: 'from second' }));
    expect(await stub().call({ channel: 'web', google_sub: 's', call: 'status', body: {} })).toEqual({ ok: true, data: 'from second' });
    second.close();
  });

  it('a socket that closes fails its pending calls as offline', async () => {
    const ws = await connect();
    ws.addEventListener('message', () => ws.close(1000, 'bye'));
    expect(await stub().call({ channel: 'connector', google_sub: 's', call: 'status', body: {} }))
      .toEqual({ ok: false, error: { code: 'offline', message: 'fleet offline' } });
  });
});

describe('the connector', () => {
  it('/mcp without a token is a 401 pointing at the resource metadata', async () => {
    const r = await worker.fetch('https://fleet.test/mcp', { method: 'POST', body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp');
  });

  it('advertises CIMD and no registration endpoint', async () => {
    const m = await (await worker.fetch('https://fleet.test/.well-known/oauth-authorization-server')).json() as Record<string, unknown>;
    expect(m.client_id_metadata_document_supported).toBe(true);
    expect(m.registration_endpoint).toBeUndefined();
  });
});
