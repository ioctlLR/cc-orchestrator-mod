// Sub-item F4: attach with `account` optional, and the project's target in the reply
// (STEP-4-PLAN §3 F4, §2.2 "attach"; G62, G63; DESIGN §2b Service, §11 channel 1). Extends
// test/socket/attach.test.ts and allowlist.test.ts. Harness: test/helpers/socket-client.ts
// (owner = OWNER_UID, second = SECOND_UID, fleetd = FLEET_UID; projects under <root>/work; the
// basic fixture's local/afward/scratch.merge.json has target "main").
//
// Seams:
//   src/socket/protocol.ts
//     AttachReq { session_id; cwd; account?: AccountName; protocol }   (protocol 2, D-P8: no `kind`)
//     AttachRes { attachment; project: ProjectKey | null; project_target: string | null; protocol; poll_interval_ms }
//   src/socket/handlers/attach.ts: attachCall(deps) with the schema's `account` optional.
//
// Pinned here:
// - Which account (G62):
//   0. fleetd's uid is refused 403 (reason fleet-uid) unless --dev (owner, 2026-11-05; attach.test.ts).
//   1. a given `account` is checked against the peer as in step 1 (G9): fleetd's uid (under --dev) is
//      accepted for any configured account; an account's uid only for its own (403 otherwise).
//   2. no `account`: the account authorizePeer accepts for the peer (ctx.actingAccount): an
//      account's own uid, or fleetd's uid under --dev.
//   3. else, for fleetd's uid (under --dev, with no account's uid) with no `account` → 400 bad_request whose message names
//      `account`, no row.
//   4. a uid that is neither an account nor fleetd's → 403 forbidden_peer, reason not-an-account,
//      no row (as with an account given), checked first.
//   The resolved account is stored on the row exactly as a given one would be.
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
  return { session_id: newSessionId(), cwd: '/', protocol: PROTOCOL, ...over };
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
    }
  });

  it('account "" stays 400 bad_request, no row', async () => {
    const h = await startTestServer();
    assertErr(await h.call('attach', body({ account: '' }), PEERS.owner), 400, 'bad_request');
    assert.equal(rowCount(h), 0);
  });

  it("under --dev, fleetd's uid with no account resolves nothing → 400 naming account, no row", async () => {
    const h = await startTestServer({ dev: true });
    const r = await h.call('attach', body(), PEERS.fleet);
    assertErr(r, 400, 'bad_request');
    assert.match(r.json.error.message, /account/);
    assert.equal(rowCount(h), 0);
  });

  it('a uid that is neither an account nor fleetd → 403 not-an-account first, whatever account the body names', async () => {
    const h = await startTestServer();
    for (const over of [{}, { account: 'owner' }, { account: 'second' }]) {
      const r = await h.call('attach', body(over), PEERS.other);
      assertErr(r, 403, 'forbidden_peer');
      assert.equal(r.json.error.reason, 'not-an-account', JSON.stringify(over));
    }
    assert.equal(rowCount(h), 0);
  });

  it("--dev (fleetd's uid is the owner's): no account → the owner", async () => {
    const h = await startTestServer({ fleetUid: OWNER_UID, dev: true });
    const d = ok(await h.call('attach', body(), PEERS.owner));
    assert.equal(h.store.attachments.get(d.attachment)?.account, 'owner');
  });

  it('a given account is still checked against the peer (step 1, unchanged)', async () => {
    const h = await startTestServer();
    const r = await h.call('attach', body({ account: 'second' }), PEERS.owner);
    assertErr(r, 403, 'forbidden_peer');
    assert.equal(rowCount(h), 0);
    const d = ok(await h.call('attach', body({ account: 'owner' }), PEERS.owner));
    assert.equal(h.store.attachments.get(d.attachment)?.account, 'owner');
  });

  it("under --dev, fleetd's uid names an account: the envelope accepts the attachment from its uid, acting for that account", async () => {
    const h = await startTestServer({ dev: true });
    const d = ok(await h.call('attach', body({ account: 'second' }), PEERS.fleet));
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

  it("is null when the cwd maps to no project", async () => {
    const h = await startTestServer({ overlay });
    for (const [b, p] of [[body({ account: 'owner', cwd: '/' }), PEERS.owner], [body({ account: 'second', cwd: '/home/sam/fleet' }), PEERS.second]] as const) {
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
