// Sub-item 6b: the wire protocol (STEP-1-PLAN §2.6, §3 item 6 → 6b "protocol"; DESIGN §11 channel 1;
// G7). Seams and the server's pinned rules: the header of server.test.ts.
//
// Pinned here (the plan is silent):
// - Every answer is JSON (content-type application/json): `{ ok: true, data }` or
//   `{ ok: false, error: { code, message, ... } }`, status by code: protocol 426, reattach 410,
//   forbidden_peer 403, bad_request 400, not_found 404, conflict 409, not_implemented 501,
//   internal 500, too_large 413.
// - The one route is `POST /v1/<call>`, exactly: another method, another prefix, or an empty or
//   nested call name is 404 (query strings are not tested either way). A name that is not a
//   registered call is 404, including Object.prototype's names (the table is not a plain lookup).
// - The checks run in this order, the first failing one answering: method and path (404) →
//   unknown call (404) → body over 1 MiB (413; the client still gets the answer, so the server
//   reads or drains the rest) → the body is not a JSON object (400) → the peer allowlist, acting
//   calls only (403) → the envelope, every call but attach (410; attach checks its protocol here,
//   426) → a LATER_CALLS call (501) → the call's schema (400) → the handler.
// - The cap is on the body's bytes: exactly 1 MiB (1048576) passes the size check, one byte more
//   does not, with a content-length or chunked.
// - 501's message names the step that implements the call: it contains `step <LATER_CALLS[name]>`.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { LATER_CALLS, PROTOCOL } from '../../src/socket/protocol.ts';
import { tokenCall } from '../../src/socket/handlers/token.ts';
import { PEERS, closeAll, request, startTestServer, stubCalls, type Harness, type Reply } from '../helpers/socket-client.ts';

afterEach(closeAll);

const MiB = 1024 * 1024;

function assertErr(r: Reply, status: number, code: string): void {
  assert.equal(r.status, status, `status (body ${r.text.slice(0, 300)})`);
  assert.match(String(r.headers['content-type']), /^application\/json/);
  assert.equal(r.json?.ok, false);
  assert.equal(r.json?.error?.code, code);
  assert.equal(typeof r.json?.error?.message, 'string');
  assert.ok(r.json.error.message.length > 0);
}

function raw(h: Harness, path: string, body: string | Buffer | undefined, opts: { method?: string; chunked?: boolean } = {}): Promise<Reply> {
  h.peer = PEERS.owner;
  return request(h.socket, { path, body, method: opts.method, chunked: opts.chunked, headers: { 'content-type': 'application/json' } });
}

/** A JSON body naming `attachment`, padded with trailing spaces to exactly `bytes`. */
function padded(attachment: string, bytes: number): string {
  const s = JSON.stringify({ attachment });
  assert.ok(bytes >= s.length);
  return s + ' '.repeat(bytes - s.length);
}

describe('routes', () => {
  it('POST /v1/<call> with a JSON body reaches the call', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const r = await raw(h, '/v1/status', JSON.stringify({ attachment: id }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, data: { call: 'status', acting_account: 'owner' } });
  });

  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    it(`${method} /v1/status → 404 JSON`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      const r = await raw(h, '/v1/status', method === 'GET' ? undefined : JSON.stringify({ attachment: id }), { method });
      assertErr(r, 404, 'not_found');
      assert.equal(h.seen.length, 0);
    });
  }

  for (const path of ['/', '/status', '/v1', '/v1/', '/v2/status', '/v1/status/extra', '/v1//status', '/x/v1/status']) {
    it(`POST ${path} → 404 JSON`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      assertErr(await raw(h, path, JSON.stringify({ attachment: id })), 404, 'not_found');
      assert.equal(h.seen.length, 0);
    });
  }

  for (const name of ['nope', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'Status', 'STATUS']) {
    it(`an unknown call (${name}) → 404 not_found`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      assertErr(await raw(h, `/v1/${name}`, JSON.stringify({ attachment: id })), 404, 'not_found');
    });
  }

  it('an unknown call is 404 before the envelope and the body are looked at', async () => {
    const h = await startTestServer();
    assertErr(await raw(h, '/v1/nope', '{}'), 404, 'not_found');
    assertErr(await raw(h, '/v1/nope', '{'), 404, 'not_found');
  });
});

describe('bodies', () => {
  for (const [what, body] of [['truncated JSON', '{'], ['an array', '[]'], ['null', 'null'], ['a string', '"x"'], ['a number', '1'], ['empty', ''], ['not JSON', 'attachment=x']] as const) {
    it(`a body that is ${what} → 400 bad_request`, async () => {
      const h = await startTestServer();
      assertErr(await raw(h, '/v1/status', body), 400, 'bad_request');
      assert.equal(h.seen.length, 0);
    });
  }

  it('a body that fails the schema → 400 bad_request with the schema\'s message, and no handler runs', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const r = await h.call('approve', { attachment: id, ask: 'seven' });
    assertErr(r, 400, 'bad_request');
    assert.match(r.json.error.message, /ask/, 'the message names the field');
    const extra = await h.call('approve', { attachment: id, ask: 1, scope: 'type', stray: true });
    assertErr(extra, 400, 'bad_request');
    assert.equal(h.seen.length, 0);
  });

  it('a body over 1 MiB with a content-length → 413 too_large', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const r = await raw(h, '/v1/status', padded(id, MiB + 1));
    assertErr(r, 413, 'too_large');
    assert.equal(h.seen.length, 0);
  });

  it('a chunked body over 1 MiB → 413 too_large', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const r = await raw(h, '/v1/status', padded(id, 4 * MiB), { chunked: true });
    assertErr(r, 413, 'too_large');
    assert.equal(h.seen.length, 0);
  });

  it('a body of exactly 1 MiB passes the size check (content-length and chunked)', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    const a = await raw(h, '/v1/status', padded(id, MiB));
    assert.equal(a.status, 200, a.text.slice(0, 300));
    const b = await raw(h, '/v1/status', padded(id, MiB), { chunked: true });
    assert.equal(b.status, 200, b.text.slice(0, 300));
    // And an unknown attachment at the same size fails on the envelope, not the size.
    assertErr(await raw(h, '/v1/status', padded('nope', MiB)), 410, 'reattach');
  });

  it('the size check comes before parsing: an oversized malformed body is 413', async () => {
    const h = await startTestServer();
    assertErr(await raw(h, '/v1/status', '{' + 'x'.repeat(MiB + 10)), 413, 'too_large');
  });

  it('the server keeps serving after a 413', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    assertErr(await raw(h, '/v1/status', padded(id, 2 * MiB)), 413, 'too_large');
    assert.equal((await h.call('status', { attachment: id })).status, 200);
  });
});

describe('status codes', () => {
  const want: Record<string, number> = {
    protocol: 426, reattach: 410, forbidden_peer: 403, bad_request: 400, not_found: 404,
    conflict: 409, not_implemented: 501, internal: 500, too_large: 413,
  };
  for (const [code, status] of Object.entries(want)) {
    it(`a handler's CallError('${code}') → ${status} with its code and message`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      const r = await h.call('raise', { attachment: id, code });
      assertErr(r, status, code);
      assert.equal(r.json.error.message, `raised ${code}`);
    });
  }
});

describe('calls registered for a later step', () => {
  const listed: string[] = [];   // 4k: `token` left LATER_CALLS (served by 4f's handler)

  it('LATER_CALLS is §2.6\'s list, each with a step after 1', () => {
    assert.deepEqual(Object.keys(LATER_CALLS).sort(), [...listed].sort());
    for (const [name, step] of Object.entries(LATER_CALLS)) {
      assert.ok(Number.isInteger(step) && step >= 2, `${name}: step ${step}`);
    }
  });

  for (const name of listed) {
    it(`${name} → 501 not_implemented naming its step`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      const r = await h.call(name, { attachment: id }, PEERS.owner);
      assertErr(r, 501, 'not_implemented');
      const step = LATER_CALLS[name];
      assert.ok(step !== undefined);
      assert.match(r.json.error.message, new RegExp(`\\bstep ${step}\\b`));
      assert.equal(r.json.error.message.includes('\n'), false);
    });
  }

  // 4k: the served `token` call (4f's handler over a stub status) keeps the envelope and allowlist checks.
  const served = {
    calls: (seen: Parameters<typeof stubCalls>[0]) => [...stubCalls(seen), tokenCall({
      config: () => { throw new Error('not reached: the checks refuse first'); },
      tokenStatus: (account: string) => ({ account, present: false, expiring: false }),
    })],
  };

  it('the token call is 410 without a live attachment (the envelope comes first)', async () => {
    const h = await startTestServer(served);
    assertErr(await h.call('token', {}), 410, 'reattach');
    assertErr(await h.call('token', { attachment: 'nope' }), 410, 'reattach');
  });

  it('the token call (acting) is refused to the fleet uid', async () => {
    const h = await startTestServer(served);
    const id = await h.attach({}, PEERS.owner); // the fleet uid cannot attach; the refusal comes before the envelope
    const r = await h.call('token', { attachment: id }, PEERS.fleet);
    assertErr(r, 403, 'forbidden_peer');
    assert.equal(r.json.error.reason, 'fleet-uid');
  });
});

describe('check order', () => {
  it('JSON before the allowlist: malformed approve from the fleet uid is 400', async () => {
    const h = await startTestServer();
    h.peer = PEERS.fleet;
    const r = await request(h.socket, { path: '/v1/approve', body: '{', headers: { 'content-type': 'application/json' } });
    assertErr(r, 400, 'bad_request');
  });

  it('the allowlist before the envelope: approve with no attachment from the fleet uid is 403', async () => {
    const h = await startTestServer();
    const r = await h.call('approve', { ask: 1 }, PEERS.fleet);
    assertErr(r, 403, 'forbidden_peer');
    assert.equal(r.json.error.reason, 'fleet-uid');
  });

  it('the envelope before the schema: a bad approve body with no attachment from the owner is 410', async () => {
    const h = await startTestServer();
    assertErr(await h.call('approve', { ask: 'x' }, PEERS.owner), 410, 'reattach');
  });

  it('attach answers its own protocol (attach has no envelope)', async () => {
    const h = await startTestServer();
    const r = await h.call('attach', { session_id: 's', cwd: '/', account: 'owner', protocol: PROTOCOL });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.protocol, PROTOCOL);
  });
});
