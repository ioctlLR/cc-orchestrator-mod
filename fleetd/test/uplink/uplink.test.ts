// The uplink (STEP-5-PLAN §3, §4): src/uplink/dispatch.ts, src/uplink/client.ts, and the uplink's own calls
// (src/socket/handlers/issue.ts). Rules pinned here:
// U1 a frame runs only a call on its channel's list; approve/deny are web-only; token, gc, pause (and the rest of
//    NEVER) are refused on both channels whatever the lists say.
// U2 the account comes from google_sub; an unknown subject, or one two accounts claim, is refused.
// U3 create_task over the connector reaches the engine for the subject's account (the socket's route table).
// U4 issue shows only the account's own issues; mark_seen moves the cursor only forward, only to the account's own ids.
// U5 the client reconnects with backoff 1 s doubling to 60 s (±20%), resets after a 60 s connection, pings every
//    30 s, answers each call frame on the same socket, ignores control frames, and stops cleanly.
// U6 the key goes as `Authorization: Bearer` on the upgrade through Node's own WebSocket.
// U7 worker.json absent: off; http only to loopback; uplink.key must be mode 600.
// U8 the inbox (item 8): issues lists the account's open and recently resolved issues, newest change first, with an
//    unseen flag and a pending count; issue and issue_open list what waits on the person (asks, questions to the
//    person, user checks) in the issue's pipeline tree only; issue_open marks that issue's events seen and no other's;
//    unseen never marks anything seen.
// U9 the chat link (item 9): issue_link makes one nonce per issue and returns it again; issue with that nonce is
//    verified, with any other not-verified, and without one carries no link key.
// U11 parcels from claude.ai (owner, 2026-11-15): parcel_send and parcel_import run on the connector for both accounts
//    (sender and recipient as at the terminal); a git item on the connector is forbidden_peer and stores nothing.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { buildCalls } from '../../src/socket/handlers/index.ts';
import { issueCall, issueDismissCall, issueLinkCall, issueOpenCall, issuesCall } from '../../src/socket/handlers/issue.ts';
import { parcelImportCall } from '../../src/socket/handlers/parcel-import.ts';
import { parcelCalls } from '../../src/socket/handlers/parcels.ts';
import { accountProjectKeys } from '../../src/uplink/project.ts';
import { makeDispatcher } from '../../src/uplink/dispatch.ts';
import { fence } from '../../src/uplink/fence.ts';
import {
  BACKOFF_MAX_MS, PING_MS, UplinkClient, nodeSocket, readUplinkConfig, uplinkUrl, type SocketLike,
} from '../../src/uplink/client.ts';
import { SeenRepo } from '../../src/store/seen.ts';
import { loadConfig } from '../../src/config/load.ts';
import { FakeClock } from '../helpers/clock.ts';
import { basicJson, copyBasic, loadDeps } from '../helpers/config-tree.ts';
import { seedPipeline } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { ask, closeAllHandlerServers, node, pipeline, userCheck, startHandlerServer, type HandlerHarness } from '../socket/handler-fakes.ts';

afterEach(closeAllHandlerServers);

const OWNER_SUB = 'sub-owner-1';
const SECOND_SUB = 'sub-second-2';

async function world(): Promise<{ h: HandlerHarness; send: (f: unknown) => Promise<any> }> {
  const h = await startHandlerServer({
    calls: (d) => buildCalls(d as any),
    overlay: { accounts: {
      owner: { ...basicJson('accounts/owner.json'), google_sub: OWNER_SUB },
      second: { ...basicJson('accounts/second.json'), google_sub: SECOND_SUB },
    } },
  });
  const dispatch = makeDispatcher({
    config: h.deps.config, server: h.server, own: ownCalls(h), now: () => h.clock.now(),
  });
  return { h, send: dispatch };
}

const frame = (call: string, body: Record<string, unknown> = {}, channel = 'connector', sub = OWNER_SUB) =>
  ({ id: 'c1', channel, google_sub: sub, call, body });

describe('U1–U4 the dispatcher', () => {
  it('U1: approve is web-only; token, gc and pause are refused on both channels', async () => {
    const { h, send } = await world();
    const root = pipeline(h.store, 'owner');
    const a = ask(h.store, root, 'owner');
    assert.equal((await send(frame('approve', { ask: a, scope: 'once' }))).error.code, 'forbidden_peer');
    assert.equal(h.gate.approved.length, 0);
    const web = await send(frame('approve', { ask: a, scope: 'once' }, 'web'));
    assert.equal(web.ok, true, JSON.stringify(web));
    assert.deepEqual(h.gate.approved, [{ ask: a, scope: 'once', by: 'owner' }]);
    for (const channel of ['connector', 'web']) {
      for (const call of ['token', 'gc', 'pause', 'attach', 'poll_wakes']) {
        assert.equal((await send(frame(call, {}, channel))).error.code, 'forbidden_peer', `${call} on ${channel}`);
      }
    }
    assert.equal((await send(frame('create_task', { template: 'linear', input: 'x' }, 'web'))).error.code, 'forbidden_peer');
    assert.equal((await send(frame('issues', {}, 'web'))).ok, true);
    assert.equal((await send(frame('status', {}, 'web'))).ok, true, 'the web app\'s fleet page');
    assert.equal((await send(frame('cancel', { task: root }, 'web'))).ok, true);
    for (const call of ['issue_open', 'issues', 'issue_link']) {
      assert.equal((await send(frame(call, { id: 1 }))).error.code, 'forbidden_peer', `${call} is the web app's only`);
    }
    assert.equal((await send(frame('push_subscribe', {}, 'web'))).error.code, 'forbidden_peer', 'ruling S1: subscriptions stay in the Worker');
  });

  it('U2: an unknown subject is refused; a malformed frame gets bad_request, or nothing without an id', async () => {
    const { send } = await world();
    assert.equal((await send(frame('status', {}, 'connector', 'nobody'))).error.code, 'forbidden_peer');
    assert.equal((await send({ id: 7, channel: 'connector', call: 'status', body: {} })).error.code, 'bad_request');
    assert.equal(await send({ channel: 'connector' }), undefined);
  });

  it('U2: a subject two accounts claim acts for neither, and the config reports it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-uplink-cfg-'));
    try {
      copyBasic(dir, { accounts: {
        owner: { ...basicJson('accounts/owner.json'), google_sub: 'same' },
        second: { ...basicJson('accounts/second.json'), google_sub: 'same' },
      } });
      const cfg = loadConfig(dir, loadDeps());
      assert.equal(cfg.errors.filter((e) => /google_sub is used by more than one account/.test(e.message)).length, 2);
      const send = makeDispatcher({ config: () => cfg, server: { dispatch: async () => ({ ok: true, data: 1 }) }, own: [], now: () => 0 });
      assert.equal((await send(frame('status', {}, 'connector', 'same')))!.ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('U3: create_task over the connector reaches the engine for the subject\'s account', async () => {
    const { h, send } = await world();
    const r = await send(frame('create_task', { project: 'local/afward/scratch', template: 'linear', input: 'from the phone' }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.id, 'c1');
    assert.equal(h.engine.assigned.length, 1);
    assert.equal((h.engine.assigned[0] as any).account, 'owner');
    const theirs = await send(frame('create_task', { project: 'local/afward/scratch', template: 'linear', input: 'x' }, 'connector', SECOND_SUB));
    assert.equal(theirs.error.code, 'forbidden_peer', "the other account cannot use the owner's project");
  });

  it("U4: issue shows the account's own issue only; mark_seen moves the cursor forward, own ids only", async () => {
    const { h, send } = await world();
    const mine = h.store.issues.raise({ account: 'owner', kind: 'completion', root: pipeline(h.store, 'owner'), title: 't', text: 'done' });
    const theirs = h.store.issues.raise({ account: 'second', kind: 'completion', root: pipeline(h.store, 'second'), title: 't', text: 'x' });
    const r = await send(frame('issue', { id: mine }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.data.issue.id, mine, 'connector answers are fenced (connector.test.ts C1)');
    assert.deepEqual(r.data.data.events.map((e: any) => e.text), [fence('done')]);
    assert.equal((await send(frame('issue', { id: theirs }))).error.code, 'not_found');

    const seen = new SeenRepo(h.store);
    const item = seen.peek('owner').items[0]!;
    const theirEvent = seen.peek('second').items[0]!;
    assert.equal((await send(frame('mark_seen', { items: [{ kind: item.kind, id: theirEvent.id }] }))).error.code, 'not_found');
    assert.equal(seen.peek('owner').items.length, 1, 'a refused mark_seen moves nothing');
    assert.equal((await send(frame('mark_seen', { items: [{ kind: item.kind, id: item.id }] }, 'web'))).ok, true);
    assert.equal(seen.peek('owner').items.length, 0);
    assert.equal(seen.peek('second').items.length, 1, "the other account's items are untouched");
  });

  it('U8: the inbox lists, opens and marks seen per issue; reading unseen marks nothing', async () => {
    const { h, send } = await world();
    const rootA = pipeline(h.store, 'owner');
    const rootB = pipeline(h.store, 'owner', null);
    const a = h.store.issues.raise({ account: 'owner', kind: 'ask', root: rootA, title: 'A', text: 'first' });
    h.clock.advance(10);
    const b = h.store.issues.raise({ account: 'owner', kind: 'completion', root: rootB, title: 'B', text: 'done' });
    h.store.issues.raise({ account: 'second', kind: 'completion', root: pipeline(h.store, 'second'), title: 'theirs', text: 'x' });
    const askA = ask(h.store, node(h.store, rootA), 'owner');
    ask(h.store, node(h.store, rootB, { state: 'running' }), 'second');
    const check = userCheck(h.store, rootA);
    const q = h.store.questions.create({ task: node(h.store, rootA), question: 'which db?', citations: [], rung: 'user' });
    h.store.questions.create({ task: node(h.store, rootA), question: 'judge only', citations: [], rung: 'judge' });

    const list = await send(frame('issues', {}, 'web'));
    assert.deepEqual(list.data.items.map((i: any) => [i.id, i.unseen, i.pending]), [[b, true, 0], [a, true, 3]]);
    assert.deepEqual(list.data.items.map((i: any) => i.project), [null, 'local/afward/scratch'],
      "each item carries its pipeline's project");

    const before = new SeenRepo(h.store).peek('owner').items.length;
    await send(frame('unseen', {}));
    assert.equal(new SeenRepo(h.store).peek('owner').items.length, before, 'reading unseen marks nothing');

    const open = await send(frame('issue_open', { id: a }, 'web'));
    assert.equal(open.ok, true, JSON.stringify(open));
    assert.equal(open.data.project, 'local/afward/scratch');
    assert.deepEqual(open.data.pending.map((p: any) => [p.kind, p.id ?? p.task]).sort(),
      [['ask', askA], ['check', check], ['question', q]].sort());
    const after = await send(frame('issues', {}, 'web'));
    assert.deepEqual(after.data.items.map((i: any) => [i.id, i.unseen]), [[b, true], [a, false]], 'only the opened issue is seen');
    assert.equal((await send(frame('issue_open', { id: b }, 'web', SECOND_SUB))).error.code, 'not_found');
  });

  it('U10: issue_dismiss resolves an open issue with nothing pending, own issues only, web channel only', async () => {
    const { h, send } = await world();
    const rootA = pipeline(h.store, 'owner');
    const busy = h.store.issues.raise({ account: 'owner', kind: 'ask', root: rootA, title: 'A', text: 'waits' });
    ask(h.store, node(h.store, rootA), 'owner');
    const done = h.store.issues.raise({ account: 'owner', kind: 'completion', root: pipeline(h.store, 'owner'), title: 'B', text: 'done' });
    assert.equal((await send(frame('issue_dismiss', { id: busy }, 'web'))).error.code, 'conflict', 'an ask still waits');
    assert.equal((await send(frame('issue_dismiss', { id: done }, 'connector'))).error.code, 'forbidden_peer');
    assert.equal((await send(frame('issue_dismiss', { id: done }, 'web', SECOND_SUB))).error.code, 'not_found');
    const r = await send(frame('issue_dismiss', { id: done }, 'web'));
    assert.deepEqual(r.data, { id: done, state: 'resolved' });
    assert.equal(h.store.issues.get(done)!.state, 'resolved');
    assert.equal((await send(frame('issue_dismiss', { id: done }, 'web'))).error.code, 'conflict', 'already resolved');
    const items = (await send(frame('issues', {}, 'web'))).data.items;
    assert.deepEqual(items.find((i: any) => i.id === done) && [items.find((i: any) => i.id === done).state, items.find((i: any) => i.id === done).unseen], ['resolved', false]);
  });

  it("U8: a user check in a child pipeline shows on the child's own issue and on the top root's", async () => {
    const { h, send } = await world();
    const top = pipeline(h.store, 'owner');
    const child = seedPipeline(h.store, { account: 'owner', project: 'local/afward/scratch', template: 'linear', parent_task: node(h.store, top) });
    const check = userCheck(h.store, child);
    const own = h.store.issues.raise({ account: 'owner', kind: 'approval', root: child, title: 'Approval', text: 'waits' });
    const topIssue = h.store.issues.raise({ account: 'owner', kind: 'completion', root: top, title: 'Top', text: 'x' });
    for (const id of [own, topIssue]) {
      const r = await send(frame('issue_open', { id }, 'web'));
      assert.deepEqual(r.data.pending.map((p: any) => [p.kind, p.task]), [['check', check]], `issue ${id}`);
    }
  });

  it('U8 (owner, 2026-11-15): a pending check lists the actions fleetd accepts on it', async () => {
    const { h, send } = await world();
    const root = pipeline(h.store, 'owner');
    const issue = h.store.issues.raise({ account: 'owner', kind: 'escalation', root, title: 'E', text: 'x' });
    const approval = userCheck(h.store, root);   // its node sends back to draft
    const subject = node(h.store, root, { node: 'check-cards', state: 'escalated' });
    const esc = h.store.escalations.create({ task: subject, trigger: { kind: 'rounds', round: 'qa' }, rung: 'user' });
    const rung = node(h.store, root, { fn: 'check', performer: { kind: 'user' }, state: 'needs-approval', node: '@escalation' });
    h.store.tasks.update(rung, { trigger: { escalation: esc } });
    h.store.tasks.update(root, { notes: { revision: { phase: 'cards', carry_snapshot: false, qa: [99],
      defects: [{ label: 'D1', qa: 99, description: 'a' }, { label: 'D2', qa: 99, description: 'b' }], dismissed: [{ label: 'D1', by: 'fable', reason: 'dup' }] } } });
    const pending = (await send(frame('issue_open', { id: issue }, 'web'))).data.pending as any[];
    assert.deepEqual(pending.find((p) => p.task === approval).actions, [{ decision: 'accept', label: 'Accept' }, { decision: 'send-back', label: 'Send back to draft' }]);
    assert.deepEqual(pending.find((p) => p.task === rung).actions, [
      { decision: 'accept', label: `Retry task ${subject} (node check-cards); grants one more qa round` },
      { decision: 'dismiss-defects', label: 'Dismiss kept QA defects', defects: [
        { label: 'D1', description: 'a', dismissed: { by: 'fable', reason: 'dup' } }, { label: 'D2', description: 'b' }] }]);
  });

  it('U9: issue_link makes one nonce per issue; issue checks it', async () => {
    const { h, send } = await world();
    const id = h.store.issues.raise({ account: 'owner', kind: 'completion', root: pipeline(h.store, 'owner'), title: 't', text: 'x' });
    const n1 = (await send(frame('issue_link', { id }, 'web'))).data.nonce;
    assert.match(n1, /^[\w-]{16}$/);
    assert.equal((await send(frame('issue_link', { id }, 'web'))).data.nonce, n1);
    assert.equal((await send(frame('issue', { id, nonce: n1 }))).data.data.link, 'verified');
    assert.equal((await send(frame('issue', { id, nonce: 'forged' }))).data.data.link, 'not-verified');
    assert.equal('link' in (await send(frame('issue', { id }))).data.data, false);
    assert.equal('nonce' in (await send(frame('issue', { id }))).data.data.issue, false, 'the nonce is never answered');
    assert.equal((await send(frame('issue_link', { id }, 'web', SECOND_SUB))).error.code, 'not_found');
  });
});

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  sent: string[] = [];
  closed = false;
  readonly url: string;
  readonly headers: Record<string, string>;
  constructor(url: string, headers: Record<string, string>) { this.url = url; this.headers = headers; }
  send(d: string): void { this.sent.push(d); }
  close(): void { this.closed = true; this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.({}); }
  drop(): void { this.readyState = 3; this.onclose?.({}); }
}

function client(dispatch: (f: unknown) => Promise<unknown> = async () => undefined) {
  const clock = new FakeClock(0);
  const sockets: FakeSocket[] = [];
  const c = new UplinkClient({
    url: 'wss://w.example/uplink', key: 'k-1', clock, dispatch, random: () => 0.5,
    socket: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); return s; },
  });
  return { c, clock, sockets };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('U11 parcels from claude.ai', () => {
  async function parcelWorld() {
    const dir = tmpDir('fleetd-uplink-parcels-');
    const git = { run: async () => { throw new Error('no git in these tests'); } };
    const h = await startHandlerServer({
      calls: (d) => {
        const p = { store: d.store, config: d.config, parcelsDir: path.join(dir, 'parcels'), projectsDir: path.join(dir, 'projects'), git };
        return [...buildCalls(d as any), ...parcelCalls(p), parcelImportCall(p)];
      },
      overlay: { accounts: {
        owner: { ...basicJson('accounts/owner.json'), google_sub: OWNER_SUB },
        second: { ...basicJson('accounts/second.json'), google_sub: SECOND_SUB },
      } },
    });
    const project = { keys: (a: string) => accountProjectKeys(h.deps.config(), a as never) } as never;
    return {
      h,
      send: makeDispatcher({ config: h.deps.config, server: h.server, own: [], now: () => h.clock.now() }) as (f: unknown) => Promise<any>,
      // with project resolution, as wire.ts gives it (2026-11-15: short names and the key list for an import)
      sendP: makeDispatcher({ config: h.deps.config, server: h.server, own: [], now: () => h.clock.now(), project }) as (f: unknown) => Promise<any>,
    };
  }
  const file = { kind: 'file', name: 'page.html', base64: Buffer.from('<p>hi</p>').toString('base64') };

  it('both accounts send; the other account is the recipient', async () => {
    const { h, send } = await parcelWorld();
    const a = await send(frame('parcel_send', { note: 'from owner', items: [{ kind: 'text', text: 'hi' }, file] }));
    assert.equal(a.ok, true, JSON.stringify(a));
    const b = await send(frame('parcel_send', { note: 'from second', items: [{ kind: 'link', url: 'https://example.com/' }] }, 'connector', SECOND_SUB));
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(h.store.parcels.get(a.data.data.parcel)!.recipient, 'second');
    assert.equal(h.store.parcels.get(b.data.data.parcel)!.recipient, 'owner');
  });

  it('a git item is forbidden on the connector and stores nothing', async () => {
    const { h, send } = await parcelWorld();
    const r = await send(frame('parcel_send', { note: 'n', items: [file, { kind: 'git', name: 'r', bundle_base64: 'eA==' }] }));
    assert.equal(r.error.code, 'forbidden_peer');
    assert.equal(Number((h.store.db.prepare('SELECT COUNT(*) AS n FROM parcels').get() as { n: number }).n), 0);
  });

  it('import reaches the handler for the recipient only, and needs a project named', async () => {
    const { send } = await parcelWorld();
    const p = (await send(frame('parcel_send', { note: 'n', items: [file] }, 'connector', SECOND_SUB))).data.data.parcel;
    assert.equal((await send(frame('parcel_import', { parcel: p }, 'connector', SECOND_SUB))).error.code, 'forbidden_peer', 'the sender cannot import');
    assert.match((await send(frame('parcel_import', { parcel: p }))).error.message, /none given/);
    const r = await send(frame('parcel_import', { parcel: p, project: 'local/afward/scratch' }));
    assert.equal(r.error.code, 'conflict', JSON.stringify(r));
    assert.match(r.error.message, /no clone yet/, 'past the account checks, at the clone');
    const q = (await send(frame('parcel_send', { note: 'n', items: [file] }))).data.data.parcel;
    assert.match((await send(frame('parcel_import', { parcel: q }, 'connector', SECOND_SUB))).error.message, /none given/, 'the second account as recipient');
  });

  it('with project resolution: a short name resolves as for an assignment; no project lists the keys', async () => {
    const { sendP } = await parcelWorld();
    const p = (await sendP(frame('parcel_send', { note: 'n', items: [file] }, 'connector', SECOND_SUB))).data.data.parcel;
    assert.match((await sendP(frame('parcel_import', { parcel: p }))).error.message, /Name one of: .*local\/afward\/scratch\b/);
    const r = await sendP(frame('parcel_import', { parcel: p, project: 'Scratch' }));
    assert.match(r.error.message, /no clone yet/, 'resolved to local/afward/scratch and past the account checks');
  });
});

describe('U5 the client', () => {
  it('reconnects at 1, 2, 4 … s capped at 60 s, and resets after a connection that lasted 60 s', () => {
    const { c, clock, sockets } = client();
    c.start();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.headers.Authorization, 'Bearer k-1');
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      sockets.at(-1)!.drop();
      const before: number = sockets.length;
      let waited = 0;
      while (sockets.length === before) { clock.advance(500); waited += 500; }
      gaps.push(waited);
    }
    assert.deepEqual(gaps, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    assert.equal(BACKOFF_MAX_MS, 60000);
    sockets.at(-1)!.open();
    clock.advance(60_000);
    sockets.at(-1)!.drop();
    const before = sockets.length;
    clock.advance(1000);
    assert.equal(sockets.length, before + 1, 'back to 1 s after a stable connection');
    c.stop();
  });

  it('pings every 30 s, answers a call frame on the same socket, ignores control frames, and stops', async () => {
    const got: unknown[] = [];
    const { c, clock, sockets } = client(async (f) => { got.push(f); return { id: (f as any).id, ok: true, data: 1 }; });
    c.start();
    const s = sockets[0]!;
    s.open();
    assert.equal(c.connected, true);
    clock.advance(PING_MS);
    assert.deepEqual(s.sent.map((x) => JSON.parse(x)), [{ type: 'ping' }]);
    s.onmessage!({ data: JSON.stringify({ type: 'pong' }) });
    s.onmessage!({ data: 'not json' });
    s.onmessage!({ data: JSON.stringify({ id: 'a', channel: 'connector', google_sub: 's', call: 'status', body: {} }) });
    await flush();
    assert.equal(got.length, 1);
    assert.deepEqual(JSON.parse(s.sent.at(-1)!), { id: 'a', ok: true, data: 1 });
    c.stop();
    assert.equal(s.closed, true);
    clock.advance(120_000);
    assert.equal(sockets.length, 1, 'no reconnect after stop');
    assert.equal(clock.pending, 0, 'no timer left');
  });
});

describe('U6, U7 the real socket and settings', () => {
  it('U6: Node\'s WebSocket sends the key as a Bearer header on the upgrade', async () => {
    const server = http.createServer();
    const seen = new Promise<string | undefined>((resolve) => server.on('upgrade', (req, sock) => { resolve(req.headers.authorization); sock.destroy(); }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    const ws = nodeSocket(uplinkUrl(`http://127.0.0.1:${port}`), { Authorization: 'Bearer sekrit' });
    ws.onerror = () => {};
    try {
      assert.equal(await seen, 'Bearer sekrit');
    } finally {
      try { ws.close(); } catch { /* */ }
      server.close();
    }
  });

  it('U7: uplinkUrl and readUplinkConfig', () => {
    assert.equal(uplinkUrl('https://cc-orchestrator.example.com'), 'wss://cc-orchestrator.example.com/uplink');
    assert.equal(uplinkUrl('https://cc-orchestrator.example.com/base/?x=1'), 'wss://cc-orchestrator.example.com/base/uplink');
    assert.equal(uplinkUrl('http://127.0.0.1:8787'), 'ws://127.0.0.1:8787/uplink');
    assert.throws(() => uplinkUrl('http://cc-orchestrator.example.com'), /must be https/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-uplink-'));
    try {
      assert.equal(readUplinkConfig(dir), undefined, 'no worker.json: off');
      fs.writeFileSync(path.join(dir, 'worker.json'), JSON.stringify({ url: 'https://cc-orchestrator.example.com' }));
      assert.throws(() => readUplinkConfig(dir), /uplink key file/);
      fs.writeFileSync(path.join(dir, 'uplink.key'), 'k-123\n', { mode: 0o644 });
      fs.chmodSync(path.join(dir, 'uplink.key'), 0o644);
      assert.throws(() => readUplinkConfig(dir), /chmod 600/);
      fs.chmodSync(path.join(dir, 'uplink.key'), 0o600);
      assert.deepEqual(readUplinkConfig(dir), { url: 'wss://cc-orchestrator.example.com/uplink', base: 'https://cc-orchestrator.example.com', key: 'k-123' });
      fs.writeFileSync(path.join(dir, 'worker.json'), JSON.stringify({ url: 'https://x.dev', extra: 1 }));
      assert.throws(() => readUplinkConfig(dir), /worker\.json/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function ownCalls(h: { store: any; deps: { config: () => any } }) {
  const d = { store: h.store, config: h.deps.config };
  return [issueCall(d), issueOpenCall(d), issuesCall(d), issueLinkCall(d), issueDismissCall(d)];
}
