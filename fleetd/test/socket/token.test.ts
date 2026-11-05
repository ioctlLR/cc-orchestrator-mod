// Sub-item 4f: the socket `token` call (STEP-2-PLAN §3 Item 4 4f; G440; DESIGN §8 "`/fleet token` shows status
// and expiry only and never accepts a token", §2b Service).
//
// Rules for src/socket/handlers/token.ts, tokenCall(deps):
//   - deps: { config: () => FleetConfig; tokenStatus: (account) => TokenStatus }. The handler reads no file:
//     it calls deps.tokenStatus once per account it answers (4k builds that function from token.ts).
//   - Registered as name 'token', acting: true (ACTING_CALLS has it). The server refuses an acting call from a
//     peer that is not an account's uid, so a fleet-uid peer gets 403 and no status.
//   - Schema: strict and empty, z.strictObject({}). No field accepts a token or names an account; a body
//     carrying either is 400 and the reply text never echoes the value.
//   - Which account: an acting call, so the PEER's account, ctx.actingAccount (common.ts peerAccount), never
//     the attachment's. (They differ only under --dev, where fleetd's uid is an account's and may attach for
//     anyone: the test "scoped by the peer" tells them apart.)
//   - Reply data: { accounts: TokenStatus[] }, sorted by account name, each exactly as deps.tokenStatus
//     returned it. A non-engineer peer gets only its own account; the engineer (engineer: true) gets every
//     configured account's.
// LATER_CALLS reserves the name `token` (501) until 4k registers this handler and removes it there, and the
// server refuses to register a reserved name; so the server-driven tests below register the spec under
// AS = 'token_4f' (same schema, acting flag and handler). 4k's wiring test covers the real name.
// The harness config: owner (engineer, uid OWNER_UID) and second (uid SECOND_UID); one test overlays a third
// account, alice (no unix_user), to pin the sort. The handler module is
// imported dynamically per test, so this file loads before token.ts exists.

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { TokenStatus } from '../../src/anthropic/token.ts';
import { PEERS, SECOND_UID, type Reply } from '../helpers/socket-client.ts';
import { basicJson } from '../helpers/config-tree.ts';
import { closeAllHandlerServers, startHandlerServer, type HandlerHarness, type HandlerHarnessOpts } from './handler-fakes.ts';

const FAKE = 'sk-ant-oat01-FAKE-test-token';
const SET_AT = Date.UTC(2026, 9, 27);
/** The name the spec is served under here (see the header). */
const AS = 'token_4f';

/** What the fake deps.tokenStatus returns for each account; second's carries a down reason. */
function fakeStatus(account: string): TokenStatus {
  return account === 'second'
    ? { account, present: false, expiring: false, down: 'auth: token rejected' }
    : { account, present: true, setAt: SET_AT, expiresAt: SET_AT + 365 * 86_400_000, expiring: false };
}

async function start(opts: Omit<HandlerHarnessOpts, 'calls'> = {}): Promise<{ h: HandlerHarness; asked: string[] }> {
  const { tokenCall } = await import('../../src/socket/handlers/token.ts');
  const asked: string[] = [];
  const h = await startHandlerServer({
    ...opts,
    calls: (d) => [{ ...tokenCall({ config: d.config, tokenStatus: (a) => { asked.push(a); return fakeStatus(a); } }), name: AS }],
  });
  return { h, asked };
}

/** Run fn with process.stderr.write captured (the logger's sink); returns what was written. */
async function stderrOf(fn: () => Promise<void>): Promise<string> {
  const orig = process.stderr.write.bind(process.stderr);
  let written = '';
  (process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
    written += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    (rest.find((r) => typeof r === 'function') as (() => void) | undefined)?.();
    return true;
  };
  try { await fn(); } finally { (process.stderr as { write: unknown }).write = orig; }
  return written;
}

function ok(r: Reply): any {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json?.ok, true, r.text);
  return r.json.data;
}

function refused(r: Reply, status: number, code: string): void {
  assert.equal(r.status, status, r.text);
  assert.equal(r.json?.ok, false, r.text);
  assert.equal(r.json?.error?.code, code, r.text);
}

afterEach(closeAllHandlerServers);

describe('token (token.ts)', () => {
  it('is registered as token, acting', async () => {
    const { h } = await start();
    const { tokenCall } = await import('../../src/socket/handlers/token.ts');
    const spec = tokenCall({ config: h.deps.config, tokenStatus: fakeStatus });
    assert.equal(spec.name, 'token');
    assert.equal(spec.acting, true);
  });

  it("the engineer (owner) gets every account's status, sorted by name", async () => {
    const { h, asked } = await start();
    const data = ok(await h.callAs(await h.attach(), AS, {}));
    assert.deepEqual(data, { accounts: [fakeStatus('owner'), fakeStatus('second')] });
    assert.deepEqual([...asked].sort(), ['owner', 'second']);
  });

  it('the sort is by name, not config order: an overlaid alice comes first', async () => {
    const alice = basicJson('accounts/second.json');
    delete alice.unix_user;
    const { h } = await start({ overlay: { accounts: { alice } } });
    const data = ok(await h.callAs(await h.attach(), AS, {}));
    assert.deepEqual(data.accounts.map((s: TokenStatus) => s.account), ['alice', 'owner', 'second']);
  });

  it('a non-engineer (second) gets only her own account, down reason included', async () => {
    const { h, asked } = await start();
    const a = await h.attach({ account: 'second' }, PEERS.second);
    const data = ok(await h.callAs(a, AS, {}, PEERS.second));
    assert.deepEqual(data, { accounts: [fakeStatus('second')] });
    assert.deepEqual(asked, ['second']);
  });

  it("is scoped by the peer's account, not the attachment's (--dev: fleetd's uid is second's)", async () => {
    const { h, asked } = await start({ fleetUid: SECOND_UID, dev: true });
    const a = await h.attach({ account: 'owner' }, PEERS.second);
    const data = ok(await h.callAs(a, AS, {}, PEERS.second));
    assert.deepEqual(data, { accounts: [fakeStatus('second')] });
    assert.deepEqual(asked, ['second']);
  });

  it("a fleet-uid peer is refused 403 and no status is read", async () => {
    const { h, asked } = await start();
    const a = await h.attach({ account: 'owner' }); // the fleet uid cannot attach; the refusal comes before the envelope
    refused(await h.callAs(a, AS, {}, PEERS.fleet), 403, 'forbidden_peer');
    assert.deepEqual(asked, []);
  });

  it('a body carrying a token is 400 and the reply never echoes it', async () => {
    const { h, asked } = await start();
    const a = await h.attach();
    const written = await stderrOf(async () => {
      for (const body of [{ token: FAKE }, { set: FAKE }, { value: { token: FAKE } }]) {
        const r = await h.callAs(a, AS, body);
        refused(r, 400, 'bad_request');
        assert.ok(!r.text.includes(FAKE), `echoed: ${r.text}`);
      }
    });
    assert.ok(!written.includes(FAKE), 'not logged either');
    assert.deepEqual(asked, []);
  });

  it('there is no account selector: { account } is 400', async () => {
    const { h } = await start();
    refused(await h.callAs(await h.attach(), AS, { account: 'owner' }), 400, 'bad_request');
  });
});
