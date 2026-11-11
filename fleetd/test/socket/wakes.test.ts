// F1 on the socket: poll_wakes with acks and ff_done (STEP-4-PLAN §2.2, §3 F1; G67, G68, G88;
// DESIGN §11 channel 1). Through the real SocketServer (test/helpers/socket-client.ts's harness).
//
// Seams, src/socket/handlers/wakes.ts:
//   import type { BuiltinDeps, BuiltinSpec } from '../protocol.ts';
//   import { WakeQueue, type PollReply } from '../../wakes/queue.ts';
//   export interface PollWakesReq { ack?: number[]; ff_done?: { id: number; outcome: FfOutcome; head?: string }[] }
//   export function pollWakesCall(deps: BuiltinDeps): BuiltinSpec<PollWakesReq, PollReply>;
// and in src/socket/server.ts the builtin list becomes [attachCall(deps), detachCall(deps),
// pollWakesCall(deps)] (pollCall and handlers/poll.ts go; poll_wakes stays a built-in, envelope
// true, acting false).
//
// Pins:
// - pollWakesCall reads no dep while it builds the spec (the first test passes `{}`); deps are used
//   only inside the handler.
// - The body (envelope aside) is strict: `ack` an array of positive integers, `ff_done` an array of
//   { id: positive integer, outcome: one of FF_OUTCOMES, head?: string } (strict too); anything else
//   is 400 bad_request; a refused poll acks nothing and is not a poll (last_poll_at unchanged).
//   Both fields are optional.
// - The handler sets last_poll_at = now (the liveness signal, as before), then answers
//   WakeQueue.poll(attachment, body) (test/wakes/queue.test.ts pins its rules).
// - Ack is by account and idempotent (ruling accepted 2026-10-20): an unknown, foreign (another
//   account's) or already-acked id is 200, ignored.
// - The reply: { wakes: { id, kind: 'digest', text, roots }[], ff_requests?: { id, project, target,
//   head, checkout }[] }, ff_requests absent when empty (G88: `ff` is not a wake kind).
// - 3j (STEP-3-PLAN §3 3j; orchestrator ruling, 3j test review): BuiltinDeps (src/socket/protocol.ts) gains
//   `wakeRenderer?: Renderer` (src/wakes/queue.ts' Renderer, with its key and 'wait'); the handler's WakeQueue is
//   built with it when given, else with the default plain renderer. A poll whose renderer answers 'wait' cuts no wake.
//   wire.ts passes the Digester's render (test/daemon/wiring.test.ts "3j").

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { pollWakesCall } from '../../src/socket/handlers/wakes.ts';
import { WakeQueue } from '../../src/wakes/queue.ts';
import { WakeRepo } from '../../src/store/wakes.ts';
import { PEERS, closeAll, startTestServer, type Harness, type Reply } from '../helpers/socket-client.ts';
import type { PeerCred } from '../../src/socket/protocol.ts';
import { seedPipeline, seedTask } from '../helpers/store.ts';

afterEach(closeAll);

const P = 'local/afward/scratch';

/** A harness, an owner chat attached in P, and a running task of an owner pipeline in P. */
async function setup(): Promise<{ h: Harness; chat: string; root: number; task: number }> {
  const h = await startTestServer();
  const root = seedPipeline(h.store, { account: 'owner', project: P });
  const task = seedTask(h.store, root, { node: 'implement', state: 'running' });
  const chat = await h.attach({ cwd: join(h.root, 'work', 'scratch') });
  return { h, chat, root, task };
}

function poll(h: Harness, attachment: string, body: Record<string, unknown> = {}, peer: PeerCred = PEERS.owner): Promise<Reply> {
  return h.call('poll_wakes', { attachment, ...body }, peer);
}

describe('poll_wakes (F1)', () => {
  it('is the built-in poll_wakes: envelope, not acting', () => {
    const spec = pollWakesCall({} as never);
    assert.equal(spec.name, 'poll_wakes');
    assert.equal(spec.envelope, true);
    assert.equal(spec.acting, false);
  });

  it('delivers a digest wake, resends it until acked, and still counts as a poll', async () => {
    const { h, chat, root, task } = await setup();
    h.store.tasks.setState(task, 'done');
    h.clock.advance(700);

    const r1 = await poll(h, chat);
    assert.equal(r1.status, 200, r1.text);
    const wakes = r1.json.data.wakes;
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].kind, 'digest');
    assert.deepEqual(wakes[0].roots, [root]);
    assert.match(wakes[0].text, /done/);
    assert.equal('ff_requests' in r1.json.data, false);
    assert.equal(h.store.attachments.get(chat)?.last_poll_at, h.clock.now());

    assert.deepEqual((await poll(h, chat)).json.data.wakes, wakes, 'unacked: resent');
    const r3 = await poll(h, chat, { ack: [wakes[0].id] });
    assert.deepEqual(r3.json, { ok: true, data: { wakes: [] } });
  });

  it('ignores unknown and foreign acks', async () => {
    const { h, chat } = await setup();
    const repo = new WakeRepo(h.store);
    const theirs = repo.addWake({ account: 'second', project: P, text: 'not yours', roots: [1] });
    const r = await poll(h, chat, { ack: [4242, theirs] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.data, { wakes: [] });
    assert.equal(repo.get(theirs)?.acked_at, null, 'the other account\'s wake is untouched');
  });

  it('refuses a malformed body with 400 and acks nothing', async () => {
    const { h, chat, task } = await setup();
    h.store.tasks.setState(task, 'done');
    const [w] = (await poll(h, chat)).json.data.wakes;
    const polledAt = h.clock.now();
    h.clock.advance(500);
    const bad: Record<string, unknown>[] = [
      { ack: ['1'] }, { ack: [0] }, { ack: [1.5] }, { ack: 3 }, { ack: [w.id], extra: true },
      { ack: [w.id], ff_done: [{ id: 1, outcome: 'bogus' }] }, { ack: [w.id], ff_done: [{ outcome: 'ff' }] },
      { ack: [w.id], ff_done: [{ id: 1, outcome: 'ff', head: 5 }] }, { ack: [w.id], ff_done: [{ id: 1, outcome: 'ff', more: 1 }] },
    ];
    for (const body of bad) {
      const r = await poll(h, chat, body);
      assert.equal(r.status, 400, `${JSON.stringify(body)} → ${r.status} ${r.text}`);
      assert.equal(r.json?.error?.code, 'bad_request');
    }
    assert.equal(new WakeRepo(h.store).get(w.id)?.acked_at, null, 'nothing acked');
    assert.equal(h.store.attachments.get(chat)?.last_poll_at, polledAt, 'a refused poll is not a poll');
  });

  it('carries fast-forward requests beside the wakes until ff_done reports them', async () => {
    const { h, chat, root } = await setup();
    const checkout = join(h.root, 'work', 'scratch');
    const id = new WakeQueue(h.store).requestFf({ account: 'owner', project: P, root, target: 'main', head: 'a1b2c3d', checkout });

    const r1 = await poll(h, chat);
    assert.deepEqual(r1.json.data, { wakes: [], ff_requests: [{ id, project: P, target: 'main', head: 'a1b2c3d', checkout }] });
    const r2 = await poll(h, chat, { ff_done: [{ id, outcome: 'not-checked-out-moved', head: 'a1b2c3d' }] });
    assert.equal(r2.status, 200, r2.text);
    assert.deepEqual(r2.json.data, { wakes: [] });
    assert.equal(new WakeRepo(h.store).getFf(id)?.outcome, 'not-checked-out-moved');
  });

  it('never gives one account\'s wakes to the other\'s chat', async () => {
    const { h, task } = await setup();
    const theirs = await h.attach({ account: 'second', cwd: join(h.root, 'work', 'scratch') }, PEERS.second);
    h.store.tasks.setState(task, 'failed', 'boom');
    const r = await poll(h, theirs, {}, PEERS.second);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.data, { wakes: [] });
  });
});

// 4b (DESIGN §2, §9 Fleet notices): attach and poll_wakes carry `notices?: boolean`, the chat's notice state
// (orchestrator mode on, or /fleet notify on). attach stores it (absent: on, as an older mod's attach, which knew no
// switch); a poll that carries it records it before the queue routes (absent: unchanged), so a toggle counts from the
// chat's next poll. A non-boolean is 400 like any other malformed body.
describe('notices on attach and poll_wakes (4b)', () => {
  it('attach records notices; absent is on', async () => {
    const h = await startTestServer();
    const cwd = join(h.root, 'work', 'scratch');
    const quiet = await h.attach({ cwd, notices: false });
    const older = await h.attach({ cwd });
    assert.equal(h.store.attachments.get(quiet)?.notices, false);
    assert.equal(h.store.attachments.get(older)?.notices, true);
    const bad = await h.call('attach', { session_id: 's-bad', cwd, protocol: 2, notices: 'yes' }, PEERS.owner);
    assert.equal(bad.status, 400, bad.text);
  });

  it('a chat with notices off gets no digest; the poll that turns them on skips the unrouted backlog (N5); absent leaves the state as it was', async () => {
    const h = await startTestServer();
    const root = seedPipeline(h.store, { account: 'owner', project: P });
    const task = seedTask(h.store, root, { node: 'implement', state: 'running' });
    const chat = await h.attach({ cwd: join(h.root, 'work', 'scratch'), notices: false });
    h.store.tasks.setState(task, 'done');
    assert.deepEqual((await poll(h, chat)).json.data.wakes, []);
    assert.deepEqual((await poll(h, chat, {})).json.data.wakes, [], 'absent: still off');
    const r = await poll(h, chat, { notices: true });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.data.wakes, [], 'what no chat was receiving is skipped');
    assert.equal(h.store.attachments.get(chat)?.notices, true);
    const later = seedTask(h.store, root, { node: 'review', state: 'running' });
    h.store.tasks.setState(later, 'done');
    assert.deepEqual((await poll(h, chat, { notices: true })).json.data.wakes.map((w: { roots: number[] }) => w.roots), [[root]]);
    assert.equal((await poll(h, chat, { notices: 'on' })).status, 400);
  });
});

describe('N6: a new session attaching with notices on skips the unrouted backlog (2026-11-11)', () => {
  it('a new session gets no backlog; a re-attach of the same session keeps it; later changes arrive', async () => {
    const h = await startTestServer();
    const cwd = join(h.root, 'work', 'scratch');
    const root = seedPipeline(h.store, { account: 'owner', project: P });
    const task = seedTask(h.store, root, { node: 'implement', state: 'running' });
    h.store.tasks.setState(task, 'done');
    const fresh = await h.attach({ cwd, session_id: 'sess-new' });
    assert.deepEqual((await poll(h, fresh)).json.data.wakes, [], 'skipped at attach');

    const later = seedTask(h.store, root, { node: 'review', state: 'running' });
    h.store.tasks.setState(later, 'done');
    h.store.attachments.detach(fresh);
    const again = await h.attach({ cwd, session_id: 'sess-new' });   // a re-attach: nothing skipped
    assert.deepEqual((await poll(h, again)).json.data.wakes.map((w: { roots: number[] }) => w.roots), [[root]]);
  });
});

describe('poll_wakes with a wake renderer (3j)', () => {
  it('the handler renders with deps.wakeRenderer: its key, and \'wait\' cuts no wake', async () => {
    const { h, chat, task } = await setup();
    h.store.tasks.setState(task, 'done');
    const keys: unknown[] = [];
    let answer: 'wait' | 'text' = 'wait';
    const wakeRenderer = (cs: readonly { root: number; event: number }[], k: unknown) => {
      keys.push(k);
      return answer === 'wait' ? 'wait' as const : { text: 'from the renderer', roots: [cs[0]!.root], through: cs.at(-1)!.event };
    };
    const spec = pollWakesCall({ store: h.store, config: staticSourceOf(h), clock: h.clock, fleetUid: 0, dev: false, wakeRenderer } as never);
    const attachment = h.store.attachments.get(chat)!;
    const handle = (body: Record<string, unknown> = {}) => (spec.handler as (r: unknown, c: unknown) => unknown)(body, { attachment });
    assert.deepEqual(await handle(), { wakes: [] }, 'wait: no wake');
    assert.deepEqual(new WakeRepo(h.store).unacked('owner'), [], 'no wake row');
    assert.deepEqual(keys, [{ account: 'owner', project: P }]);
    answer = 'text';
    const r = await handle() as { wakes: { text: string }[] };
    assert.equal(r.wakes[0]?.text, 'from the renderer');
  });

  it('control: without wakeRenderer the same poll cuts the plain wake', async () => {
    const { h, chat, task } = await setup();
    h.store.tasks.setState(task, 'done');
    const spec = pollWakesCall({ store: h.store, config: staticSourceOf(h), clock: h.clock, fleetUid: 0, dev: false } as never);
    const r = await (spec.handler as (r: unknown, c: unknown) => unknown)({}, { attachment: h.store.attachments.get(chat)! }) as { wakes: { text: string }[] };
    assert.equal(r.wakes.length, 1);
    assert.match(r.wakes[0]!.text, /done/);
  });
});

const staticSourceOf = (h: Harness) => ({ current: () => h.cfg });
