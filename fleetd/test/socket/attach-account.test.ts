// Sub-item F4: attach with `account` optional, and the project's target in the reply
// (STEP-4-PLAN §3 F4, §2.2 "attach"; G62, G63; DESIGN §2b Service, §11 channel 1, §11a issue-chat
// launch line). Extends test/socket/attach.test.ts and allowlist.test.ts. Their pins still hold,
// except that fleetd's uid may no longer claim any account for an in-store issue (rule 1). Harness: test/helpers/socket-client.ts
// (owner = OWNER_UID, second = SECOND_UID, fleetd = FLEET_UID; projects under <root>/work; the
// basic fixture's local/afward/scratch.merge.json has target "main").
//
// Seams (all in existing files; no new export is needed by these tests):
//   src/socket/protocol.ts
//     AttachReq { session_id; cwd; account?: AccountName; kind: 'chat' | `issue:${string}`; protocol }
//     AttachRes { attachment; project: ProjectKey | null; project_target: string | null; protocol; poll_interval_ms }
//     PROTOCOL stays 1 (both changes are additive).
//   src/socket/handlers/attach.ts: attachCall(deps) with the schema's `account` optional; the issue
//     is read with deps.store.issues.get(n) (IssueRow.account).
//
// Pinned here:
// - Which account (G62; orchestrator ruling on review):
//   1. kind issue:<n> with issue n in the store: the attachment's account is the issue's account,
//      whoever the peer is and whether or not `account` is given. A given `account` that differs
//      from the issue's → 403 forbidden_peer, no row. The peer is then checked against that
//      account as in step 1 (G9): fleetd's uid is accepted for any account (also under --dev,
//      where fleetUid is the owner's uid); an account's uid only for its own account, so an
//      account's uid naming the other account's issue, with or without `account`, → 403, no row.
//      A resolved issue is accepted like an open one (closing is DESIGN §15 N-P4's lifecycle).
//   2. kind issue:<n> with n NOT in the store: from an account's uid → 400 bad_request whose
//      message names `issue`, no row (with or without `account`). From fleetd's uid with an
//      `account` given: accepted unchecked, as in step 1 (attach.test.ts, allowlist.test.ts);
//      with none → rule 4.
//   3. kind chat with no `account`: the account authorizePeer accepts for the peer
//      (ctx.actingAccount): an account's own uid, or fleetd's uid under --dev.
//   4. else, for fleetd's uid (non-dev, kind chat, or an unknown issue) with no `account` → 400
//      bad_request whose message names `account`, no row.
//   5. a uid that is neither an account nor fleetd's → 403 forbidden_peer, reason not-an-account,
//      no row (as with an account given).
//   The resolved account is stored on the row exactly as a given one would be.
// - Order (review ruling): rule 5 first, whatever account, kind or issue the body names; then a
//   given `account` checked against an account's uid (403, before any issue lookup, so even for
//   an unknown issue); then the issue lookup (rules 1, 2); then rules 3, 4. Under --dev, fleetd's
//   uid with an unknown issue and no account is rule 4's 400 (it does not fall back to rule 3).
//   A given account matching an in-store issue's account is accepted (200).
// - A given account is checked as in step 1 (unchanged): an account's uid claiming another → 403.
// - `account: ""` stays 400 bad_request (the mod omits the key when its userConfig is empty).
// - project_target (G63): the mapped project's merge.json `target` (cfg.projects.get(p).merge
//   .target); null when the cwd maps to no project or the project has no merge.json. Always
//   present in the reply (an own key, null included). It follows the same longest-checkout
//   project the reply's `project` names.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { PROTOCOL } from '../../src/socket/protocol.ts';
import {
  OWNER_UID, PEERS, closeAll, newSessionId, startTestServer, type Harness, type Reply,
} from '../helpers/socket-client.ts';

afterEach(closeAll);

/** An attach body with no account key at all. */
function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { session_id: newSessionId(), cwd: '/', kind: 'chat', protocol: PROTOCOL, ...over };
}

function rowCount(h: Harness): number {
  return Number((h.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }).n);
}

function ok(r: Reply): Record<string, any> {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json?.ok, true);
  return r.json.data;
}

function assertErr(r: Reply, status: number, code: string): void {
  assert.equal(r.status, status, `status (body ${r.text.slice(0, 300)})`);
  assert.equal(r.json?.ok, false);
  assert.equal(r.json?.error?.code, code);
  assert.equal(typeof r.json?.error?.message, 'string');
  assert.equal(r.json.error.message.includes('\n'), false, 'one line');
}

/** A standalone issue for `account`; returns its id. */
function issueFor(h: Harness, account: string, key = `k-${account}-${newSessionId()}`): number {
  return h.store.issues.raise({ account, kind: 'parcel', standalone_key: key, title: 'A parcel arrived', text: 'from owner' });
}

/** A valid merge.json with the given target (the basic fixture's, retargeted). */
function mergeJson(target: string): Record<string, unknown> {
  return {
    target, unit_test: 'npm test', ecosystems: ['npm'], inputs: ['package.json'], build_scripts: [],
    network_exceptions: [], land: 'pr', remote: 'origin', ci_checks: ['test'], approval: 'report',
  };
}

describe('attach with no account (G62)', () => {
  it("an account's uid attaches for its own account", async () => {
    const h = await startTestServer();
    for (const [p, want] of [[PEERS.owner, 'owner'], [PEERS.second, 'second']] as const) {
      const d = ok(await h.call('attach', body(), p));
      const row = h.store.attachments.get(d.attachment);
      assert.equal(row?.account, want, `uid ${p.uid}`);
      assert.equal(row?.peer_uid, p.uid);
      assert.equal(row?.kind, 'chat');
    }
  });

  it("fleetd's uid with kind issue:<n> attaches for the issue's account", async () => {
    const h = await startTestServer();
    for (const account of ['second', 'owner']) {
      const n = issueFor(h, account);
      const d = ok(await h.call('attach', body({ kind: `issue:${n}` }), PEERS.fleet));
      const row = h.store.attachments.get(d.attachment);
      assert.equal(row?.account, account);
      assert.equal(row?.kind, 'issue');
      assert.equal(row?.issue, n);
      assert.equal(row?.peer_uid, PEERS.fleet.uid);
    }
  });

  it("an account's uid with its own issue:<n> attaches for its account", async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'owner');
    const d = ok(await h.call('attach', body({ kind: `issue:${n}` }), PEERS.owner));
    const row = h.store.attachments.get(d.attachment);
    assert.equal(row?.account, 'owner');
    assert.equal(row?.issue, n);
  });

  it('account "" stays 400 bad_request, no row', async () => {
    const h = await startTestServer();
    assertErr(await h.call('attach', body({ account: '' }), PEERS.owner), 400, 'bad_request');
    assert.equal(rowCount(h), 0);
  });
});

describe('kind issue:<n>: the issue fixes the account (review ruling)', () => {
  it("fleetd's uid giving account 'owner' for second's issue → 403, no row", async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'second');
    assertErr(await h.call('attach', body({ account: 'owner', kind: `issue:${n}` }), PEERS.fleet), 403, 'forbidden_peer');
    assert.equal(rowCount(h), 0);
  });

  it("the owner's uid naming second's issue with no account → 403, no row", async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'second');
    assertErr(await h.call('attach', body({ kind: `issue:${n}` }), PEERS.owner), 403, 'forbidden_peer');
    assert.equal(rowCount(h), 0);
  });

  it("the owner's uid naming second's issue with account 'owner' → 403, no row", async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'second');
    assertErr(await h.call('attach', body({ account: 'owner', kind: `issue:${n}` }), PEERS.owner), 403, 'forbidden_peer');
    assert.equal(rowCount(h), 0);
  });

  it("an account's uid naming an issue the store does not have → 400 naming issue, no row", async () => {
    const h = await startTestServer();
    issueFor(h, 'owner');
    for (const b of [body({ kind: 'issue:999' }), body({ account: 'owner', kind: 'issue:999' })]) {
      const r = await h.call('attach', b, PEERS.owner);
      assertErr(r, 400, 'bad_request');
      assert.match(r.json.error.message, /issue/);
    }
    assert.equal(rowCount(h), 0);
  });

  it("a given account matching the in-store issue's account → 200", async () => {
    const h = await startTestServer();
    const s = issueFor(h, 'second');
    const o = issueFor(h, 'owner');
    for (const [b, p, want, n] of [
      [body({ account: 'second', kind: `issue:${s}` }), PEERS.fleet, 'second', s],
      [body({ account: 'owner', kind: `issue:${o}` }), PEERS.owner, 'owner', o],
    ] as const) {
      const row = h.store.attachments.get(ok(await h.call('attach', b, p)).attachment);
      assert.equal(row?.account, want);
      assert.equal(row?.issue, n);
    }
  });

  it('an issue whose account is no longer configured → 400 naming issue, no row', async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'departed');
    const res = await h.call('attach', body({ kind: `issue:${n}` }), PEERS.fleet);
    assertErr(res, 400, 'bad_request');
    assert.match(JSON.stringify(res), /issue/);
    assert.equal(rowCount(h), 0);
  });

  it('a resolved issue is accepted, for its account', async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'second');
    h.store.issues.resolve(n);
    assert.equal(h.store.issues.get(n)?.state, 'resolved', 'precondition');
    const d = ok(await h.call('attach', body({ kind: `issue:${n}` }), PEERS.fleet));
    const row = h.store.attachments.get(d.attachment);
    assert.equal(row?.account, 'second');
    assert.equal(row?.issue, n);
  });
});

describe('check order (review ruling)', () => {
  it('a uid that is neither an account nor fleetd → 403 not-an-account first, whatever account, kind or issue', async () => {
    const h = await startTestServer();
    const s = issueFor(h, 'second');
    for (const over of [
      {}, { account: 'owner' }, { kind: 'issue:999' }, { account: 'second', kind: 'issue:999' },
      { kind: `issue:${s}` }, { account: 'owner', kind: `issue:${s}` }, { account: 'second', kind: `issue:${s}` },
    ]) {
      const r = await h.call('attach', body(over), PEERS.other);
      assertErr(r, 403, 'forbidden_peer');
      assert.equal(r.json.error.reason, 'not-an-account', JSON.stringify(over));
    }
    assert.equal(rowCount(h), 0);
  });

  it("an account's uid with a mismatched account → 403 before the issue lookup, even for an unknown issue", async () => {
    const h = await startTestServer();
    const s = issueFor(h, 'second');
    for (const kind of ['issue:999', `issue:${s}`, 'chat']) {
      assertErr(await h.call('attach', body({ account: 'second', kind }), PEERS.owner), 403, 'forbidden_peer');
    }
    assert.equal(rowCount(h), 0);
  });

  it("--dev: fleetd's uid with an unknown issue and no account → 400, no row", async () => {
    const h = await startTestServer({ fleetUid: OWNER_UID, dev: true });
    issueFor(h, 'second');
    const r = await h.call('attach', body({ kind: 'issue:999' }), PEERS.owner);
    assertErr(r, 400, 'bad_request');
    assert.equal(rowCount(h), 0);
  });
});

describe('attach with no account (G62), continued', () => {

  it("fleetd's uid with kind chat resolves nothing → 400 naming account, no row", async () => {
    const h = await startTestServer();
    const r = await h.call('attach', body(), PEERS.fleet);
    assertErr(r, 400, 'bad_request');
    assert.match(r.json.error.message, /account/);
    assert.equal(rowCount(h), 0);
  });

  it("fleetd's uid with an issue the store does not have → 400 naming account, no row", async () => {
    const h = await startTestServer();
    issueFor(h, 'second');
    const r = await h.call('attach', body({ kind: 'issue:999' }), PEERS.fleet);
    assertErr(r, 400, 'bad_request');
    assert.match(r.json.error.message, /account/);
    assert.equal(rowCount(h), 0);
  });

  it('a uid that is neither an account nor fleetd → 403 not-an-account, no row', async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'second');
    for (const kind of ['chat', `issue:${n}`]) {
      const r = await h.call('attach', body({ kind }), PEERS.other);
      assertErr(r, 403, 'forbidden_peer');
      assert.equal(r.json.error.reason, 'not-an-account');
    }
    assert.equal(rowCount(h), 0);
  });

  it("--dev (fleetd's uid is the owner's): chat → the owner; issue:<n> → the issue's account", async () => {
    const h = await startTestServer({ fleetUid: OWNER_UID, dev: true });
    const chat = ok(await h.call('attach', body(), PEERS.owner));
    assert.equal(h.store.attachments.get(chat.attachment)?.account, 'owner');
    const n = issueFor(h, 'second');
    const issue = ok(await h.call('attach', body({ kind: `issue:${n}` }), PEERS.owner));
    const row = h.store.attachments.get(issue.attachment);
    assert.equal(row?.account, 'second', 'the issue wins over the uid, as the fleet-uid rule does');
    assert.equal(row?.issue, n);
  });

  it('a given account is still checked against the peer (step 1, unchanged)', async () => {
    const h = await startTestServer();
    const r = await h.call('attach', body({ account: 'second' }), PEERS.owner);
    assertErr(r, 403, 'forbidden_peer');
    assert.equal(rowCount(h), 0);
    const d = ok(await h.call('attach', body({ account: 'owner' }), PEERS.owner));
    assert.equal(h.store.attachments.get(d.attachment)?.account, 'owner');
  });

  it('an attachment whose account was resolved works like any other: the envelope accepts it from its uid', async () => {
    const h = await startTestServer();
    const n = issueFor(h, 'second');
    const d = ok(await h.call('attach', body({ kind: `issue:${n}` }), PEERS.fleet));
    assert.equal((await h.call('poll_wakes', { attachment: d.attachment }, PEERS.fleet)).status, 200);
    assert.equal((await h.call('status', { attachment: d.attachment }, PEERS.fleet)).status, 200);
    assert.equal(h.seen.at(-1)?.attachment?.account, 'second');
  });
});

describe('project_target in the reply (G63)', () => {
  // An account is given here, so these fail only on project_target.
  const overlay = { merge: { 'github/o/nested': mergeJson('develop') } };

  it("is the mapped project's merge.json target", async () => {
    const h = await startTestServer({ overlay });
    assert.equal(h.cfg.projects.get('local/afward/scratch')?.merge?.target, 'main', 'precondition: the fixture merge.json');
    assert.equal(h.cfg.projects.get('github/o/nested')?.merge?.target, 'develop', 'precondition: the overlay merge.json');
    const work = join(h.root, 'work');
    const d = ok(await h.call('attach', body({ account: 'owner', cwd: join(work, 'scratch', 'src') }), PEERS.owner));
    assert.equal(d.project, 'local/afward/scratch');
    assert.equal(d.project_target, 'main');
  });

  it('follows the longest checkout when checkouts nest', async () => {
    const h = await startTestServer({ overlay });
    const cwd = join(h.root, 'work', 'scratch', 'vendor', 'nested', 'lib');
    const d = ok(await h.call('attach', body({ account: 'second', cwd }), PEERS.second));
    assert.equal(d.project, 'github/o/nested');
    assert.equal(d.project_target, 'develop');
  });

  it('is null for a project with no merge.json', async () => {
    const h = await startTestServer();
    assert.equal(h.cfg.projects.get('local/afward/scratch-two')?.merge, undefined, 'precondition');
    const d = ok(await h.call('attach', body({ account: 'owner', cwd: join(h.root, 'work', 'scratch-two') }), PEERS.owner));
    assert.equal(d.project, 'local/afward/scratch-two');
    assert.ok(Object.hasOwn(d, 'project_target'), 'present, as null');
    assert.equal(d.project_target, null);
  });

  it("is null when the cwd maps to no project (an issue chat's neutral folder)", async () => {
    const h = await startTestServer({ overlay });
    const n = issueFor(h, 'second');
    for (const [b, p] of [[body({ account: 'owner', cwd: '/' }), PEERS.owner], [body({ account: 'second', cwd: '/home/sam/fleet', kind: `issue:${n}` }), PEERS.fleet]] as const) {
      const d = ok(await h.call('attach', b, p));
      assert.equal(d.project, null);
      assert.ok(Object.hasOwn(d, 'project_target'), 'present, as null');
      assert.equal(d.project_target, null);
    }
  });

  it('the rest of the reply is unchanged', async () => {
    const h = await startTestServer();
    const d = ok(await h.call('attach', body({ account: 'owner', cwd: join(h.root, 'work', 'scratch') }), PEERS.owner));
    assert.equal(typeof d.attachment, 'string');
    assert.equal(d.protocol, PROTOCOL);
    assert.equal(d.poll_interval_ms, 2000);
    assert.equal(d.project_target, 'main');
  });
});
