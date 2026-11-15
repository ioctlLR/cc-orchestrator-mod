// Sub-item 8b: the socket calls `pause`, `resume` and `stop` (STEP-2-PLAN §3 8b "the calls answer instead of
// 501"; DESIGN §5 Paused, §9 "/fleet pause, /fleet resume, /fleet stop ... These are the owner's tools"). Same
// harness as 8c's handlers-step2.test.ts (handler-fakes.ts: the real SocketServer over an in-memory Store, owner =
// engineer, second = sam); the scheduler is a fake here (its rules are test/scheduler/loop-control.test.ts's P).
//
// Seams (src/socket/handlers/, one file per call; not in handlers/index.ts buildCalls, which handlers.test.ts pins
// at eleven: main.ts registers them beside gc, with 8b's Scheduler):
//   pause.ts   export function pauseCall(deps: { config: () => FleetConfig; scheduler: Pick<Scheduler, 'pause' | 'state'> }): CallSpec<…>
//   resume.ts  export function resumeCall(deps: { config: () => FleetConfig; scheduler: Pick<Scheduler, 'resume' | 'state'> }): CallSpec<…>
//   stop.ts    export function stopCall(deps: { config: () => FleetConfig; scheduler: Pick<Scheduler, 'stop' | 'state'> }): CallSpec<…>
//   (a wider deps object is fine.) protocol.ts: LATER_CALLS loses pause, resume and stop; token stays.
// Existing tests the implementer updates with that change: protocol.test.ts:172 (`listed`) and :197-198 (its 410
// example uses `pause`: use `token`), server.test.ts:261 (drop `pause` from the reserved names), and
// handlers-step2.test.ts:551 (pause, resume and stop leave LATER_CALLS; token stays) (G393).
//
// Rules pinned here [sources]:
//   C1 Each is registered under its name, acting: true with no envelope (2026-11-15, so `fleet pause|resume|stop`
//      works from a terminal), body strict {} (any key 400).
//   C2 The PEER's account must be the engineer, as gc (G343): the engineer's uid may, attached or not; any other
//      account, fleetd's uid or a non-account uid is 403 forbidden_peer and the scheduler is not called. (G394:
//      §9 calls them the owner's tools; they act household-wide.)
//   C3 pause → scheduler.pause(), answers { state: scheduler.state() } after it; resume likewise; stop →
//      scheduler.stop(), answers { state, stopping: <its return> } at once (it never waits for a handoff: a
//      'model' handoff can take minutes, and every socket call is short, DESIGN §11 channel 1).
//   C4 A scheduler that throws a codeless Error is 500 with its text not answered (common.ts rule 5, as gc).

import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { LATER_CALLS, type CallSpec } from '../../src/socket/protocol.ts';
import { PEERS, type Reply } from '../helpers/socket-client.ts';
import { basicJson, type ConfigTreeSpec } from '../helpers/config-tree.ts';
import { closeAllHandlerServers, startHandlerServer, type Deps, type HandlerHarness } from './handler-fakes.ts';

afterEach(closeAllHandlerServers);

type State = 'running' | 'paused' | 'stopped';

class FakeScheduler {
  calls: string[] = [];
  st: State = 'running';
  stopping = 2;
  error: Error | undefined;
  pause(): void { this.#call('pause'); if (this.st !== 'stopped') this.st = 'paused'; }
  resume(): void { this.#call('resume'); this.st = 'running'; }
  stop(): number { this.#call('stop'); this.st = 'stopped'; return this.stopping; }
  state(): State { return this.st; }
  #call(name: string): void {
    if (this.error) throw this.error;
    this.calls.push(name);
  }
}

type SDeps = Deps & { scheduler: FakeScheduler };
type Factory = (deps: SDeps) => CallSpec<any, any>;

function factoryOf(file: string, exportName: string): () => Factory {
  let f: Factory | undefined;
  before(async () => {
    const mod = (await import(`../../src/socket/handlers/${file}`)) as Record<string, unknown>;
    assert.equal(typeof mod[exportName], 'function', `${file} exports ${exportName}`);
    f = mod[exportName] as Factory;
  });
  return () => {
    if (!f) throw new Error(`${file} not loaded`);
    return f;
  };
}

async function start(...factories: (() => Factory)[]): Promise<{ h: HandlerHarness; sched: FakeScheduler }> {
  return startWith({}, ...factories);
}

async function startWith(o: { overlay?: ConfigTreeSpec }, ...factories: (() => Factory)[]): Promise<{ h: HandlerHarness; sched: FakeScheduler }> {
  const sched = new FakeScheduler();
  const h = await startHandlerServer({ ...o, calls: (d) => factories.map((f) => f()(Object.assign(d, { scheduler: sched }))) });
  return { h, sched };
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

const CALLS = [['pause', 'pause.ts', 'pauseCall'], ['resume', 'resume.ts', 'resumeCall'], ['stop', 'stop.ts', 'stopCall']] as const;

for (const [name, file, exportName] of CALLS) {
  describe(`${name} (${file})`, () => {
    const f = factoryOf(file, exportName);

    it(`C1 is registered as ${name}, acting with no envelope, and leaves LATER_CALLS`, async () => {
      const { h, sched } = await start(f);
      const spec = f()(Object.assign(h.deps, { scheduler: sched }));
      assert.equal(spec.name, name);
      assert.equal(spec.acting, true);
      assert.equal(spec.envelope, false);
      assert.equal(Object.hasOwn(LATER_CALLS, name), false);
      assert.equal(Object.hasOwn(LATER_CALLS, 'token'), false, 'token left LATER_CALLS too (4k)');
    });

    it("C2 the engineer's chat may; the second account's chat is 403, nothing called", async () => {
      const { h, sched } = await start(f);
      refused(await h.callAs(await h.attach({ account: 'second' }, PEERS.second), name, {}, PEERS.second), 403, 'forbidden_peer');
      assert.deepEqual(sched.calls, []);
      ok(await h.callAs(await h.attach(), name, {}));
      assert.deepEqual(sched.calls, [name]);
    });

    it(`C2 the engineer's uid needs no attachment (fleet ${name}); fleetd's uid and a non-account uid are 403`, async () => {
      const { h, sched } = await start(f);
      refused(await h.call(name, {}, PEERS.fleet), 403, 'forbidden_peer');
      refused(await h.call(name, {}, PEERS.other), 403, 'forbidden_peer');
      refused(await h.call(name, {}, PEERS.second), 403, 'forbidden_peer');
      assert.deepEqual(sched.calls, []);
      ok(await h.call(name, {}, PEERS.owner));
      assert.deepEqual(sched.calls, [name]);
    });

    it('C2 the engineer flag decides, not the name: with second the engineer, her chat may and the owner\'s is 403', async () => {
      const { engineer: _e, ...owner } = basicJson('accounts/owner.json') as Record<string, unknown>;
      const { h, sched } = await startWith({
        overlay: { accounts: { owner, second: { ...basicJson('accounts/second.json'), unix_user: 'sam', engineer: true } } },
      }, f);
      refused(await h.callAs(await h.attach(), name, {}), 403, 'forbidden_peer');
      assert.deepEqual(sched.calls, []);
      ok(await h.callAs(await h.attach({ account: 'second' }, PEERS.second), name, {}, PEERS.second));
      assert.deepEqual(sched.calls, [name]);
    });

    it('C1 a body with any key is 400; C4 a scheduler that throws is 500 without its text', async () => {
      const { h, sched } = await start(f);
      const a = await h.attach();
      refused(await h.callAs(a, name, { now: true }), 400, 'bad_request');
      sched.error = new Error('scheduler broke at /home/fleet/secret-path');
      const r = await h.callAs(a, name, {});
      refused(r, 500, 'internal');
      assert.equal(r.text.includes('secret-path'), false);
    });
  });
}

describe('C3 the answers', () => {
  const p = factoryOf('pause.ts', 'pauseCall');
  const r = factoryOf('resume.ts', 'resumeCall');
  const s = factoryOf('stop.ts', 'stopCall');

  it("pause, resume and stop answer the scheduler's state after the call; stop also how many jobs it is stopping", async () => {
    const { h, sched } = await start(p, r, s);
    const a = await h.attach();
    assert.deepEqual(ok(await h.callAs(a, 'pause', {})), { state: 'paused' });
    assert.deepEqual(ok(await h.callAs(a, 'resume', {})), { state: 'running' });
    sched.stopping = 3;
    assert.deepEqual(ok(await h.callAs(a, 'stop', {})), { state: 'stopped', stopping: 3 });
    assert.deepEqual(ok(await h.callAs(a, 'pause', {})), { state: 'stopped' }, 'a pause does not undo a stop');
    assert.deepEqual(ok(await h.callAs(a, 'resume', {})), { state: 'running' });
    assert.deepEqual(sched.calls, ['pause', 'resume', 'stop', 'pause', 'resume']);
  });
});
