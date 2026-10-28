// Sub-item 6b: the peer allowlist (STEP-1-PLAN §2.6 authorizePeer, §3 item 6 → 6b "allowlist",
// §6 "Testing a refused fleet-uid peer"; DESIGN §2b Service, ruled as D-P5; G9, G10). Seams and the
// server's pinned rules: the header of server.test.ts. Three layers, as §6 lays them out:
// authorizePeer on synthetic credentials, the server with an injected peerCred, and one end-to-end
// test with real kernel credentials from a second uid (skipped, with the reason, where
// `unshare --map-auto` is unavailable).
//
//   authorizePeer(peer, accounts, fleetUid, dev):
//     { ok: true, account } | { ok: false, reason: 'fleet-uid' | 'not-an-account' }
//
// Pinned here (the plan is silent on precedence):
// - Only peer.uid is looked at (not gid, not pid).
// - peer.uid === fleetUid and not dev → 'fleet-uid', even when an account's uid is the same (the
//   loader already refuses that config, G9; authorizePeer refuses it on its own as well).
// - peer.uid === fleetUid with dev → the account whose uid it is; with no such account still
//   'fleet-uid'.
// - Otherwise the account whose resolved `uid` equals peer.uid; an account with no uid (unix_user
//   unset or unresolved, G8) matches nothing; no match → 'not-an-account'.
// - On the wire: a refused acting call is 403 `forbidden_peer` with `error.reason` the refusal
//   reason, and its handler never runs. An acting call that is accepted acts for the peer's account
//   (ctx.actingAccount), whatever account the attachment claims.
// - Ruled in the 6b implementation review (2026-10-20): an attachment is bound to the uid that
//   attached it (row.peer_uid). An envelope from another uid is 410 `reattach`, as for an unknown
//   id, after the allowlist (so a refused acting call is still 403). The acting identity still
//   comes from the peer's uid. Three tests here changed for it: "acts for the peer's account
//   whatever the attachment claims" (it used one uid's attachment from another; now under --dev,
//   the one way a peer holds an attachment claiming another account and may act), "non-acting
//   calls from such a uid on an existing attachment" (was 200, now 410), and the end-to-end test
//   (the owner's approve on the second uid's attachment, was 200, now 410).
// - attach (G9; 6c's create_task trusts the attachment's account), after its protocol (426) and
//   body (400) checks:
//   - peer.uid === fleetUid: may claim any configured account (an issue chat runs as `fleet` and
//     attaches for its person). This wins over the next rule, so under --dev, where fleetUid is
//     the owner's uid, the owner may attach for `second`. Narrowed by G62 (attach-account.test.ts):
//     for kind issue:<n> with issue n in the store, the claim must be the issue's account.
//   - else a uid authorizePeer accepts must claim that uid's account: another → 403
//     `forbidden_peer`, no row.
//   - else (neither an account's unix_user nor fleetd's uid) → 403 `forbidden_peer` with reason
//     `not-an-account`, no row. Since an attachment is bound to its uid, such a uid reaches no
//     call but attach: on another's attachment it gets 410.

import { describe, it, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';

import { ACTING_CALLS, PROTOCOL, authorizePeer, type PeerCred } from '../../src/socket/protocol.ts';
import { peerCred } from '../../src/socket/peer.ts';
import type { ResolvedAccount } from '../../src/config/types.ts';
import {
  ACTING_BODIES, OWNER_UID, FLEET_UID, OTHER_UID, PEERS, SECOND_UID, closeAll, newSessionId, startTestServer,
  call, type Harness, type Reply,
} from '../helpers/socket-client.ts';
import { collect, runAsSecondUid, secondUidSkipReason } from '../helpers/userns.ts';
import { T0 } from '../helpers/store.ts';

afterEach(closeAll);

const children: ChildProcess[] = [];
const dirs: string[] = [];
after(() => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function acct(name: string, uid?: number): ResolvedAccount {
  return { name, ...(uid === undefined ? {} : { uid }) } as unknown as ResolvedAccount;
}
const peer = (uid: number, gid = uid, pid = 777): PeerCred => ({ pid, uid, gid });

function assertRefused(r: Reply, reason: 'fleet-uid' | 'not-an-account'): void {
  assert.equal(r.status, 403, `status (body ${r.text.slice(0, 300)})`);
  assert.equal(r.json?.ok, false);
  assert.equal(r.json?.error?.code, 'forbidden_peer');
  assert.equal(r.json?.error?.reason, reason);
}

function rowCount(h: Harness): number {
  return Number((h.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }).n);
}

const STUBBED_ACTING = Object.keys(ACTING_BODIES);

describe('authorizePeer', () => {
  const accounts = [acct('owner', OWNER_UID), acct('second', SECOND_UID), acct('nouid')];

  // 2a rework (G133): project_add acts for the owner; git_stream is an Upgrade route, not a call here.
  it('ACTING_CALLS is §2b\'s list plus project_add', () => {
    assert.deepEqual([...ACTING_CALLS].sort(), ['approve', 'deny', 'grants', 'project_add', 'revoke', 'token']);
  });

  it("an account's uid → that account", () => {
    assert.deepEqual(authorizePeer(peer(OWNER_UID), accounts, FLEET_UID, false), { ok: true, account: 'owner' });
    assert.deepEqual(authorizePeer(peer(SECOND_UID), accounts, FLEET_UID, false), { ok: true, account: 'second' });
  });

  it("fleetd's own uid → fleet-uid", () => {
    assert.deepEqual(authorizePeer(peer(FLEET_UID), accounts, FLEET_UID, false), { ok: false, reason: 'fleet-uid' });
  });

  it('any other uid → not-an-account', () => {
    for (const uid of [OTHER_UID, 0, 65534, OWNER_UID + 100_000]) {
      assert.deepEqual(authorizePeer(peer(uid), accounts, FLEET_UID, false), { ok: false, reason: 'not-an-account' }, `uid ${uid}`);
    }
  });

  it('only the uid counts: an account gid or pid on another uid is not an account', () => {
    assert.deepEqual(authorizePeer(peer(OTHER_UID, OWNER_UID, OWNER_UID), accounts, FLEET_UID, false), { ok: false, reason: 'not-an-account' });
    assert.deepEqual(authorizePeer(peer(FLEET_UID, OWNER_UID), accounts, FLEET_UID, false), { ok: false, reason: 'fleet-uid' });
  });

  it('an account with no resolved uid matches nothing', () => {
    assert.deepEqual(authorizePeer(peer(OTHER_UID), [acct('nouid')], FLEET_UID, false), { ok: false, reason: 'not-an-account' });
    assert.deepEqual(authorizePeer(peer(0), [acct('nouid')], FLEET_UID, false), { ok: false, reason: 'not-an-account' });
  });

  it('without --dev, the fleet uid is refused even when an account has it', () => {
    const same = [acct('owner', FLEET_UID), acct('second', SECOND_UID)];
    assert.deepEqual(authorizePeer(peer(FLEET_UID), same, FLEET_UID, false), { ok: false, reason: 'fleet-uid' });
  });

  it("with --dev and the owner's uid equal to fleetd's, the owner is accepted (G9)", () => {
    const dev = [acct('owner', OWNER_UID), acct('second', SECOND_UID)];
    assert.deepEqual(authorizePeer(peer(OWNER_UID), dev, OWNER_UID, true), { ok: true, account: 'owner' });
  });

  it('with --dev, a fleet uid that is no account is still fleet-uid, and other uids are unchanged', () => {
    assert.deepEqual(authorizePeer(peer(FLEET_UID), accounts, FLEET_UID, true), { ok: false, reason: 'fleet-uid' });
    assert.deepEqual(authorizePeer(peer(OTHER_UID), accounts, FLEET_UID, true), { ok: false, reason: 'not-an-account' });
    assert.deepEqual(authorizePeer(peer(SECOND_UID), accounts, FLEET_UID, true), { ok: true, account: 'second' });
  });

  it('takes any iterable of accounts (a Map\'s values)', () => {
    const m = new Map([['owner', acct('owner', OWNER_UID)], ['second', acct('second', SECOND_UID)]]);
    assert.deepEqual(authorizePeer(peer(SECOND_UID), m.values(), FLEET_UID, false), { ok: true, account: 'second' });
  });

  it('an empty account list refuses everyone', () => {
    assert.deepEqual(authorizePeer(peer(OWNER_UID), [], FLEET_UID, false), { ok: false, reason: 'not-an-account' });
    assert.deepEqual(authorizePeer(peer(FLEET_UID), [], FLEET_UID, false), { ok: false, reason: 'fleet-uid' });
  });
});

describe('the server, with an injected peerCred', () => {
  for (const name of STUBBED_ACTING) {
    it(`${name} from the owner's uid is accepted and acts for the owner`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      const r = await h.call(name, { attachment: id, ...ACTING_BODIES[name] }, PEERS.owner);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.data.acting_account, 'owner');
      assert.equal(h.seen.at(-1)?.actingAccount, 'owner');
    });

    it(`${name} from fleetd's uid → 403 fleet-uid, no handler`, async () => {
      const h = await startTestServer();
      const id = await h.attach({ account: 'owner' }, PEERS.fleet);
      assertRefused(await h.call(name, { attachment: id, ...ACTING_BODIES[name] }, PEERS.fleet), 'fleet-uid');
      assert.equal(h.seen.length, 0);
    });

    it(`${name} from any other uid → 403 not-an-account, no handler`, async () => {
      const h = await startTestServer();
      const id = await h.attach();
      assertRefused(await h.call(name, { attachment: id, ...ACTING_BODIES[name] }, PEERS.other), 'not-an-account');
      assert.equal(h.seen.length, 0);
    });
  }

  it("acts for the peer's account whatever the attachment claims", async () => {
    // Under --dev fleetd's uid is the owner's, so the owner may attach for `second` (the fleet-uid
    // rule) and is still an account when it acts: its approve acts for `owner`, not the claim.
    const h = await startTestServer({ fleetUid: OWNER_UID, dev: true });
    const forSecond = await h.attach({ account: 'second', kind: 'issue:7' }, PEERS.owner);
    const a = await h.call('approve', { attachment: forSecond, ask: 1 }, PEERS.owner);
    assert.equal(a.status, 200, a.text);
    assert.equal(h.seen.at(-1)?.actingAccount, 'owner');
    assert.equal(h.seen.at(-1)?.attachment?.account, 'second');
  });

  it("an acting call on another uid's attachment is 410, not a way to act through it", async () => {
    const h = await startTestServer();
    const forSecond = await h.attach({ account: 'second', kind: 'issue:7' }, PEERS.fleet);
    const forOwner = await h.attach({}, PEERS.owner);
    for (const [id, p] of [[forSecond, PEERS.owner], [forOwner, PEERS.second], [forSecond, PEERS.second]] as const) {
      const r = await h.call('approve', { attachment: id, ask: 1 }, p);
      assert.equal(r.status, 410, `uid ${p.uid}: ${r.text}`);
      assert.equal(r.json?.error?.code, 'reattach');
    }
    assert.equal(h.seen.length, 0);
    // Refused peers are still refused first (403 before the envelope).
    assertRefused(await h.call('approve', { attachment: forOwner, ask: 1 }, PEERS.fleet), 'fleet-uid');
    assertRefused(await h.call('approve', { attachment: forOwner, ask: 1 }, PEERS.other), 'not-an-account');
  });

  it("--dev with the owner's uid as fleetd's uid: the owner's acting calls are accepted (G9)", async () => {
    const h = await startTestServer({ fleetUid: OWNER_UID, dev: true });
    assert.equal(h.cfg.accounts.get('owner')?.uid, OWNER_UID, 'precondition: the dev loader kept the uid');
    const id = await h.attach({}, PEERS.owner);
    for (const name of STUBBED_ACTING) {
      const r = await h.call(name, { attachment: id, ...ACTING_BODIES[name] }, PEERS.owner);
      assert.equal(r.status, 200, `${name}: ${r.text}`);
      assert.equal(h.seen.at(-1)?.actingAccount, 'owner');
    }
  });

  it("without --dev, the owner's uid as fleetd's uid is refused as fleet-uid", async () => {
    // The loader refuses the owner's uid without --dev (G9); the server refuses on its own too:
    // load the config as --dev would, then run the server without it.
    for (const loaderDev of [false, true]) {
      const h = await startTestServer({ fleetUid: OWNER_UID, dev: false, loaderDev });
      const id = await h.attach({ account: 'owner' }, PEERS.owner);
      assertRefused(await h.call('approve', { attachment: id, ask: 1 }, PEERS.owner), 'fleet-uid');
      assert.equal(h.seen.length, 0, `loaderDev ${loaderDev}`);
      await closeAll();
    }
  });

  it('non-acting calls from the fleet uid are accepted (issue chats use the fleet_* tools)', async () => {
    const h = await startTestServer();
    const a = await h.call('attach', { session_id: newSessionId(), cwd: '/', account: 'owner', kind: 'issue:3', protocol: PROTOCOL }, PEERS.fleet);
    assert.equal(a.status, 200, a.text);
    const b = await h.call('attach', { session_id: newSessionId(), cwd: '/', account: 'second', kind: 'chat', protocol: PROTOCOL }, PEERS.fleet);
    assert.equal(b.status, 200, b.text);
    const id = a.json.data.attachment as string;
    for (const [name, body] of [['status', {}], ['create_task', { template: 'linear', input: 'x' }], ['poll_wakes', {}]] as const) {
      const r = await h.call(name, { attachment: id, ...body }, PEERS.fleet);
      assert.equal(r.status, 200, `${name}: ${r.text}`);
    }
    const s = h.seen.filter((x) => x.name === 'status' || x.name === 'create_task');
    assert.equal(s.length, 2);
    for (const x of s) assert.equal(x.actingAccount, undefined, 'the fleet uid is never an acting account');
    assert.equal((await h.call('detach', { attachment: id }, PEERS.fleet)).status, 200);
  });

  it("attach from an account's uid claiming another account → 403, no row", async () => {
    const h = await startTestServer();
    for (const [p, claim] of [[PEERS.owner, 'second'], [PEERS.second, 'owner']] as const) {
      const r = await h.call('attach', { session_id: newSessionId(), cwd: '/', account: claim, kind: 'chat', protocol: PROTOCOL }, p);
      assert.equal(r.status, 403, `uid ${p.uid} claiming ${claim}: ${r.text}`);
      assert.equal(r.json?.error?.code, 'forbidden_peer');
    }
    assert.equal(rowCount(h), 0);
    // Claiming its own account works.
    const ok = await h.call('attach', { session_id: newSessionId(), cwd: '/', account: 'second', kind: 'chat', protocol: PROTOCOL }, PEERS.second);
    assert.equal(ok.status, 200, ok.text);
  });

  it('the body is checked before the claim: a bad body claiming another account is 400, not 403', async () => {
    const h = await startTestServer();
    for (const bad of [{ cwd: 'relative/dir' }, { kind: 'issue:abc' }, { session_id: '' }]) {
      const r = await h.call('attach', { session_id: newSessionId(), cwd: '/', account: 'second', kind: 'chat', protocol: PROTOCOL, ...bad }, PEERS.owner);
      assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${r.text}`);
      assert.equal(r.json?.error?.code, 'bad_request');
    }
    assert.equal(rowCount(h), 0);
  });

  it('attach from a uid that is neither an account nor fleetd → 403 not-an-account, no row', async () => {
    const h = await startTestServer();
    for (const account of ['owner', 'second']) {
      for (const kind of ['chat', 'issue:5']) {
        const r = await h.call('attach', { session_id: newSessionId(), cwd: '/', account, kind, protocol: PROTOCOL }, PEERS.other);
        assertRefused(r, 'not-an-account');
      }
    }
    assert.equal(rowCount(h), 0);
  });

  it("non-acting calls from such a uid on another's attachment are 410, and touch nothing", async () => {
    const h = await startTestServer();
    const id = await h.attach({}, PEERS.owner);
    h.clock.advance(1000);
    for (const [name, body] of [['status', {}], ['create_task', { template: 'linear' }], ['poll_wakes', {}], ['detach', {}]] as const) {
      const r = await h.call(name, { attachment: id, ...body }, PEERS.other);
      assert.equal(r.status, 410, `${name}: ${r.text}`);
      assert.equal(r.json?.error?.code, 'reattach');
    }
    assert.equal(h.seen.length, 0);
    const row = h.store.attachments.get(id);
    assert.equal(row?.last_poll_at, T0, 'poll_wakes from another uid is not a poll');
    assert.equal(row?.detached_at, null, 'detach from another uid does not detach');
    assert.equal((await h.call('status', { attachment: id }, PEERS.owner)).status, 200, 'its own uid still uses it');
  });

  it("--dev with the owner's uid as fleetd's: the fleet-uid rule wins, so the owner may attach for second", async () => {
    const h = await startTestServer({ fleetUid: OWNER_UID, dev: true });
    const r = await h.call('attach', { session_id: newSessionId(), cwd: '/', account: 'second', kind: 'issue:9', protocol: PROTOCOL }, PEERS.owner);
    assert.equal(r.status, 200, r.text);
    const row = h.store.attachments.get(r.json.data.attachment);
    assert.equal(row?.account, 'second');
    assert.equal(row?.peer_uid, OWNER_UID);
    // Its acting calls still act for the owner, the peer's account.
    const a = await h.call('approve', { attachment: r.json.data.attachment, ask: 1 }, PEERS.owner);
    assert.equal(a.status, 200, a.text);
    assert.equal(h.seen.at(-1)?.actingAccount, 'owner');
  });
});

describe('end to end with real credentials (two uids, one login)', () => {
  const skip = secondUidSkipReason();
  if (skip) process.stderr.write(`allowlist end to end skipped: ${skip}\n`);

  /** A world-searchable dir under /tmp: the second uid cannot traverse the owner's 0750 home (§0). */
  function worldDir(): string {
    const d = mkdtempSync('/tmp/fleet-6b-');
    chmodSync(d, 0o711);
    dirs.push(d);
    return d;
  }

  /** The second uid's outer uid, as SO_PEERCRED reports it to a server in this namespace. */
  async function probeSecondUid(dir: string): Promise<number> {
    const sock = join(dir, 'probe.sock');
    let uid: number | undefined;
    let err: unknown;
    const server = net.createServer((s) => {
      try { uid = peerCred(s).uid; } catch (e) { err = e; }
      s.end('x');
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve); });
    chmodSync(sock, 0o666);
    try {
      const child = runAsSecondUid(
        `const s = require('net').connect(process.env.SOCK);
         s.on('data', () => process.exit(0));
         s.on('error', (e) => { process.stderr.write(e.message); process.exit(2); });
         setTimeout(() => process.exit(3), 10000);`,
        { SOCK: sock },
      );
      children.push(child);
      const out = await collect(child);
      assert.equal(out.code, 0, `probe client failed: ${out.stderr}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (err) throw err;
    assert.ok(uid !== undefined);
    return uid;
  }

  const CLIENT = (protocol: number): string => `
    const http = require('http');
    const sock = process.env.SOCK;
    function call(name, body) {
      return new Promise((resolve, reject) => {
        const b = JSON.stringify(body);
        const r = http.request({ socketPath: sock, method: 'POST', path: '/v1/' + name, agent: false,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) } }, (res) => {
          let t = ''; res.setEncoding('utf8');
          res.on('data', (d) => { t += d; });
          res.on('end', () => resolve({ status: res.statusCode, body: t }));
        });
        r.on('error', reject);
        r.end(b);
      });
    }
    (async () => {
      const attach = await call('attach', { session_id: 'second-uid', cwd: '/', account: 'owner', kind: 'chat', protocol: ${protocol} });
      let id; try { id = JSON.parse(attach.body).data.attachment; } catch {}
      const approve = await call('approve', { attachment: id, ask: 1 });
      const approveBare = await call('approve', { ask: 1 });
      process.stdout.write(JSON.stringify({ uid: process.getuid(), attach, approve, approveBare }));
    })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(2); });
  `;

  it("a fleet-uid peer is refused and an account's unix_user is accepted", { skip, timeout: 60_000 }, async () => {
    const dir = worldDir();
    const fleetUid = await probeSecondUid(dir);
    const me = process.getuid!();
    assert.notEqual(fleetUid, me, 'precondition: the second uid is not ours');

    const h = await startTestServer({
      fleetUid, dev: false, peerCred,
      users: { afward: me, sam: 1_234_567 },
      socketPath: () => join(dir, 'fleetd.sock'),
    });
    assert.equal(h.cfg.accounts.get('owner')?.uid, me, 'precondition: the owner resolves to our uid');
    chmodSync(h.socket, 0o666); // this test only: the second uid is not in our group

    const child = runAsSecondUid(CLIENT(PROTOCOL), { SOCK: h.socket });
    children.push(child);
    const out = await collect(child);
    assert.equal(out.code, 0, `second-uid client failed: ${out.stderr}`);
    type Res = { status: number; body: string };
    const res = JSON.parse(out.stdout) as { uid: number; attach: Res; approve: Res; approveBare: Res };

    // Its non-acting attach is accepted, and recorded with its real (outer) uid.
    assert.equal(res.attach.status, 200, res.attach.body);
    const theirs = JSON.parse(res.attach.body).data.attachment as string;
    assert.equal(h.store.attachments.get(theirs)?.peer_uid, fleetUid);
    // Its approve is refused as the fleet uid, with and without an attachment.
    for (const r of [res.approve, res.approveBare]) {
      assert.equal(r.status, 403, r.body);
      const j = JSON.parse(r.body);
      assert.equal(j.error.code, 'forbidden_peer');
      assert.equal(j.error.reason, 'fleet-uid');
    }
    assert.equal(h.seen.length, 0, 'no handler ran for the second uid');

    // The test's own process (the owner's unix_user) reaches the handler on its own attachment;
    // on the second uid's it is told to reattach (an attachment is bound to its uid).
    const mine = await call(h.socket, 'attach', { session_id: newSessionId(), cwd: '/', account: 'owner', kind: 'chat', protocol: PROTOCOL });
    assert.equal(mine.status, 200, mine.text);
    const r = await call(h.socket, 'approve', { attachment: mine.json.data.attachment as string, ask: 1 });
    assert.equal(r.status, 200, r.text);
    const s = h.seen.at(-1);
    assert.equal(s?.name, 'approve');
    assert.equal(s?.actingAccount, 'owner');
    assert.equal(s?.peer.uid, me);
    assert.equal(s?.peer.pid, process.pid);
    const onTheirs = await call(h.socket, 'approve', { attachment: theirs, ask: 1 });
    assert.equal(onTheirs.status, 410, onTheirs.text);
    assert.equal(onTheirs.json?.error?.code, 'reattach');
    assert.equal(h.seen.length, 1);
  });
});
