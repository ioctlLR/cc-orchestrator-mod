// Sub-item 6b: attach, the envelope, liveness and detach (STEP-1-PLAN §2.6, §3 item 6 → 6b
// "attach", "envelope", "liveness"; DESIGN §2 chat sessions, §11 channel 1; G6, G7). Seams and the
// server's pinned rules: the header of server.test.ts. Config: socket-client.ts's harness overlay
// (poll_interval_ms 2000, attachment_expiry_polls 3, absolute checkouts under <root>/work).
//
// Pinned here (the plan is silent):
// - attach's body: session_id a non-empty string; cwd an absolute path; account a configured
//   account (another name → 400 bad_request) or absent (G62, attach-account.test.ts); protocol an integer. The protocol is checked first: a
//   body whose `protocol` is an integer outside [MIN_CLIENT_PROTOCOL, PROTOCOL] is 426 `protocol`
//   with `server_protocol: PROTOCOL` whatever else it holds or lacks (an older or newer client's
//   body may have another shape, and the band must still get the one-line message); a missing or
//   non-integer protocol is 400. The body is checked (400) before the claimed account is
//   checked against the peer (403, allowlist.test.ts). A refused attach writes no row.
// - The stored row: the body's session_id, cwd, account and protocol, the mapped project, and
//   peer_uid/peer_pid from the connection's credentials; attached_at = last_poll_at = clock.now().
// - cwd → project (projectForCwd): lexical, no file-system access (fleetd as `fleet` cannot stat
//   the owner's tree, DESIGN §2b). The cwd is normalized (path.posix.normalize, trailing slash
//   dropped); it maps to the project whose checkout equals it or is an ancestor of it on a path
//   component boundary (`/w/scratch2` is not under `/w/scratch`); when checkouts nest, the longest
//   wins. Checkouts are absolute (G33: the project schema requires it and `fleet project add`
//   stores the realpath), so only absolute checkouts are tested.
// - The envelope: anything but a string naming a live attachment (absent, not a string, unknown,
//   detached, expired) is 410 `reattach` with a one-line message. Ruled in the 6b implementation
//   review: also one attached by another uid (row.peer_uid ≠ the peer's), answered exactly as an
//   unknown id.
// - Only attach and poll_wakes set last_poll_at; other calls do not (poll_wakes is the liveness
//   signal, §2.6). poll_wakes answers `{ wakes: [] }` in step 1.
// - Expiry: an attachment silent for more than attachment_expiry_polls × poll_interval_ms
//   (AttachmentRepo.expire's strict bound: exactly at the limit it survives) is expired by the
//   sweeper, which runs at least every poll_interval_ms on the injected clock. An expired
//   attachment stays expired: its poll_wakes is 410 and does not revive it.
// - detach `{ attachment }` answers ok and sets detached_at = now; a second detach is 410.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { MIN_CLIENT_PROTOCOL, PROTOCOL } from '../../src/socket/protocol.ts';
import { projectForCwd } from '../../src/socket/handlers/attach.ts';
import type { ProjectConfig } from '../../src/config/types.ts';
import {
  EXPIRY_POLLS, PEERS, POLL_MS, closeAll, newSessionId, startTestServer, type Harness, type Reply,
} from '../helpers/socket-client.ts';
import { T0 } from '../helpers/store.ts';

afterEach(closeAll);

const LIMIT_MS = EXPIRY_POLLS * POLL_MS;

function assertErr(r: Reply, status: number, code: string): void {
  assert.equal(r.status, status, `status (body ${r.text.slice(0, 300)})`);
  assert.equal(r.json?.ok, false);
  assert.equal(r.json?.error?.code, code);
  assert.equal(typeof r.json?.error?.message, 'string');
  assert.ok(r.json.error.message.length > 0);
  assert.equal(r.json.error.message.includes('\n'), false, 'one line');
}

function attachBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { session_id: newSessionId(), cwd: '/', account: 'owner', protocol: PROTOCOL, ...over };
}

function rowCount(h: Harness): number {
  return Number((h.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }).n);
}

describe('projectForCwd', () => {
  const projects = new Map<string, ProjectConfig>([
    ['local/a/scratch', { key: 'local/a/scratch', account: 'owner', checkout: '/w/scratch' }],
    ['local/a/scratch-two', { key: 'local/a/scratch-two', account: 'owner', checkout: '/w/scratch-two' }],
    ['github/o/nested', { key: 'github/o/nested', account: 'second', checkout: '/w/scratch/vendor/nested' }],
    ['local/a/trail', { key: 'local/a/trail', account: 'owner', checkout: '/t/trail/' }],
    ['local/a/none', { key: 'local/a/none', account: 'owner' }],
  ]);
  const cases: [string, string | null][] = [
    ['/w/scratch', 'local/a/scratch'],
    ['/w/scratch/', 'local/a/scratch'],
    ['/w/scratch/src/deep/dir', 'local/a/scratch'],
    ['/w/scratch/./src', 'local/a/scratch'],
    ['/w/scratch/vendor', 'local/a/scratch'],
    ['/w/scratch/vendor/nested-x', 'local/a/scratch'],
    ['/w/scratch/vendor/nested', 'github/o/nested'],
    ['/w/scratch/vendor/nested/lib', 'github/o/nested'],
    ['/w/scratch-two', 'local/a/scratch-two'],
    ['/w/scratch-two/x', 'local/a/scratch-two'],
    ['/w/scratch/../scratch-two/a', 'local/a/scratch-two'],
    ['/w/scratch2', null],
    ['/w/scratc', null],
    ['/w', null],
    ['/', null],
    ['/t/trail', 'local/a/trail'],
    ['/t/trail/x', 'local/a/trail'],
    ['/t/trailer', null],
  ];
  for (const [cwd, want] of cases) {
    it(`${cwd} → ${want ?? 'null'}`, () => {
      assert.equal(projectForCwd(cwd, projects), want);
    });
  }

  it('an empty project table maps everything to null', () => {
    assert.equal(projectForCwd('/w/scratch', new Map()), null);
  });
});

describe('attach', () => {
  it('returns an attachment id, the project, the protocol and the poll interval, and stores the row', async () => {
    const h = await startTestServer();
    h.clock.advance(5);
    const cwd = join(h.root, 'work', 'scratch', 'src');
    const sid = newSessionId();
    const r = await h.call('attach', attachBody({ session_id: sid, cwd }), PEERS.owner);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    const d = r.json.data;
    assert.equal(typeof d.attachment, 'string');
    assert.ok(d.attachment.length > 0);
    assert.equal(d.project, 'local/afward/scratch');
    assert.equal(d.protocol, PROTOCOL);
    assert.equal(d.poll_interval_ms, POLL_MS, 'from policy.json, not the default');
    const row = h.store.attachments.get(d.attachment);
    assert.ok(row);
    assert.equal(row.session_id, sid);
    assert.equal(row.cwd, cwd);
    assert.equal(row.project, 'local/afward/scratch');
    assert.equal(row.account, 'owner');
    assert.equal(row.protocol, PROTOCOL);
    assert.equal(row.peer_uid, PEERS.owner.uid);
    assert.equal(row.peer_pid, PEERS.owner.pid);
    assert.equal(row.attached_at, T0 + 5);
    assert.equal(row.last_poll_at, T0 + 5);
    assert.equal(row.detached_at, null);
    assert.equal(row.expired_at, null);
  });

  it('maps the cwd through the loaded projects/*.json checkouts', async () => {
    const h = await startTestServer();
    const work = join(h.root, 'work');
    const cases: [string, string | null][] = [
      [join(work, 'scratch'), 'local/afward/scratch'],
      [join(work, 'scratch', 'a', 'b'), 'local/afward/scratch'],
      [join(work, 'scratch-two'), 'local/afward/scratch-two'],
      [join(work, 'scratch', 'vendor', 'nested', 'x'), 'github/o/nested'],
      [join(work, 'scratch2'), null],
      [work, null],
      ['/', null],
    ];
    for (const [cwd, want] of cases) {
      const r = await h.call('attach', attachBody({ cwd }));
      assert.equal(r.status, 200, `${cwd}: ${r.text}`);
      assert.equal(r.json.data.project, want, cwd);
      assert.equal(h.store.attachments.get(r.json.data.attachment)?.project, want);
    }
  });

  it("under --dev the fleet uid attaches for a named account, and the row keeps the peer's credentials", async () => {
    const h = await startTestServer({ dev: true });
    const r = await h.call('attach', attachBody({ account: 'second' }), PEERS.fleet);
    assert.equal(r.status, 200, r.text);
    const row = h.store.attachments.get(r.json.data.attachment);
    assert.ok(row);
    assert.equal(row.account, 'second');
    assert.equal(row.peer_uid, PEERS.fleet.uid);
  });

  it("without --dev the fleet uid may not attach, named account or not: 403 fleet-uid, no row, before the other rules", async () => {
    const h = await startTestServer();
    for (const over of [{ account: 'second' }, { account: 'owner' }, { account: undefined }, { account: 'mallory' }]) {
      const body = attachBody(over);
      for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
      const r = await h.call('attach', body, PEERS.fleet);
      assertErr(r, 403, 'forbidden_peer');
      assert.equal(r.json.error.reason, 'fleet-uid', JSON.stringify(over));
    }
    assert.equal(rowCount(h), 0);
  });

  for (const [what, over] of [
    ['no session_id', { session_id: undefined }],
    ['an empty session_id', { session_id: '' }],
    ['a numeric session_id', { session_id: 7 }],
    ['no cwd', { cwd: undefined }],
    ['a relative cwd', { cwd: 'src/scratch' }],
    ['a ~ cwd', { cwd: '~/src/scratch' }],
    // From fleetd's uid with no account: attach-account.test.ts's rule 4 (nothing resolves the account, G62).
    ['no account', { account: undefined }],
    ['an unknown account', { account: 'mallory' }],
    ['no protocol', { protocol: undefined }],
    ['a string protocol', { protocol: '1' }],
    ['a fractional protocol', { protocol: 1.5 }],
  ] as const) {
    it(`${what} → 400 bad_request, no row`, async () => {
      const h = await startTestServer({ dev: true });
      const body = attachBody(over as Record<string, unknown>);
      for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
      // From the fleet uid under --dev, which may attach for any account, so only the body is in question.
      assertErr(await h.call('attach', body, PEERS.fleet), 400, 'bad_request');
      assert.equal(rowCount(h), 0);
    });
  }
});

describe('protocol bounds', () => {
  it('a protocol-1 client (its body still carries kind) is refused 426 protocol with server_protocol 2, no row', async () => {
    const h = await startTestServer();
    const r = await h.call('attach', { ...attachBody({ protocol: 1 }), kind: 'chat' });
    assertErr(r, 426, 'protocol');
    assert.equal(r.json.error.server_protocol, 2);
    assert.equal(rowCount(h), 0);
  });

  for (const [what, protocol] of [['below MIN_CLIENT_PROTOCOL', MIN_CLIENT_PROTOCOL - 1], ['above PROTOCOL', PROTOCOL + 1], ['far above', 99]] as const) {
    it(`a protocol ${what} → 426 protocol with server_protocol and a one-line message, no row`, async () => {
      const h = await startTestServer();
      const r = await h.call('attach', attachBody({ protocol }));
      assertErr(r, 426, 'protocol');
      assert.equal(r.json.error.server_protocol, PROTOCOL);
      assert.ok(r.json.error.message.length <= 200, 'short enough for the band');
      assert.equal(rowCount(h), 0);
    });
  }

  it('an out-of-range protocol is 426 even when the rest of the body is another shape', async () => {
    const h = await startTestServer();
    for (const body of [{ protocol: PROTOCOL + 1 }, { protocol: MIN_CLIENT_PROTOCOL - 1, sid: 'x', dir: 3 }]) {
      const r = await h.call('attach', body);
      assertErr(r, 426, 'protocol');
      assert.equal(r.json.error.server_protocol, PROTOCOL);
    }
    assert.equal(rowCount(h), 0);
  });

  it('MIN_CLIENT_PROTOCOL and PROTOCOL themselves are accepted', async () => {
    const h = await startTestServer();
    for (const protocol of new Set([MIN_CLIENT_PROTOCOL, PROTOCOL])) {
      const r = await h.call('attach', attachBody({ protocol }));
      assert.equal(r.status, 200, r.text);
      assert.equal(h.store.attachments.get(r.json.data.attachment)?.protocol, protocol);
    }
  });
});

describe('re-attach', () => {
  it('a new session_id (after /clear) makes a new attachment; the old one stays until it expires', async () => {
    const h = await startTestServer();
    const a = await h.attach();
    h.clock.advance(1000);
    const b = await h.attach();
    assert.notEqual(a, b);
    for (const id of [a, b]) {
      const row = h.store.attachments.get(id);
      assert.ok(row);
      assert.equal(row.detached_at, null);
      assert.equal(row.expired_at, null);
    }
    assert.equal((await h.call('poll_wakes', { attachment: a })).status, 200, 'the old one still answers');
    // Only the new chat polls from here on.
    for (let t = 0; t < 2 * LIMIT_MS; t += POLL_MS) {
      h.clock.advance(POLL_MS);
      assert.equal((await h.call('poll_wakes', { attachment: b })).status, 200);
    }
    assert.notEqual(h.store.attachments.get(a)?.expired_at, null, 'the old one expired');
    assert.equal(h.store.attachments.get(b)?.expired_at, null, 'the new one is live');
    assertErr(await h.call('status', { attachment: a }), 410, 'reattach');
    assert.equal((await h.call('status', { attachment: b })).status, 200);
  });

  it('the old one also ends at once by detach, and the new one is unaffected', async () => {
    const h = await startTestServer();
    const a = await h.attach();
    const b = await h.attach();
    assert.equal((await h.call('detach', { attachment: a })).status, 200);
    assertErr(await h.call('status', { attachment: a }), 410, 'reattach');
    assert.equal((await h.call('status', { attachment: b })).status, 200);
  });
});

describe('envelope', () => {
  for (const [what, body] of [
    ['no attachment', {}],
    ['a numeric attachment', { attachment: 1 }],
    ['a null attachment', { attachment: null }],
    ['an empty attachment', { attachment: '' }],
    ['an unknown attachment', { attachment: '00000000-0000-0000-0000-000000000000' }],
  ] as const) {
    for (const name of ['poll_wakes', 'status', 'detach', 'create_task']) {
      it(`${name} with ${what} → 410 reattach`, async () => {
        const h = await startTestServer();
        await h.attach();
        assertErr(await h.call(name, body), 410, 'reattach');
        assert.equal(h.seen.length, 0);
      });
    }
  }

  it('a detached attachment → 410 on every call', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    assert.equal((await h.call('detach', { attachment: id })).status, 200);
    for (const name of ['poll_wakes', 'status', 'create_task', 'approve']) {
      assertErr(await h.call(name, { attachment: id, ask: 1 }), 410, 'reattach');
    }
    assert.equal(h.seen.length, 0);
  });
});

describe('envelope bound to the attaching uid (implementation review)', () => {
  it("another uid's live attachment is answered exactly as an unknown one", async () => {
    const h = await startTestServer();
    const id = await h.attach({}, PEERS.owner);
    for (const name of ['poll_wakes', 'status', 'detach', 'create_task']) {
      const theirs = await h.call(name, { attachment: id }, PEERS.second);
      const unknown = await h.call(name, { attachment: '00000000-0000-0000-0000-000000000000' }, PEERS.second);
      assertErr(theirs, 410, 'reattach');
      assert.deepEqual(theirs.json, unknown.json, `${name}: nothing tells it the id exists`);
    }
    assert.equal(h.seen.length, 0);
    assert.equal(h.store.attachments.get(id)?.detached_at, null);
  });

  it("under --dev the fleet uid uses its own attachments, and not an account uid's", async () => {
    const h = await startTestServer({ dev: true });
    const forSecond = await h.attach({ account: 'second' }, PEERS.fleet);
    const chat = await h.attach({}, PEERS.owner);
    assert.equal((await h.call('poll_wakes', { attachment: forSecond }, PEERS.fleet)).status, 200);
    assertErr(await h.call('poll_wakes', { attachment: chat }, PEERS.fleet), 410, 'reattach');
    assertErr(await h.call('poll_wakes', { attachment: forSecond }, PEERS.owner), 410, 'reattach');
  });
});

describe('liveness', () => {
  it('poll_wakes answers { wakes: [] } and sets last_poll_at to now', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    h.clock.advance(1500);
    const r = await h.call('poll_wakes', { attachment: id });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, data: { wakes: [] } });
    assert.equal(h.store.attachments.get(id)?.last_poll_at, T0 + 1500);
  });

  it('other calls do not count as polls', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    h.clock.advance(1000);
    assert.equal((await h.call('status', { attachment: id })).status, 200);
    assert.equal((await h.call('approve', { attachment: id, ask: 1 })).status, 200);
    assert.equal(h.store.attachments.get(id)?.last_poll_at, T0);
  });

  it('the sweeper expires an attachment silent past attachment_expiry_polls × poll_interval_ms; then its calls get 410', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    h.clock.advance(LIMIT_MS);
    assert.equal(h.store.attachments.get(id)?.expired_at, null, 'exactly at the limit it is still live');
    assert.equal((await h.call('status', { attachment: id })).status, 200);
    h.clock.advance(POLL_MS);
    const exp = h.store.attachments.get(id)?.expired_at;
    assert.ok(exp !== null && exp !== undefined, 'expired within one more interval');
    assert.ok(exp > T0 + LIMIT_MS && exp <= T0 + LIMIT_MS + POLL_MS, `expired_at ${exp - T0}`);
    assertErr(await h.call('status', { attachment: id }), 410, 'reattach');
    assertErr(await h.call('poll_wakes', { attachment: id }), 410, 'reattach');
    assertErr(await h.call('detach', { attachment: id }), 410, 'reattach');
    const row = h.store.attachments.get(id);
    assert.equal(row?.expired_at, exp, 'a late poll does not revive it');
    assert.equal(row?.last_poll_at, T0);
    assert.equal(row?.detached_at, null);
  });

  it('an attachment that polls every interval stays live', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    for (let i = 0; i < 4 * EXPIRY_POLLS; i++) {
      h.clock.advance(POLL_MS);
      assert.equal((await h.call('poll_wakes', { attachment: id })).status, 200, `poll ${i}`);
    }
    assert.equal(h.store.attachments.get(id)?.expired_at, null);
  });

  it('a poll just inside the limit keeps it live for another full limit', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    h.clock.advance(LIMIT_MS - 1);
    assert.equal((await h.call('poll_wakes', { attachment: id })).status, 200);
    h.clock.advance(LIMIT_MS);
    assert.equal(h.store.attachments.get(id)?.expired_at, null);
    h.clock.advance(POLL_MS + 1);
    assert.notEqual(h.store.attachments.get(id)?.expired_at, null);
  });
});

describe('detach', () => {
  it('ends the attachment at once; a second detach is 410', async () => {
    const h = await startTestServer();
    const id = await h.attach();
    h.clock.advance(500);
    const r = await h.call('detach', { attachment: id });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    const row = h.store.attachments.get(id);
    assert.equal(row?.detached_at, T0 + 500);
    assert.equal(row?.expired_at, null);
    assertErr(await h.call('poll_wakes', { attachment: id }), 410, 'reattach');
    assertErr(await h.call('detach', { attachment: id }), 410, 'reattach');
    // The sweeper leaves a detached attachment alone.
    h.clock.advance(3 * LIMIT_MS);
    assert.equal(h.store.attachments.get(id)?.expired_at, null);
  });
});
