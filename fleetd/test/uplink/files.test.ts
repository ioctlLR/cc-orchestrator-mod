// Item 10's fleetd side (src/uplink/files.ts). Rules pinned here:
// F1 upload_link: `to` omitted → the asker; a key or name of any account, the asker's own included; unknown → 400.
// F2 the pull: each waiting `up/` object becomes a parcel from its uploader (by google_sub) to its `to`, a self-parcel
//    allowed, then is deleted; an unknown uploader or recipient is skipped and left in place; a bad name gets a fallback.
// F3 download_link: a parcel's file only for its sender or recipient; the bytes are PUT to /files/<key>; the call is
//    on the connector channel only, upload_done on the web channel only.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { buildCalls } from '../../src/socket/handlers/index.ts';
import { makeDispatcher } from '../../src/uplink/dispatch.ts';
import { fileCalls, pullUploads, type FilesDeps } from '../../src/uplink/files.ts';
import { writeParcel } from '../../src/socket/handlers/parcels.ts';
import { basicJson } from '../helpers/config-tree.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { closeAllHandlerServers, startHandlerServer, type HandlerHarness } from '../socket/handler-fakes.ts';

afterEach(closeAllHandlerServers);

const OWNER_SUB = 'sub-owner-1';
const SECOND_SUB = 'sub-second-1';
const UUID = '0123abcd-0000-4000-8000-000000000000';

/** A fake Worker's /files routes over a Map. */
function fakeWorker() {
  const objects = new Map<string, { data: Buffer; meta: Record<string, string> }>();
  const seen: { method: string; path: string; auth: string | null }[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    seen.push({ method, path: u.pathname + u.search, auth: new Headers(init.headers).get('Authorization') });
    const key = u.pathname.replace(/^\/files\/?/, '');
    if (method === 'GET' && key === '') {
      const prefix = u.searchParams.get('prefix') ?? '';
      return Response.json({ objects: [...objects].filter(([k]) => k.startsWith(prefix)).map(([k, o]) => ({ key: k, size: o.data.length, meta: o.meta })) });
    }
    if (method === 'GET') return objects.has(key) ? new Response(new Uint8Array(objects.get(key)!.data)) : new Response(null, { status: 404 });
    if (method === 'PUT') { objects.set(key, { data: Buffer.from(init.body as Uint8Array), meta: {} }); return new Response(null, { status: 204 }); }
    if (method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 405 });
  }) as unknown as typeof globalThis.fetch;
  return { objects, seen, fetch };
}

async function setup() {
  const h: HandlerHarness = await startHandlerServer({
    calls: (d) => buildCalls(d as any),
    overlay: { accounts: {
      owner: { ...basicJson('accounts/owner.json'), google_sub: OWNER_SUB },
      second: { ...basicJson('accounts/second.json'), google_sub: SECOND_SUB },
    } },
  });
  const w = fakeWorker();
  const dir = tmpDir('fleetd-files-');
  const files: FilesDeps = { store: h.store, config: h.deps.config, paths: { tasks: join(dir, 'tasks'), parcels: join(dir, 'parcels') }, base: 'https://w.test', key: 'k', fetch: w.fetch };
  const send = makeDispatcher({ config: h.deps.config, server: h.server, own: fileCalls(files), now: () => 0 });
  const call = (call: string, body: Record<string, unknown> = {}, channel = 'connector', sub = OWNER_SUB) =>
    send({ id: 'c1', channel, google_sub: sub, call, body }) as Promise<any>;
  return { h, w, files, call };
}

describe('F1 upload_link', () => {
  it('defaults to the asker, allows self and the other account by name, refuses an unknown one', async () => {
    const { call } = await setup();
    assert.equal((await call('upload_link')).data.data.to, 'owner');
    assert.equal((await call('upload_link', { to: 'owner' })).data.data.to, 'owner');
    assert.equal((await call('upload_link', { to: 'SECOND' })).data.data.to, 'second');
    assert.equal((await call('upload_link', { to: 'nobody' })).error.code, 'bad_request');
  });
});

describe('F2 the upload pull', () => {
  it('makes a parcel per upload, self included, deletes it, and skips strangers', async () => {
    const { h, w, files } = await setup();
    w.objects.set(`up/${UUID}`, { data: Buffer.from('hello'), meta: { sub: OWNER_SUB, to: 'owner', name: 'a.txt', note: 'from the phone' } });
    w.objects.set(`up/${UUID.replace('0123', '4567')}`, { data: Buffer.from('x'), meta: { sub: SECOND_SUB, to: 'owner', name: '../evil' } });
    w.objects.set(`up/${UUID.replace('0123', '89ab')}`, { data: Buffer.from('y'), meta: { sub: 'stranger', to: 'owner', name: 'b' } });
    await pullUploads(files);
    const inbox = h.store.parcels.inbox('owner' as any);
    assert.equal(inbox.length, 2);
    const self = h.store.parcels.get(inbox.find((p) => p.sender === 'owner')!.id)!;
    assert.equal(self.note, 'from the phone');
    assert.deepEqual(self.items.map((i) => [i.kind, i.value, i.bytes]), [['file', 'a.txt', 5]]);
    const other = h.store.parcels.get(inbox.find((p) => p.sender === 'second')!.id)!;
    assert.equal(other.items[0]!.value, 'upload-4567abcd', 'an unsafe name falls back');
    assert.deepEqual([...w.objects.keys()], [`up/${UUID.replace('0123', '89ab')}`], 'pulled ones deleted, the stranger left');
    assert.ok(w.seen.every((s) => s.auth === 'Bearer k'));
  });

  it('upload_done is the web channel\'s, not the connector\'s', async () => {
    const { call } = await setup();
    assert.equal((await call('upload_done', {}, 'connector')).error.code, 'forbidden_peer');
    assert.equal((await call('upload_done', {}, 'web')).data.pulling, true);
  });
});

describe('F3 download_link', () => {
  it('puts a parcel file for its sender or recipient only', async () => {
    const { h, w, files, call } = await setup();
    const id = writeParcel({ store: h.store, parcelsDir: files.paths.parcels }, 'owner' as any, 'owner' as any, 'n', [{ kind: 'file', name: 'f.bin', data: Buffer.from('bytes') }]);
    const r = await call('download_link', { key: `dl/${UUID}`, parcel: id, name: 'f.bin' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.data.ready, true);
    assert.equal(w.objects.get(`dl/${UUID}`)!.data.toString(), 'bytes');
    assert.equal((await call('download_link', { key: `dl/${UUID}`, parcel: id, name: 'f.bin' }, 'connector', SECOND_SUB)).error.code, 'forbidden_peer');
    assert.equal((await call('download_link', { key: `dl/${UUID}`, parcel: id, name: 'nope' })).error.code, 'not_found');
    assert.equal((await call('download_link', { key: `up/${UUID}`, parcel: id, name: 'f.bin' })).error.code, 'bad_request', 'only dl/ keys');
    assert.equal((await call('download_link', { key: `dl/${UUID}`, parcel: id, name: 'f.bin' }, 'web')).error.code, 'forbidden_peer');
  });
});
