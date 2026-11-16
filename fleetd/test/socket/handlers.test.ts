// Sub-item 6c: the socket handlers (STEP-1-PLAN §2.6, §3 item 6 → 6c, §7 G7, G9, G10, G15; DESIGN
// §2b Service, §3 Accounts, §4 Merge, §6 Approval scope and Who answers, §9 band, §10 fleet_assign,
// §11 channel 1). The server framework (envelope, allowlist, wire shape) is 6b's and is tested in
// server/protocol/attach/allowlist.test.ts; this file tests what each call does. Every handler
// runs behind the real SocketServer (so the HTTP status of each refusal is what is pinned) over a
// real in-memory Store, with FAKES for the template engine, the policy gate, the router monitor
// and the key reader (handler-fakes.ts), so 6c does not wait on 4c/4d/5c/7b internals.
//
// Seams (src/socket/handlers/, written by the implementer; one file per call):
//
//   index.ts
//     export interface HandlerDeps {
//       engine: Pick<TemplateEngine, 'assign' | 'handle' | 'approveAhead'>;   // src/templates/engine.ts
//       gate: Pick<PolicyGate, 'approve' | 'deny'>;                           // src/policy/gate.ts
//       monitor: Pick<RouterMonitor, 'view'>;                                 // src/router/monitor.ts
//       keyStatus: () => RouterKeyResult;   // production: () => readRouterKey(keyFile) (src/router/router-key.ts)
//       store: Store;
//       config: () => FleetConfig;          // read per call (the daemon passes () => source.current())
//       dev: boolean;                       // --dev (G9: status shows it)
//     }
//     export function buildCalls(deps: HandlerDeps): CallSpec<any, any>[]
//       // exactly the ten calls below, in any order; SocketServer's `calls`.
//   status.ts       export function statusCall(deps: HandlerDeps): CallSpec<…>       acting: false
//   endpoints.ts    export function endpointsCall(deps: HandlerDeps): CallSpec<…>    acting: false
//   create-task.ts  export function createTaskCall(deps: HandlerDeps): CallSpec<…>   acting: false
//   cancel.ts       export function cancelCall(deps: HandlerDeps): CallSpec<…>       acting: false
//   retry.ts        export function retryCall(deps: HandlerDeps): CallSpec<…>        acting: false
//   answer.ts       export function answerCall(deps: HandlerDeps): CallSpec<…>       acting: false
//   approve.ts      export function approveCall(deps: HandlerDeps): CallSpec<…>      acting: true
//   deny.ts         export function denyCall(deps: HandlerDeps): CallSpec<…>         acting: true
//   grants.ts       export function grantsCall(deps: HandlerDeps): CallSpec<…>       acting: true
//   revoke.ts       export function revokeCall(deps: HandlerDeps): CallSpec<…>       acting: true
//   Handler files import `type { HandlerDeps } from './index.ts'` (type-only, so no cycle at runtime).
//   There is NO handlers/later.ts: the server registers every LATER_CALLS name itself and its
//   constructor throws if `calls` repeats one (server.test.ts), so 501s stay the server's.
//
// Pinned here (the plan is silent or loose; the simplest rule that fits it):
// - Schemas are strict (an unknown key, the envelope aside, is 400 bad_request); ids are positive
//   integers. Refusals are CallErrors: 400 bad_request, 404 not_found, 409 conflict, and 403
//   forbidden_peer, the protocol's only 403 code, for every account refusal below. Check order:
//   schema (400), then unknown id (404), then account (403), then state (409). Handlers pre-check
//   in the store and config what the engine would otherwise throw a codeless Error for, so those
//   cases are never a 500.
// - Which account: a non-acting call (status, endpoints, create_task, cancel, retry, answer) acts
//   for the ATTACHMENT's account (the fleet uid attaches for a named account, G9);
//   an acting call (approve, deny, grants, revoke) acts for ctx.actingAccount, the PEER's account
//   (§2b), whatever the attachment claims. A pipeline's account is its `pipelines` row's (a node's
//   pipeline: pipelines.get(task.root)).
// - create_task { project?, template | task, input, deps?, priority?, judge?, max_attempts?,
//   rounds?, active_ms? } (§10 fleet_assign): exactly one of template / task (else 400); input
//   required (400). project = the body's, else the attachment's (null when neither). Unknown
//   project, template, agent type or dep → 404, and assign is not called. The project's config
//   account must be the attachment's account, else 403 (G9), whether the project came from the
//   body or from the chat's cwd. Each dep must also be a task of the attachment's account (its
//   pipeline's), else 403 and assign is not called (after the 404s). engine.assign gets { account: attachment's, project, template |
//   task, input, the optional fields given (and no others), created_by: the attachment's account }
//   and the call answers { root: <assign's return> }.
// - "Routed to" (§3 Accounts, as the gate routes asks): a pipeline's person is its account when
//   that account is the engineer (engineer: true in config), else the engineer.
// - cancel { task }: engine.handle({ kind: 'cancel', task }). Unknown task → 404; a task that is
//   not a pipeline root → 400 bad_request "cancel takes a pipeline root" (the engine would throw
//   a codeless NotRoutedYet); only the pipeline's own account may cancel it, anyone else → 403.
//   cancel of a root whose pipeline is closed or cancelled answers 200 (the engine resolves it and
//   changes nothing, engine.test.ts).
// - retry { task }: engine.handle({ kind: 'retry', task, by }), `by` the attachment's account (a rounds grant names it). Unknown → 404; allowed for the
//   pipeline's account or the engineer (engineering escalations on the second person's pipelines
//   reach the owner, §3, §4 Escalation), anyone else → 403; a task not in failed, escalated or
//   dep-failed → 409 conflict.
// - An Error the engine throws with no code (anything the handler did not pre-check) is 500
//   internal, and its text is not answered (the server's rule).
// - answer { question, text }: engine.handle({ kind: 'answer', question, answer: text, by: 'user' })
//   (the user rung, §4 Escalation); the handler writes nothing to `questions` itself. Unknown → 404;
//   not open → 409. Only the account the question is routed to may answer it (the routed-to rule
//   above, from the question's task's pipeline: a question on the second person's pipeline is the
//   owner's to answer, not hers); anyone else → 403.
// - approve, exactly one of:
//     { ask, scope? }  gate.approve(ask, scope ?? 'once', actingAccount) (§9 `/fleet approve <ask>
//                      [once|task|type]`; once is the narrowest). The gate's refusals, thrown as
//                      Errors carrying `code`, map: not_found → 404, conflict → 409, forbidden →
//                      403 forbidden_peer; an Error with no such code → 500.
//     { spec }         engine.approveAhead(spec, actingAccount) (§4 Merge, ahead of time): spec is
//                      a pipeline root; not one → 404; its account ≠ actingAccount → 403; not open → 409.
//     { check }        engine.handle({ kind: 'user-check', task: check, decision: 'accept', by:
//                      actingAccount }) (G15). Unknown task → 404; its pipeline's account ≠
//                      actingAccount → 403 (a user check is its pipeline account's person's, §3);
//                      not performed by user or not needs-approval → 409.
//   none or several → 400.
// - deny, exactly one of { ask, notes? } → gate.deny(ask, notes, actingAccount), with a non-empty
//   default reason when notes is absent (same error map); { check, notes? } → the user-check event
//   with decision 'send-back' and the notes (same checks as approve { check }).
// - grants { type? } → { grants: GrantRow[] }: the active (unrevoked) grants, every agent type's
//   or one type's, ordered by id; household-wide (no account filter).
// - revoke { grant } → store.grants.revoke(grant, actingAccount). Unknown → 404; already revoked → 409.
// - status {} → { account, dev, counts, running, queued, asks_pending, pipelines, endpoint } for the
//   attachment's account: counts has every TASK_STATES key, counting the node tasks of that
//   account's OPEN pipelines (child pipelines included, as they carry the account) plus the
//   tasks finished in the last 24 h (so done and cancelled do not grow without bound), and never a
//   '@root' container nor a spawn or join step (each sits in running while open); running = counts.running; queued =
//   counts.queued; asks_pending = store.asks.pending(account).length (asks on the second person's
//   pipelines are routed to the owner, so hers stay 0); endpoint = the llama-router health exactly
//   as `endpoints` gives this peer (below); dev = deps.dev.
//   3b, G469 (d), G500 (STEP-3-PLAN §3 3b, §6; G439): HandlerDeps gains
//     anthropicState?: (account: AccountName) => DownState | undefined
//   (not the scheduler's `anthropicDown`, which is the reason string). wire.ts composes it beside anthropicDown
//   (orchestrator's ruling G523): a refused `claude` version (G442) is { kind: 'config', reason: <the same text
//   wire.ts's anthropicDown gives> } with no `until`, for every account; otherwise AnthropicDowns.state (down.ts).
//   That composition is pinned end to end in test/daemon/wiring-anthropic.test.ts V3. Without the dep, status
//   has no `anthropic` key. With it, status gains `anthropic: { account, down?: { kind, reason, until? } }[]`: one
//   entry per configured account whose config has `anthropic`, sorted by name (as `token` sorts); `down` absent
//   while its launches may go, else exactly { kind, reason, until? } (no `since`); `until` a finite Unix ms time (api:
//   the probe; rate: its clear time) or absent: a rate with until Infinity has no `until` key and its reason says
//   "until a restart or a later … event"; auth and config have none. Never a serialised Infinity (JSON's `null`).
//   Proposed here (G524, not G500's text): every attachment's status lists every Anthropic account, so the second
//   account's chat sees the owner's down too (a down is no secret, and a shared account cap affects both).
// - endpoints {} → monitor.view() (G10). For an allowlisted peer (ctx.actingAccount set): the view
//   verbatim plus `key`: keyStatus() without the key itself ({ ok: true } or { ok: false, reason,
//   message }). For any other peer (the fleet uid): no `key` field, and a
//   config_error health is reduced to { state: 'config_error' } (its reason and message are the
//   key's status); every other field verbatim. The key's bytes never appear in any answer.

import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { SocketServer } from '../../src/socket/server.ts';
import { ACTING_CALLS, LATER_CALLS, type CallSpec } from '../../src/socket/protocol.ts';
import { TASK_STATES } from '../../src/domain.ts';
import { RETRYABLE_STATES } from '../../src/templates/states.ts';
import { checkOptions } from '../../src/socket/handlers/check-actions.ts';
import { AnthropicDowns } from '../../src/anthropic/down.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';
import { removeTree } from '../helpers/tmp.ts';
import { FLEET_UID, OWNER_UID, PEERS, loadHarnessConfig, staticSource, type Reply } from '../helpers/socket-client.ts';
import {
  FAKE_ROOT, KEY_FILE, ROUTER_SECRET, VIEW_AUTH, VIEW_DOWN, VIEW_KEY_MISSING, VIEW_UP,
  ask, closeAllHandlerServers, finish, gateRefusal, node, pipeline, startHandlerServer, userCheck,
  type Deps, type HandlerHarness,
} from './handler-fakes.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

afterEach(closeAllHandlerServers);

const SCRATCH = 'local/afward/scratch';
const SCRATCH_TWO = 'local/afward/scratch-two';
const NESTED = 'github/o/nested';   // the second account's, checkout <work>/scratch/vendor/nested

type Factory = (deps: Deps) => CallSpec<any, any>;

/** Load one handler module in `before`, so a missing file fails only its own describe. */
function handlerModule(file: string, exportName: string): () => Factory {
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

// =============================================================================================
describe('create_task (create-task.ts)', () => {
  const factory = handlerModule('create-task.ts', 'createTaskCall');
  const start = (opts: Partial<Parameters<typeof startHandlerServer>[0]> = {}): Promise<HandlerHarness> =>
    startHandlerServer({ calls: (d) => [factory()(d)], ...opts });

  it('is registered as create_task, not acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'create_task');
    assert.equal(spec.acting, false);
  });

  it("assigns a template with the attachment's account and the chat's project, and returns the root id", async () => {
    const h = await start();
    const a = await h.attach({ cwd: join(h.work, 'scratch', 'src') });
    const data = ok(await h.callAs(a, 'create_task', { template: 'linear', input: { brief: 'add a flag' } }));
    assert.deepEqual(data, { root: FAKE_ROOT });
    assert.deepEqual(h.engine.assigned, [{
      account: 'owner', project: SCRATCH, template: 'linear', input: { brief: 'add a flag' }, created_by: 'owner',
      created_session: h.store.attachments.get(a)!.session_id,
    }]);
  });

  it('4b: the assign carries the attachment\'s session id as created_session (the creating chat gets the digests)', async () => {
    const h = await start();
    const a = await h.attach({ cwd: join(h.work, 'scratch'), session_id: 'sess-creator' });
    ok(await h.callAs(a, 'create_task', { template: 'linear', input: 'x' }));
    assert.equal(h.engine.assigned[0]!.created_session, 'sess-creator');
  });

  it('a project given in the body wins over the chat\'s', async () => {
    const h = await start();
    const a = await h.attach({ cwd: join(h.work, 'scratch') });
    ok(await h.callAs(a, 'create_task', { project: SCRATCH_TWO, template: 'linear', input: 'x' }));
    assert.equal(h.engine.assigned[0]!.project, SCRATCH_TWO);
  });

  it('a project with no merge.json is refused up front: 400, nothing assigned (2026-11-06: every launch failed)', async () => {
    const h = await start();
    const a = await h.attach({ cwd: join(h.work, 'scratch') });
    const r = await h.callAs(a, 'create_task', { project: 'local/afward/plain', template: 'linear', input: 'x' });
    assert.equal(r.status, 400);
    assert.match(r.text, /no merge\.json/);
    assert.equal(h.engine.assigned.length, 0);
  });

  it('a chat in no project and no project given assigns with project null', async () => {
    const h = await start();
    const a = await h.attach({ cwd: '/' });
    ok(await h.callAs(a, 'create_task', { template: 'linear', input: 'x' }));
    assert.equal(h.engine.assigned[0]!.project, null);
  });

  it('a task (one agent type) is assigned with `task` and no template', async () => {
    const h = await start();
    const a = await h.attach({ cwd: join(h.work, 'scratch') });
    const data = ok(await h.callAs(a, 'create_task', { task: 'implementer', input: 'fix the typo' }));
    assert.deepEqual(data, { root: FAKE_ROOT });
    assert.deepEqual(h.engine.assigned, [{
      account: 'owner', project: SCRATCH, task: 'implementer', input: 'fix the typo', created_by: 'owner',
      created_session: h.store.attachments.get(a)!.session_id,
    }]);
  });

  it('passes the optional fields through, and only those given', async () => {
    const h = await start();
    const root = pipeline(h.store);
    const dep = node(h.store, root);
    const a = await h.attach({ cwd: join(h.work, 'scratch') });
    ok(await h.callAs(a, 'create_task', {
      template: 'linear', input: 'x', deps: [dep], priority: 5, judge: 'general', max_attempts: 3,
      rounds: { test: 1 }, active_ms: 600_000,
    }));
    assert.deepEqual(h.engine.assigned, [{
      account: 'owner', project: SCRATCH, template: 'linear', input: 'x', deps: [dep], priority: 5, judge: 'general',
      max_attempts: 3, rounds: { test: 1 }, active_ms: 600_000, created_by: 'owner',
      created_session: h.store.attachments.get(a)!.session_id,
    }]);
  });

  it("the second account's own chat assigns for that account", async () => {
    const h = await start();
    const a = await h.attach({ account: 'second' }, PEERS.second);
    ok(await h.callAs(a, 'create_task', { project: NESTED, template: 'linear', input: 'x' }, PEERS.second));
    assert.equal(h.engine.assigned[0]!.account, 'second');
    assert.equal(h.engine.assigned[0]!.project, NESTED);
    assert.equal(h.engine.assigned[0]!.created_by, 'second');
  });

  it('a project of another account, given in the body, is 403 and nothing is assigned (G9)', async () => {
    const h = await start();
    const a = await h.attach({ cwd: '/' });
    refused(await h.callAs(a, 'create_task', { project: NESTED, template: 'linear', input: 'x' }), 403, 'forbidden_peer');
    assert.equal(h.engine.assigned.length, 0);
  });

  it("a chat whose cwd is in another account's checkout, with no project given, is 403 (G9)", async () => {
    const h = await start();
    const a = await h.attach({ cwd: join(h.work, 'scratch', 'vendor', 'nested', 'lib') });
    refused(await h.callAs(a, 'create_task', { template: 'linear', input: 'x' }), 403, 'forbidden_peer');
    assert.equal(h.engine.assigned.length, 0);
  });

  it('the account comes from the attachment, never the body (an `account` key is 400)', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'create_task', { account: 'second', template: 'linear', input: 'x' }), 400, 'bad_request');
    assert.equal(h.engine.assigned.length, 0);
  });

  for (const [what, body] of [
    ['both template and task', { template: 'linear', task: 'implementer', input: 'x' }],
    ['neither template nor task', { input: 'x' }],
    ['no input', { template: 'linear' }],
    ['an unknown key', { template: 'linear', input: 'x', colour: 'red' }],
    ['a non-integer dep', { template: 'linear', input: 'x', deps: ['3'] }],
    ['a bad judge', { template: 'linear', input: 'x', judge: 'fable' }],
  ] as const) {
    it(`${what} → 400, nothing assigned`, async () => {
      const h = await start();
      const a = await h.attach();
      refused(await h.callAs(a, 'create_task', body as Record<string, unknown>), 400, 'bad_request');
      assert.equal(h.engine.assigned.length, 0);
    });
  }

  it("a dep that is a task of another account's pipeline is 403 and nothing is assigned", async () => {
    const h = await start();
    const theirs = node(h.store, pipeline(h.store, 'second', NESTED));
    const a = await h.attach({ cwd: join(h.work, 'scratch') });
    refused(await h.callAs(a, 'create_task', { template: 'linear', input: 'x', deps: [theirs] }), 403, 'forbidden_peer');
    assert.equal(h.engine.assigned.length, 0);
  });

  for (const [what, body] of [
    ['an unknown template', { template: 'no-such-template', input: 'x' }],
    ['an unknown agent type', { task: 'no-such-type', input: 'x' }],
    ['an unknown project', { project: 'local/afward/nope', template: 'linear', input: 'x' }],
    ['an unknown dep', { template: 'linear', input: 'x', deps: [4242] }],
  ] as const) {
    it(`${what} → 404, nothing assigned`, async () => {
      const h = await start();
      const a = await h.attach();
      refused(await h.callAs(a, 'create_task', body as Record<string, unknown>), 404, 'not_found');
      assert.equal(h.engine.assigned.length, 0);
    });
  }
});

// =============================================================================================
describe('cancel (cancel.ts)', () => {
  const factory = handlerModule('cancel.ts', 'cancelCall');
  const start = (): Promise<HandlerHarness> => startHandlerServer({ calls: (d) => [factory()(d)] });

  it('is registered as cancel, not acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'cancel');
    assert.equal(spec.acting, false);
  });

  it('a non-root task → 400 bad_request (cancel takes a pipeline root), no event', async () => {
    const h = await start();
    const root = pipeline(h.store);
    const n = node(h.store, root, { state: 'running' });
    const a = await h.attach();
    refused(await h.callAs(a, 'cancel', { task: n }), 400, 'bad_request');
    assert.equal(h.engine.events.length, 0);
  });

  it('an uncoded engine error → 500 internal, its text not answered', async () => {
    const h = await start();
    const root = pipeline(h.store);
    h.engine.handleError = new Error('engine detail /home/fleet/state/secret');
    const a = await h.attach();
    const r = await h.callAs(a, 'cancel', { task: root });
    refused(r, 500, 'internal');
    assert.ok(!r.text.includes('/home/fleet/state/secret'));
  });

  it('sends the engine a cancel event for the task', async () => {
    const h = await start();
    const root = pipeline(h.store);
    node(h.store, root, { state: 'running' });
    const a = await h.attach();
    ok(await h.callAs(a, 'cancel', { task: root }));
    assert.deepEqual(h.engine.events, [{ kind: 'cancel', task: root }]);
  });

  for (const how of ['closed', 'cancelled'] as const) {
    it(`a ${how} pipeline's cancel answers 200 (the engine changes nothing)`, async () => {
      const h = await start();
      const root = pipeline(h.store);
      node(h.store, root, { state: 'done' });
      finish(h.store, root, how);
      const a = await h.attach();
      ok(await h.callAs(a, 'cancel', { task: root }));
    });
  }

  it('an unknown task → 404, no event', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'cancel', { task: 4242 }), 404, 'not_found');
    assert.equal(h.engine.events.length, 0);
  });

  it("another account's pipeline → 403, no event (the engineer included: cancel is the pipeline account's only)", async () => {
    const h = await start();
    const root = pipeline(h.store, 'second', NESTED);
    const a = await h.attach();
    refused(await h.callAs(a, 'cancel', { task: root }), 403, 'forbidden_peer');
    assert.equal(h.engine.events.length, 0);
  });

  it("the second account's own chat may cancel her pipeline", async () => {
    const h = await start();
    const root = pipeline(h.store, 'second', NESTED);
    const a = await h.attach({ account: 'second' }, PEERS.second);
    ok(await h.callAs(a, 'cancel', { task: root }, PEERS.second));
    assert.deepEqual(h.engine.events, [{ kind: 'cancel', task: root }]);
  });

  it('a body without task, or with a non-integer one → 400', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'cancel', {}), 400, 'bad_request');
    refused(await h.callAs(a, 'cancel', { task: 'x' }), 400, 'bad_request');
  });
});

// =============================================================================================
describe('retry (retry.ts)', () => {
  const factory = handlerModule('retry.ts', 'retryCall');
  const start = (): Promise<HandlerHarness> => startHandlerServer({ calls: (d) => [factory()(d)] });

  it('is registered as retry, not acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'retry');
    assert.equal(spec.acting, false);
  });

  it('sends the engine a retry event for the task', async () => {
    const h = await start();
    const root = pipeline(h.store);
    const t = node(h.store, root, { state: 'failed' });
    const a = await h.attach();
    ok(await h.callAs(a, 'retry', { task: t }));
    assert.deepEqual(h.engine.events, [{ kind: 'retry', task: t, by: 'owner' }]);
  });

  it('an unknown task → 404', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'retry', { task: 4242 }), 404, 'not_found');
    assert.equal(h.engine.events.length, 0);
  });

  for (const state of RETRYABLE_STATES) {
    it(`a ${state} task is retried`, async () => {
      const h = await start();
      const t = node(h.store, pipeline(h.store), { state });
      ok(await h.callAs(await h.attach(), 'retry', { task: t }));
      assert.deepEqual(h.engine.events, [{ kind: 'retry', task: t, by: 'owner' }]);
    });
  }

  for (const state of ['queued', 'running', 'done', 'cancelled', 'needs-input'] as const) {
    it(`a ${state} task → 409 conflict, no event`, async () => {
      const h = await start();
      const t = node(h.store, pipeline(h.store), { state });
      refused(await h.callAs(await h.attach(), 'retry', { task: t }), 409, 'conflict');
      assert.equal(h.engine.events.length, 0);
    });
  }

  it("the engineer (owner) may retry a task on the second account's pipeline (§3, §4 Escalation)", async () => {
    const h = await start();
    const t = node(h.store, pipeline(h.store, 'second', NESTED), { state: 'escalated' });
    ok(await h.callAs(await h.attach(), 'retry', { task: t }));
    assert.deepEqual(h.engine.events, [{ kind: 'retry', task: t, by: 'owner' }]);
  });

  it('the second account may retry her own task', async () => {
    const h = await start();
    const t = node(h.store, pipeline(h.store, 'second', NESTED), { state: 'failed' });
    const a = await h.attach({ account: 'second' }, PEERS.second);
    ok(await h.callAs(a, 'retry', { task: t }, PEERS.second));
    assert.deepEqual(h.engine.events, [{ kind: 'retry', task: t, by: 'second' }]);
  });

  it("the second account may not retry the owner's task → 403", async () => {
    const h = await start();
    const t = node(h.store, pipeline(h.store), { state: 'failed' });
    const a = await h.attach({ account: 'second' }, PEERS.second);
    refused(await h.callAs(a, 'retry', { task: t }, PEERS.second), 403, 'forbidden_peer');
    assert.equal(h.engine.events.length, 0);
  });

  it('an uncoded engine error → 500 internal, its text not answered', async () => {
    const h = await start();
    const t = node(h.store, pipeline(h.store), { state: 'failed' });
    h.engine.handleError = new Error('engine detail /home/fleet/state/secret');
    const r = await h.callAs(await h.attach(), 'retry', { task: t });
    refused(r, 500, 'internal');
    assert.ok(!r.text.includes('/home/fleet/state/secret'));
  });

  it('an unknown key → 400', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'retry', { task: 1, force: true }), 400, 'bad_request');
  });
});

// =============================================================================================
describe('answer (answer.ts)', () => {
  const factory = handlerModule('answer.ts', 'answerCall');
  const start = (): Promise<HandlerHarness> => startHandlerServer({ calls: (d) => [factory()(d)] });

  function question(h: HandlerHarness, account = 'owner'): { task: number; q: number } {
    const root = account === 'owner' ? pipeline(h.store) : pipeline(h.store, account, NESTED);
    const task = node(h.store, root, { state: 'needs-input' });
    const q = h.store.questions.create({ task, question: 'Which flag name?', citations: [], rung: 'user' });
    return { task, q };
  }

  it('is registered as answer, not acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'answer');
    assert.equal(spec.acting, false);
  });

  it('sends the answer event at the user rung, and writes nothing to questions itself', async () => {
    const h = await start();
    const { q } = question(h);
    const a = await h.attach();
    ok(await h.callAs(a, 'answer', { question: q, text: 'call it --dry-run' }));
    assert.deepEqual(h.engine.events, [{ kind: 'answer', question: q, answer: 'call it --dry-run', by: 'user' }]);
    assert.equal(h.store.questions.get(q)!.state, 'open', 'the engine (a fake here) records the answer');
  });

  it("a question on the second account's pipeline is routed to the engineer: the owner answers it (§3)", async () => {
    const h = await start();
    const { q } = question(h, 'second');
    const a = await h.attach();
    ok(await h.callAs(a, 'answer', { question: q, text: 'yes' }));
    assert.deepEqual(h.engine.events, [{ kind: 'answer', question: q, answer: 'yes', by: 'user' }]);
  });

  it("the second account may not answer a question on her own pipeline (it is routed to the owner) → 403", async () => {
    const h = await start();
    const { q } = question(h, 'second');
    const viaTerminal = await h.attach({ account: 'second' }, PEERS.second);
    refused(await h.callAs(viaTerminal, 'answer', { question: q, text: 'the blue one' }, PEERS.second), 403, 'forbidden_peer');
    assert.equal(h.engine.events.length, 0);
  });

  it("the second account may not answer a question on the owner's pipeline → 403", async () => {
    const h = await start();
    const { q } = question(h, 'owner');
    const a = await h.attach({ account: 'second' }, PEERS.second);
    refused(await h.callAs(a, 'answer', { question: q, text: 'no' }, PEERS.second), 403, 'forbidden_peer');
    assert.equal(h.engine.events.length, 0);
  });

  it('an unknown question → 404', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'answer', { question: 4242, text: 'x' }), 404, 'not_found');
    assert.equal(h.engine.events.length, 0);
  });

  it('a question no longer open → 409', async () => {
    const h = await start();
    const { q } = question(h);
    h.store.questions.answer(q, { answer: 'earlier', by: 'judge' });
    const a = await h.attach();
    refused(await h.callAs(a, 'answer', { question: q, text: 'late' }), 409, 'conflict');
    assert.equal(h.engine.events.length, 0);
  });

  it('a body without text, or with an empty one → 400', async () => {
    const h = await start();
    const { q } = question(h);
    const a = await h.attach();
    refused(await h.callAs(a, 'answer', { question: q }), 400, 'bad_request');
    refused(await h.callAs(a, 'answer', { question: q, text: '' }), 400, 'bad_request');
  });
});

// =============================================================================================
describe('approve (approve.ts)', () => {
  const factory = handlerModule('approve.ts', 'approveCall');
  const start = (opts: Partial<Parameters<typeof startHandlerServer>[0]> = {}): Promise<HandlerHarness> =>
    startHandlerServer({ calls: (d) => [factory()(d)], ...opts });

  it('is registered as approve, acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'approve');
    assert.equal(spec.acting, true);
  });

  describe('{ ask, scope }', () => {
    it("calls gate.approve with the scope, as the peer's account", async () => {
      const h = await start();
      const a = await h.attach();
      ok(await h.callAs(a, 'approve', { ask: 7, scope: 'type' }));
      assert.deepEqual(h.gate.approved, [{ ask: 7, scope: 'type', by: 'owner' }]);
    });

    it('scope defaults to once', async () => {
      const h = await start();
      const a = await h.attach();
      ok(await h.callAs(a, 'approve', { ask: 7 }));
      assert.deepEqual(h.gate.approved, [{ ask: 7, scope: 'once', by: 'owner' }]);
    });

    it("acts as the peer's account, not the attachment's (dev: the owner attached for the second account)", async () => {
      // --dev: fleetd runs as the owner, so the owner's uid may attach for anyone (G9), and an
      // acting call still acts for the peer's account (§2b).
      const h = await start({ dev: true, fleetUid: OWNER_UID });
      const a = await h.attach({ account: 'second' });
      ok(await h.callAs(a, 'approve', { ask: 9, scope: 'task' }));
      assert.deepEqual(h.gate.approved, [{ ask: 9, scope: 'task', by: 'owner' }]);
    });

    for (const [code, status, wire] of [
      ['not_found', 404, 'not_found'], ['conflict', 409, 'conflict'], ['forbidden', 403, 'forbidden_peer'],
    ] as const) {
      it(`the gate's ${code} refusal → ${status} ${wire}`, async () => {
        const h = await start();
        h.gate.error = gateRefusal(code);
        const a = await h.attach();
        refused(await h.callAs(a, 'approve', { ask: 7, scope: 'once' }), status, wire);
      });
    }

    it('any other gate error → 500 internal', async () => {
      const h = await start();
      h.gate.error = new Error('disk on fire');
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { ask: 7 }), 500, 'internal');
    });

    it('a bad scope → 400', async () => {
      const h = await start();
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { ask: 7, scope: 'forever' }), 400, 'bad_request');
      assert.equal(h.gate.approved.length, 0);
    });
  });

  describe('{ spec }', () => {
    it('records an ahead-of-time merge approval for that pipeline, as the peer\'s account (§4 Merge)', async () => {
      const h = await start();
      const root = pipeline(h.store);
      const a = await h.attach();
      ok(await h.callAs(a, 'approve', { spec: root }));
      assert.deepEqual(h.engine.ahead, [{ root, by: 'owner' }]);
      assert.equal(h.gate.approved.length, 0);
    });

    it('not a pipeline root → 404', async () => {
      const h = await start();
      const root = pipeline(h.store);
      const n = node(h.store, root);
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { spec: n }), 404, 'not_found');
      refused(await h.callAs(a, 'approve', { spec: 4242 }), 404, 'not_found');
      assert.equal(h.engine.ahead.length, 0);
    });

    it('a closed pipeline → 409', async () => {
      const h = await start();
      const root = pipeline(h.store);
      finish(h.store, root);
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { spec: root }), 409, 'conflict');
      assert.equal(h.engine.ahead.length, 0);
    });

    it("another account's pipeline → 403", async () => {
      const h = await start();
      const root = pipeline(h.store, 'second', NESTED);
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { spec: root }), 403, 'forbidden_peer');
      assert.equal(h.engine.ahead.length, 0);
    });
  });

  describe('{ check } (G15)', () => {
    it("completes a pending user check: user-check accept, by the peer's account", async () => {
      const h = await start();
      const root = pipeline(h.store);
      const c = userCheck(h.store, root);
      const a = await h.attach();
      ok(await h.callAs(a, 'approve', { check: c }));
      assert.deepEqual(h.engine.events, [{ kind: 'user-check', task: c, decision: 'accept', by: 'owner' }]);
    });

    it('an unknown task → 404', async () => {
      const h = await start();
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { check: 4242 }), 404, 'not_found');
      assert.equal(h.engine.events.length, 0);
    });

    it("a check on another account's pipeline → 403", async () => {
      const h = await start();
      const root = pipeline(h.store, 'second', NESTED);
      const c = userCheck(h.store, root);
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { check: c }), 403, 'forbidden_peer');
      assert.equal(h.engine.events.length, 0);
    });

    it('a task not performed by user → 409', async () => {
      const h = await start();
      const root = pipeline(h.store);
      const j = node(h.store, root, { fn: 'check', performer: { kind: 'judge' }, state: 'running' });
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { check: j }), 409, 'conflict');
      assert.equal(h.engine.events.length, 0);
    });

    it('a user check not waiting (done) → 409', async () => {
      const h = await start();
      const root = pipeline(h.store);
      const c = userCheck(h.store, root, 'done');
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', { check: c }), 409, 'conflict');
      assert.equal(h.engine.events.length, 0);
    });
    it("owner, 2026-11-15: a rung's accept whose task is no longer escalated → 409 with the reason; escalated → the engine", async () => {
      const h = await start();
      const root = pipeline(h.store);
      const subject = node(h.store, root, { node: 'check-cards', state: 'cancelled' });
      const esc = h.store.escalations.create({ task: subject, trigger: { kind: 'verdict-escalate' }, rung: 'user' });
      const c = node(h.store, root, { fn: 'check', performer: { kind: 'user' }, state: 'needs-approval', node: '@escalation' });
      h.store.db.prepare('UPDATE tasks SET trigger = ? WHERE id = ?').run(JSON.stringify({ escalation: esc }), c);
      const a = await h.attach();
      const r = await h.callAs(a, 'approve', { check: c });
      refused(r, 409, 'conflict');
      assert.match(r.text, new RegExp(`task ${subject} is cancelled, not escalated`));
      h.store.db.prepare(`UPDATE tasks SET state = 'escalated' WHERE id = ?`).run(subject);
      ok(await h.callAs(a, 'approve', { check: c }));
      assert.deepEqual(h.engine.events, [{ kind: 'user-check', task: c, decision: 'accept', by: 'owner' }]);
    });
  });

  describe('as the second account (her uid, sam, is allowlisted: an acting call acts for her)', () => {
    const asSecond = async (h: HandlerHarness, body: Record<string, unknown>): Promise<Reply> =>
      h.callAs(await h.attach({ account: 'second' }, PEERS.second), 'approve', body, PEERS.second);

    it("{ ask } → gate.approve by 'second'", async () => {
      const h = await start();
      ok(await asSecond(h, { ask: 11, scope: 'task' }));
      assert.deepEqual(h.gate.approved, [{ ask: 11, scope: 'task', by: 'second' }]);
    });

    it("{ spec } on her own pipeline → approveAhead by 'second'", async () => {
      const h = await start();
      const root = pipeline(h.store, 'second', NESTED);
      ok(await asSecond(h, { spec: root }));
      assert.deepEqual(h.engine.ahead, [{ root, by: 'second' }]);
    });

    it("{ check } on her own pipeline → user-check accept by 'second'", async () => {
      const h = await start();
      const c = userCheck(h.store, pipeline(h.store, 'second', NESTED));
      ok(await asSecond(h, { check: c }));
      assert.deepEqual(h.engine.events, [{ kind: 'user-check', task: c, decision: 'accept', by: 'second' }]);
    });

    it("{ spec } and { check } on the owner's pipeline → 403", async () => {
      const h = await start();
      const root = pipeline(h.store);
      const c = userCheck(h.store, root);
      refused(await asSecond(h, { spec: root }), 403, 'forbidden_peer');
      refused(await asSecond(h, { check: c }), 403, 'forbidden_peer');
      assert.equal(h.engine.ahead.length + h.engine.events.length, 0);
    });
  });

  it("dev: the owner's peer with an attachment for the second account still acts as owner: { spec } / { check } on her pipeline → 403", async () => {
    const h = await start({ dev: true, fleetUid: OWNER_UID });
    const root = pipeline(h.store, 'second', NESTED);
    const c = userCheck(h.store, root);
    const a = await h.attach({ account: 'second' });
    refused(await h.callAs(a, 'approve', { spec: root }), 403, 'forbidden_peer');
    refused(await h.callAs(a, 'approve', { check: c }), 403, 'forbidden_peer');
    assert.equal(h.engine.ahead.length + h.engine.events.length, 0);
  });

  for (const [what, body] of [
    ['no target', {}],
    ['ask and spec', { ask: 1, spec: 2 }],
    ['spec and check', { spec: 1, check: 2 }],
    ['scope with spec', { spec: 1, scope: 'once' }],
    ['a non-integer ask', { ask: 'one' }],
    ['an unknown key', { ask: 1, note: 'x' }],
  ] as const) {
    it(`${what} → 400`, async () => {
      const h = await start();
      const a = await h.attach();
      refused(await h.callAs(a, 'approve', body as Record<string, unknown>), 400, 'bad_request');
      assert.equal(h.gate.approved.length + h.engine.ahead.length + h.engine.events.length, 0);
    });
  }
});

// =============================================================================================
describe('deny (deny.ts)', () => {
  const factory = handlerModule('deny.ts', 'denyCall');
  const start = (opts: Partial<Parameters<typeof startHandlerServer>[0]> = {}): Promise<HandlerHarness> =>
    startHandlerServer({ calls: (d) => [factory()(d)], ...opts });

  it('is registered as deny, acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'deny');
    assert.equal(spec.acting, true);
  });

  it("{ ask, notes } calls gate.deny with the notes as the reason, as the peer's account", async () => {
    const h = await start();
    const a = await h.attach();
    ok(await h.callAs(a, 'deny', { ask: 7, notes: 'not from a worker' }));
    assert.deepEqual(h.gate.denied, [{ ask: 7, reason: 'not from a worker', by: 'owner' }]);
  });

  it('{ ask } without notes passes a non-empty default reason', async () => {
    const h = await start();
    const a = await h.attach();
    ok(await h.callAs(a, 'deny', { ask: 7 }));
    assert.equal(h.gate.denied.length, 1);
    assert.equal(typeof h.gate.denied[0]!.reason, 'string');
    assert.ok(h.gate.denied[0]!.reason.length > 0);
    assert.equal(h.gate.denied[0]!.by, 'owner');
  });

  it("acts as the peer's account under dev, whatever the attachment claims", async () => {
    const h = await start({ dev: true, fleetUid: OWNER_UID });
    const a = await h.attach({ account: 'second' });
    ok(await h.callAs(a, 'deny', { ask: 3, notes: 'no' }));
    assert.equal(h.gate.denied[0]!.by, 'owner');
  });

  for (const [code, status, wire] of [
    ['not_found', 404, 'not_found'], ['conflict', 409, 'conflict'], ['forbidden', 403, 'forbidden_peer'],
  ] as const) {
    it(`the gate's ${code} refusal → ${status} ${wire}`, async () => {
      const h = await start();
      h.gate.error = gateRefusal(code);
      const a = await h.attach();
      refused(await h.callAs(a, 'deny', { ask: 7 }), status, wire);
    });
  }

  it('{ check, notes } sends the user check back with the notes (G15)', async () => {
    const h = await start();
    const root = pipeline(h.store);
    const c = userCheck(h.store, root);
    const a = await h.attach();
    ok(await h.callAs(a, 'deny', { check: c, notes: 'the header is wrong' }));
    assert.deepEqual(h.engine.events, [
      { kind: 'user-check', task: c, decision: 'send-back', notes: 'the header is wrong', by: 'owner' },
    ]);
    assert.equal(h.gate.denied.length, 0);
  });

  /** A user-rung check of an escalation on `root`'s pipeline; with `qa`, the spec is in an open QA defect round. */
  function escalationRung(store: Store, root: TaskId, qa: boolean, revision: Record<string, unknown> = {}, trigger: unknown = { kind: 'rounds' }): TaskId {
    const subject = node(store, root, { node: 'decompose', state: 'needs-input' });
    const esc = store.escalations.create({ task: subject, trigger: trigger as never, rung: 'user' });
    const c = node(store, root, { fn: 'check', performer: { kind: 'user' }, state: 'needs-approval', node: '@escalation' });
    store.db.prepare('UPDATE tasks SET trigger = ? WHERE id = ?').run(JSON.stringify({ escalation: esc }), c);
    if (qa) store.db.prepare('UPDATE tasks SET notes = ? WHERE id = ?').run(JSON.stringify({ revision: { phase: 'cards', carry_snapshot: false, qa: [999], ...revision } }), root);
    return c;
  }

  const LABELLED = { defects: [{ label: 'D1', qa: 999, description: 'd1' }, { label: 'D2', qa: 999, description: 'd2' }, { label: 'D3', qa: 999, description: 'd3' }],
    dismissed: [{ label: 'D3', by: 'fable', reason: 'fixed' }] };

  it('owner, 2026-11-15: { dismiss_defects: [labels] } sends those labels; an unknown or already dismissed label is 409 with the reason', async () => {
    const h = await start();
    const c = escalationRung(h.store, pipeline(h.store), true, LABELLED);
    const a = await h.attach();
    for (const [labels, why] of [[['D9'], /D9 is not a kept defect of this round; its labels are D1, D2, D3/], [['D3'], /D3 is already dismissed/]] as const) {
      const r = await h.callAs(a, 'deny', { check: c, notes: 'x', dismiss_defects: labels });
      refused(r, 409, 'conflict');
      assert.match(r.text, why);
    }
    refused(await h.callAs(a, 'deny', { check: c, notes: 'x', dismiss_defects: [] }), 400, 'bad_request');
    // Some of them retries the escalated task, as accept does: refused while it is not escalated.
    const notRetryable = await h.callAs(a, 'deny', { check: c, notes: 'x', dismiss_defects: ['D2'] });
    refused(notRetryable, 409, 'conflict');
    assert.match(notRetryable.text, /is needs-input, not escalated/);
    assert.equal(h.engine.events.length, 0);
    const esc = h.store.escalations.get((h.store.tasks.get(c)!.trigger as { escalation: number }).escalation)!;
    h.store.db.prepare(`UPDATE tasks SET state = 'escalated' WHERE id = ?`).run(esc.task);
    ok(await h.callAs(a, 'deny', { check: c, notes: 'false positive', dismiss_defects: ['D2'] }));
    assert.deepEqual(h.engine.events, [{ kind: 'user-check', task: c, decision: 'dismiss-defects', notes: 'false positive', by: 'owner', defects: ['D2'] }]);
  });

  it('a partial dismissal is not offered, and is 409, where its retry cannot move: a task not escalated, a refused card delta', async () => {
    const h = await start();
    const a = await h.attach();
    const notEscalated = escalationRung(h.store, pipeline(h.store), true, LABELLED);
    const dismissOf = (c: TaskId) => checkOptions(h.store, h.store.tasks.get(c)!).actions.find((x) => x.decision === 'dismiss-defects');
    assert.deepEqual(dismissOf(notEscalated)?.defects, [], 'dismiss-all only');
    const delta = escalationRung(h.store, pipeline(h.store), true, LABELLED,
      { kind: 'effect', effect: 'deliver-delta', error: 'delta refused', op: { op: 'deliver-delta', task: 1, spec: 1, from: 1 } });
    assert.deepEqual(dismissOf(delta)?.defects, [], 'dismiss-all only');
    const r = await h.callAs(a, 'deny', { check: delta, notes: 'x', dismiss_defects: ['D2'] });
    refused(r, 409, 'conflict');
    assert.match(r.text, /refused card delta/);
    assert.equal(h.engine.events.length, 0);
  });

  it('owner, 2026-11-15: a send-back fleetd cannot route is 409 with the reason (a rung; a check with no send_back target)', async () => {
    const h = await start();
    const a = await h.attach();
    const rung = escalationRung(h.store, pipeline(h.store), false);
    const r = await h.callAs(a, 'deny', { check: rung, notes: 'x' });
    refused(r, 409, 'conflict');
    assert.match(r.text, /send-back at your rung is not routed/);
    const root = pipeline(h.store);
    h.store.db.prepare('UPDATE pipelines SET template_def = ? WHERE root = ?').run(JSON.stringify({ nodes: [{ id: 'merge-approval', function: 'check', by: 'user', approval: 'merge' }] }), root);
    const merge = node(h.store, root, { fn: 'check', performer: { kind: 'user' }, state: 'needs-approval', node: 'merge-approval' });
    const m = await h.callAs(a, 'deny', { check: merge, notes: 'x' });
    refused(m, 409, 'conflict');
    assert.match(m.text, /merge-approval has no send-back target/);
    assert.equal(h.engine.events.length, 0);
  });

  it("2026-11-15: the engineer may answer the ladder's user rung on the second account's pipeline; her own user checks stay hers", async () => {
    const h = await start();
    const theirs = pipeline(h.store, 'second', NESTED);
    const rung = escalationRung(h.store, theirs, true);
    const approval = userCheck(h.store, theirs);
    const a = await h.attach();
    ok(await h.callAs(a, 'deny', { check: rung, notes: 'try the other API', dismiss_defects: true }));
    refused(await h.callAs(a, 'deny', { check: approval, notes: 'no' }), 403, 'forbidden_peer');
    assert.deepEqual(h.engine.events.map((e) => (e as { task?: number }).task), [rung]);
  });

  it('G81: a dismissal outside an open QA defect round is 409 with the reason, and nothing reaches the engine', async () => {
    const h = await start();
    const a = await h.attach();
    for (const c of [userCheck(h.store, pipeline(h.store)), escalationRung(h.store, pipeline(h.store), false)]) {
      const r = await h.callAs(a, 'deny', { check: c, notes: 'already fixed', dismiss_defects: true });
      refused(r, 409, 'conflict');
      assert.match(r.text, /no kept defects to dismiss|dismisses kept defects/);
    }
    assert.equal(h.engine.events.length, 0);
  });

  it('G81 (owner, 2026-11-15): { check, notes, dismiss_defects: true } sends a dismissal of the kept defects, its notes the reason', async () => {
    const h = await start();
    const c = escalationRung(h.store, pipeline(h.store), true);
    const a = await h.attach();
    ok(await h.callAs(a, 'deny', { check: c, notes: 'already fixed', dismiss_defects: true }));
    assert.deepEqual(h.engine.events, [
      { kind: 'user-check', task: c, decision: 'dismiss-defects', notes: 'already fixed', by: 'owner' },
    ]);
    for (const body of [{ check: c, dismiss_defects: true }, { check: c, notes: ' ', dismiss_defects: true },
      { ask: 1, notes: 'x', dismiss_defects: true }, { check: c, notes: 'x', dismiss_defects: false }]) {
      refused(await h.callAs(a, 'deny', body), 400, 'bad_request');
    }
    assert.equal(h.engine.events.length, 1);
  });

  it('{ check } refusals: unknown → 404, another account → 403, not a pending user check → 409', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'deny', { check: 4242, notes: 'x' }), 404, 'not_found');
    const theirs = userCheck(h.store, pipeline(h.store, 'second', NESTED));
    refused(await h.callAs(a, 'deny', { check: theirs, notes: 'x' }), 403, 'forbidden_peer');
    const done = userCheck(h.store, pipeline(h.store), 'done');
    refused(await h.callAs(a, 'deny', { check: done, notes: 'x' }), 409, 'conflict');
    const worker = node(h.store, pipeline(h.store), { state: 'running' });
    refused(await h.callAs(a, 'deny', { check: worker, notes: 'x' }), 409, 'conflict');
    assert.equal(h.engine.events.length, 0);
  });

  it("as the second account (allowlisted): { ask } and { check } on her pipeline act as 'second'; { check } on the owner's → 403", async () => {
    const h = await start();
    const a = await h.attach({ account: 'second' }, PEERS.second);
    ok(await h.callAs(a, 'deny', { ask: 12, notes: 'not that' }, PEERS.second));
    assert.deepEqual(h.gate.denied, [{ ask: 12, reason: 'not that', by: 'second' }]);
    const hers = userCheck(h.store, pipeline(h.store, 'second', NESTED));
    ok(await h.callAs(a, 'deny', { check: hers, notes: 'wrong colour' }, PEERS.second));
    assert.deepEqual(h.engine.events, [
      { kind: 'user-check', task: hers, decision: 'send-back', notes: 'wrong colour', by: 'second' },
    ]);
    const his = userCheck(h.store, pipeline(h.store));
    refused(await h.callAs(a, 'deny', { check: his, notes: 'x' }, PEERS.second), 403, 'forbidden_peer');
    assert.equal(h.engine.events.length, 1);
  });

  it("dev: the owner's peer with an attachment for the second account: { check } on her pipeline → 403", async () => {
    const h = await start({ dev: true, fleetUid: OWNER_UID });
    const c = userCheck(h.store, pipeline(h.store, 'second', NESTED));
    const a = await h.attach({ account: 'second' });
    refused(await h.callAs(a, 'deny', { check: c, notes: 'x' }), 403, 'forbidden_peer');
    assert.equal(h.engine.events.length, 0);
  });

  for (const [what, body] of [
    ['no target', { notes: 'x' }],
    ['ask and check', { ask: 1, check: 2 }],
    ['a scope', { ask: 1, scope: 'once' }],
    ['non-string notes', { ask: 1, notes: 5 }],
  ] as const) {
    it(`${what} → 400`, async () => {
      const h = await start();
      const a = await h.attach();
      refused(await h.callAs(a, 'deny', body as Record<string, unknown>), 400, 'bad_request');
      assert.equal(h.gate.denied.length + h.engine.events.length, 0);
    });
  }
});

// =============================================================================================
describe('grants (grants.ts)', () => {
  const factory = handlerModule('grants.ts', 'grantsCall');
  const start = (): Promise<HandlerHarness> => startHandlerServer({ calls: (d) => [factory()(d)] });

  function seed(h: HandlerHarness): { a: number; b: number; c: number; revoked: number } {
    const g = h.store.grants;
    const a = g.add({ agent_type: 'implementer', tool: 'Bash', scope_key: 'Bash:npm publish', by: 'owner' });
    const revoked = g.add({ agent_type: 'implementer', tool: 'Bash', scope_key: 'Bash:curl', by: 'owner' });
    const b = g.add({ agent_type: 'fixer', tool: 'Bash', scope_key: 'Bash:cargo publish', by: 'owner' });
    const c = g.add({ agent_type: 'implementer', tool: 'WebFetch', scope_key: 'WebFetch:example.com', by: 'owner' });
    g.revoke(revoked, 'owner');
    return { a, b, c, revoked };
  }

  it('is registered as grants, acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'grants');
    assert.equal(spec.acting, true);
  });

  it('lists every active grant of every agent type, by id, revoked ones left out', async () => {
    const h = await start();
    const { a, b, c } = seed(h);
    const data = ok(await h.callAs(await h.attach(), 'grants', {}));
    assert.deepEqual(data.grants.map((x: { id: number }) => x.id), [a, b, c]);
    assert.deepEqual(data.grants[0], h.store.grants.get(a));
  });

  it('{ type } lists that agent type\'s active grants only', async () => {
    const h = await start();
    const { a, c } = seed(h);
    const data = ok(await h.callAs(await h.attach(), 'grants', { type: 'implementer' }));
    assert.deepEqual(data.grants.map((x: { id: number }) => x.id), [a, c]);
  });

  it('no grants → an empty list', async () => {
    const h = await start();
    assert.deepEqual(ok(await h.callAs(await h.attach(), 'grants', {})), { grants: [] });
  });

  it('an unknown key → 400', async () => {
    const h = await start();
    refused(await h.callAs(await h.attach(), 'grants', { all: true }), 400, 'bad_request');
  });
});

// =============================================================================================
describe('revoke (revoke.ts)', () => {
  const factory = handlerModule('revoke.ts', 'revokeCall');
  const start = (opts: Partial<Parameters<typeof startHandlerServer>[0]> = {}): Promise<HandlerHarness> =>
    startHandlerServer({ calls: (d) => [factory()(d)], ...opts });

  it('is registered as revoke, acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'revoke');
    assert.equal(spec.acting, true);
  });

  it("revokes the grant as the peer's account", async () => {
    const h = await start();
    const id = h.store.grants.add({ agent_type: 'implementer', tool: 'Bash', scope_key: 'Bash:npm publish', by: 'owner' });
    ok(await h.callAs(await h.attach(), 'revoke', { grant: id }));
    const row = h.store.grants.get(id)!;
    assert.equal(row.revoked_at, T0);
    assert.equal(row.revoked_by, 'owner');
    assert.deepEqual(h.store.grants.active('implementer'), []);
  });

  it("dev: revoked_by is the peer's account, not the attachment's", async () => {
    const h = await start({ dev: true, fleetUid: OWNER_UID });
    const id = h.store.grants.add({ agent_type: 'implementer', tool: 'Bash', scope_key: 'Bash:x', by: 'owner' });
    ok(await h.callAs(await h.attach({ account: 'second' }), 'revoke', { grant: id }));
    assert.equal(h.store.grants.get(id)!.revoked_by, 'owner');
  });

  it("as the second account (allowlisted): revoked_by is 'second'", async () => {
    const h = await start();
    const id = h.store.grants.add({ agent_type: 'implementer', tool: 'Bash', scope_key: 'Bash:x', by: 'owner' });
    const a = await h.attach({ account: 'second' }, PEERS.second);
    ok(await h.callAs(a, 'revoke', { grant: id }, PEERS.second));
    assert.equal(h.store.grants.get(id)!.revoked_by, 'second');
  });

  it('an unknown grant → 404', async () => {
    const h = await start();
    refused(await h.callAs(await h.attach(), 'revoke', { grant: 4242 }), 404, 'not_found');
  });

  it('an already revoked grant → 409, and it stays revoked as it was', async () => {
    const h = await start();
    const id = h.store.grants.add({ agent_type: 'implementer', tool: 'Bash', scope_key: 'Bash:x', by: 'owner' });
    h.store.grants.revoke(id, 'second');
    refused(await h.callAs(await h.attach(), 'revoke', { grant: id }), 409, 'conflict');
    assert.equal(h.store.grants.get(id)!.revoked_by, 'second');
  });

  it('no grant, or a non-integer one → 400', async () => {
    const h = await start();
    const a = await h.attach();
    refused(await h.callAs(a, 'revoke', {}), 400, 'bad_request');
    refused(await h.callAs(a, 'revoke', { grant: 1.5 }), 400, 'bad_request');
  });
});

// =============================================================================================
describe('status (status.ts)', () => {
  const factory = handlerModule('status.ts', 'statusCall');
  const start = (opts: Partial<Parameters<typeof startHandlerServer>[0]> = {}): Promise<HandlerHarness> =>
    startHandlerServer({ calls: (d) => [factory()(d)], ...opts });

  /** Owner: two open pipelines and a closed one; second: one pipeline. Returns the owner's expected counts. */
  function seed(h: HandlerHarness): Record<string, number> {
    const s = h.store;
    const p1 = pipeline(s);
    node(s, p1, { state: 'running' });
    node(s, p1, { state: 'running' });
    node(s, p1, { state: 'queued' });
    node(s, p1, { state: 'ready' });
    const p2 = pipeline(s, 'owner', SCRATCH_TWO);
    node(s, p2, { state: 'running' });
    node(s, p2, { state: 'needs-approval' });
    node(s, p2, { state: 'queued' });
    const p3 = pipeline(s);
    node(s, p3, { state: 'done' });
    node(s, p3, { state: 'failed' });
    finish(s, p3);
    const q = pipeline(s, 'second', NESTED);
    node(s, q, { state: 'running' });
    node(s, q, { state: 'escalated' });
    const want: Record<string, number> = Object.fromEntries(TASK_STATES.map((st) => [st, 0]));
    Object.assign(want, { running: 3, queued: 2, ready: 1, 'needs-approval': 1, done: 1, failed: 1 });
    return want;
  }

  it('is registered as status, not acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'status');
    assert.equal(spec.acting, false);
  });

  it("counts the account's node tasks per state, every state present, '@root' containers never counted", async () => {
    const h = await start();
    const want = seed(h);
    const data = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.equal(data.account, 'owner');
    assert.deepEqual(data.counts, want);
    assert.equal(data.running, 3, 'the two open roots (running containers) are not counted');
    assert.equal(data.queued, 2);
  });

  it("lists the account's own project keys, sorted, and no other account's (2026-11-15)", async () => {
    const h = await start();
    const mine = ok(await h.callAs(await h.attach(), 'status', {})).projects as string[];
    const cfg = h.deps.config();
    const want = [...cfg.projects.values()].filter((p) => p.account === 'owner').map((p) => p.key).sort();
    assert.ok(want.length > 0, 'the harness gives the owner projects');
    assert.deepEqual(mine, want);
    const theirs = ok(await h.callAs(await h.attach({ account: 'second' }, PEERS.second), 'status', {}, PEERS.second)).projects as string[];
    assert.equal(theirs.some((k) => want.includes(k)), false);
  });

  it("lists the account's open pipelines with their project and unfinished node tasks; closed ones and other accounts' never", async () => {
    const h = await start();
    const s = h.store;
    const p1 = pipeline(s);
    const a = node(s, p1, { state: 'running', node: 'implement' });
    node(s, p1, { state: 'done' });
    const p2 = pipeline(s, 'owner', SCRATCH_TWO);
    const spawn = node(s, p2, { state: 'done', fn: 'act', performer: null });
    const c = pipeline(s, 'owner', SCRATCH_TWO);
    s.db.prepare('UPDATE pipelines SET parent_task = ? WHERE root = ?').run(spawn, c);
    const cq = node(s, c, { state: 'queued', node: 'facts' });
    finish(s, (() => { const p3 = pipeline(s); node(s, p3, { state: 'done' }); return p3; })());
    node(s, pipeline(s, 'second', NESTED), { state: 'running' });
    const data = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.deepEqual(data.pipelines, [
      { root: p1, template: 'linear', project: 'local/afward/scratch', active: [{ task: a, node: 'implement', state: 'running', fn: 'produce' }] },
      { root: p2, template: 'linear', project: SCRATCH_TWO, active: [] },
      { root: c, template: 'linear', project: SCRATCH_TWO, parent_task: spawn, active: [{ task: cq, node: 'facts', state: 'queued', fn: 'produce' }] },
    ]);
  });

  it("a ready task's state_reason (the scheduler's why it waits) is in its active entry; other states' never", async () => {
    const h = await start();
    const s = h.store;
    const p = pipeline(s);
    const r = node(s, p, { state: 'ready', node: 'implement' });
    const q = node(s, p, { state: 'needs-input', node: 'review' });
    s.tasks.update(r, { state_reason: 'account owner is at its usage cap until 2026-11-11T05:00:00.000Z' });
    s.tasks.update(q, { state_reason: 'an agent wrote this' });
    const data = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.deepEqual(data.pipelines[0].active, [
      { task: r, node: 'implement', state: 'ready', fn: 'produce', state_reason: 'account owner is at its usage cap until 2026-11-11T05:00:00.000Z' },
      { task: q, node: 'review', state: 'needs-input', fn: 'produce' },
    ]);
  });

  it('tasks of a closed pipeline age out 24 h after they finished; open pipelines keep theirs', async () => {
    const h = await start();
    seed(h);
    h.clock.advance(24 * 3600 * 1000 - 1);
    assert.equal(ok(await h.callAs(await h.attach(), 'status', {})).counts.done, 1, 'still inside the window');
    h.clock.advance(2);
    const data = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.equal(data.counts.done, 0);
    assert.equal(data.counts.failed, 0);
    assert.equal(data.counts.running, 3, 'open pipelines are counted whatever their age');
    assert.equal(data.counts.queued, 2);
  });

  it("the second account's own chat gets the second account's counts", async () => {
    const h = await start();
    seed(h);
    const data = ok(await h.callAs(await h.attach({ account: 'second' }, PEERS.second), 'status', {}, PEERS.second));
    assert.equal(data.account, 'second');
    const want: Record<string, number> = Object.fromEntries(TASK_STATES.map((st) => [st, 0]));
    Object.assign(want, { running: 1, escalated: 1 });
    assert.deepEqual(data.counts, want);
    assert.equal(data.running, 1);
    assert.equal(data.queued, 0);
  });

  it('a child pipeline (spawned, same account) counts toward the account', async () => {
    const h = await start();
    const s = h.store;
    const parent = pipeline(s);
    const spawn = node(s, parent, { state: 'done', fn: 'act', performer: null });
    const child = s.tx(() => {
      const r = pipeline(s);   // then re-parent it under the spawn task
      s.db.prepare('UPDATE pipelines SET parent_task = ? WHERE root = ?').run(spawn, r);
      s.db.prepare('UPDATE tasks SET parent = ? WHERE id = ?').run(spawn, r);
      return r;
    });
    node(s, child, { state: 'running' });
    const data = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.equal(data.counts.running, 1);
    assert.equal(data.counts.done, 1);
  });

  it('asks_pending counts pending asks routed to the account (the second account\'s go to the owner)', async () => {
    const h = await start();
    const s = h.store;
    const mine = node(s, pipeline(s), { state: 'needs-approval' });
    const hers = node(s, pipeline(s, 'second', NESTED), { state: 'needs-approval' });
    ask(s, mine, 'owner');
    ask(s, hers, 'owner');
    const answered = ask(s, mine, 'owner');
    s.asks.answer(answered, { state: 'approved', scope: 'once', by: 'owner' });
    const owner = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.equal(owner.asks_pending, 2);
    const second = ok(await h.callAs(await h.attach({ account: 'second' }, PEERS.second), 'status', {}, PEERS.second));
    assert.equal(second.asks_pending, 0);
  });

  it('endpoint is the llama-router health: verbatim for an allowlisted peer', async () => {
    const h = await start();
    h.monitor.current = VIEW_DOWN;
    const data = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.deepEqual(data.endpoint, VIEW_DOWN.health);
    h.monitor.current = VIEW_KEY_MISSING;
    const again = ok(await h.callAs(await h.attach(), 'status', {}));
    assert.deepEqual(again.endpoint, VIEW_KEY_MISSING.health);
  });

  it('endpoint for a non-allowlisted peer: a config_error carries no reason or message (G10)', async () => {
    const h = await start({ dev: true });
    h.monitor.current = VIEW_AUTH;
    const a = await h.attach({ account: 'second' }, PEERS.fleet);
    const r = await h.callAs(a, 'status', {}, PEERS.fleet);
    assert.deepEqual(ok(r).endpoint, { state: 'config_error' });
    assert.ok(!r.text.includes(KEY_FILE));
    h.monitor.current = VIEW_UP;
    assert.deepEqual(ok(await h.callAs(a, 'status', {}, PEERS.fleet)).endpoint, { state: 'up' });
  });

  it('dev is false normally and true under --dev (G9)', async () => {
    const h = await start();
    assert.equal(ok(await h.callAs(await h.attach(), 'status', {})).dev, false);
    const d = await start({ dev: true, fleetUid: OWNER_UID });
    assert.equal(ok(await d.callAs(await d.attach(), 'status', {})).dev, true);
  });

  it('an unknown key → 400', async () => {
    const h = await start();
    refused(await h.callAs(await h.attach(), 'status', { verbose: true }), 400, 'bad_request');
  });

  describe('anthropic: each Anthropic account\'s down state (3b, G469 (d), G500)', () => {
    /** A harness whose status reads a real AnthropicDowns (down.ts) on the harness clock. */
    async function withDowns(): Promise<{ h: HandlerHarness; downs: AnthropicDowns }> {
      let downs!: AnthropicDowns;
      const h = await start({
        calls: (d) => {
          downs = new AnthropicDowns({ clock: d.store.clock, config: d.config, issues: { raiseIssue: () => {} }, tokenSetAt: () => undefined });
          return [factory()(Object.assign({}, d, { anthropicState: (a: string) => downs.state(a) }))];
        },
      });
      return { h, downs };
    }

    it('nothing down: every Anthropic account, sorted, with no down', async () => {
      const { h } = await withDowns();
      assert.deepEqual(ok(await h.callAs(await h.attach(), 'status', {})).anthropic, [{ account: 'owner' }, { account: 'second' }]);
    });

    it('sorted by name, not config order', async () => {
      const { h } = await withDowns();
      const owner = h.cfg.accounts.get('owner')!;
      h.cfg.accounts.set('alice', { ...structuredClone(owner), name: 'alice', engineer: undefined });   // last in the map
      assert.deepEqual(ok(await h.callAs(await h.attach(), 'status', {})).anthropic.map((x: { account: string }) => x.account),
        ['alice', 'owner', 'second']);
    });

    it('without the anthropicState dep: no anthropic key', async () => {
      const h = await start();
      const data = ok(await h.callAs(await h.attach(), 'status', {}));
      assert.equal(Object.hasOwn(data, 'anthropic'), false);
      assert.equal(data.account, 'owner', 'harness: the rest of status is there');
    });

    it('api: kind, reason and the probe time; another account unaffected; the second account\'s chat sees it too (G524)', async () => {
      const { h, downs } = await withDowns();
      downs.report('owner', { kind: 'api', reason: 'the Anthropic API could not be reached' });
      const want = [
        { account: 'owner', down: { kind: 'api', reason: downs.reason('owner'), until: h.clock.now() + 60_000 } },
        { account: 'second' },
      ];
      assert.deepEqual(ok(await h.callAs(await h.attach(), 'status', {})).anthropic, want);
      assert.deepEqual(ok(await h.callAs(await h.attach({ account: 'second' }, PEERS.second), 'status', {}, PEERS.second)).anthropic, want);
    });

    it('rate until Infinity: no until key, the reason says until a restart, never Infinity or null on the wire', async () => {
      const { h, downs } = await withDowns();
      downs.report('second', { kind: 'rate', until: Infinity });
      const r = await h.callAs(await h.attach(), 'status', {});
      const entry = (ok(r).anthropic as { account: string; down?: Record<string, unknown> }[]).find((x) => x.account === 'second');
      assert.deepEqual(Object.keys(entry?.down ?? {}).sort(), ['kind', 'reason'], `no until key: ${JSON.stringify(entry)}`);
      assert.equal(entry?.down?.kind, 'rate');
      assert.match(String(entry?.down?.reason), /until a restart or a later .*event/);
      assert.doesNotMatch(JSON.stringify(entry), /Infinity|null/);
      downs.report('second', { kind: 'rate', until: h.clock.now() + 600_000 });   // control: a finite time is shown
      const again = (ok(await h.callAs(await h.attach(), 'status', {})).anthropic as { account: string; down?: { until?: number } }[]);
      assert.equal(again.find((x) => x.account === 'second')?.down?.until, h.clock.now() + 600_000);
    });

    for (const kind of ['auth', 'config'] as const) {
      it(`${kind}: kind and reason, no until`, async () => {
        const { h, downs } = await withDowns();
        downs.report('owner', { kind, reason: 'the API refused the token' });
        const data = ok(await h.callAs(await h.attach(), 'status', {}));
        assert.deepEqual(data.anthropic[0], { account: 'owner', down: { kind, reason: downs.reason('owner') } });
      });
    }

    it('an account with no anthropic config is not listed', async () => {
      const { h } = await withDowns();
      delete (h.cfg.accounts.get('second') as { anthropic?: unknown }).anthropic;
      assert.deepEqual(ok(await h.callAs(await h.attach(), 'status', {})).anthropic, [{ account: 'owner' }]);
    });
  });
});

// =============================================================================================
describe('endpoints (endpoints.ts)', () => {
  const factory = handlerModule('endpoints.ts', 'endpointsCall');
  // The fleet uid is the non-allowlisted peer that can attach, which it may only under --dev.
  const start = (): Promise<HandlerHarness> => startHandlerServer({ calls: (d) => [factory()(d)], dev: true });
  const fleetAttach = (h: HandlerHarness): Promise<string> => h.attach({ account: 'owner' }, PEERS.fleet);

  it('is registered as endpoints, not acting', async () => {
    const h = await start();
    const spec = factory()(h.deps);
    assert.equal(spec.name, 'endpoints');
    assert.equal(spec.acting, false);
  });

  it("an allowlisted peer gets the monitor's view verbatim plus the key status, without the key", async () => {
    const h = await start();
    const r = await h.callAs(await h.attach(), 'endpoints', {});
    const data = ok(r);
    const { key, ...view } = data;
    assert.deepEqual(view, VIEW_UP);
    assert.deepEqual(key, { ok: true });
    assert.ok(h.monitor.viewCalls >= 1);
    assert.ok(!r.text.includes(ROUTER_SECRET), 'the key itself never leaves fleetd');
  });

  it('an allowlisted peer sees a key problem: the key status and the config_error health', async () => {
    const h = await start();
    h.monitor.current = VIEW_KEY_MISSING;
    h.key.result = { ok: false, reason: 'key_missing', message: `router key file ${KEY_FILE}: not found` };
    const data = ok(await h.callAs(await h.attach(), 'endpoints', {}));
    assert.deepEqual(data.key, { ok: false, reason: 'key_missing', message: `router key file ${KEY_FILE}: not found` });
    assert.deepEqual(data.health, VIEW_KEY_MISSING.health);
  });

  it('a non-allowlisted peer (the fleet uid) gets the view with no key field', async () => {
    const h = await start();
    const r = await h.callAs(await fleetAttach(h), 'endpoints', {}, PEERS.fleet);
    const data = ok(r);
    assert.ok(!('key' in data), 'no key status for a non-allowlisted peer (G10)');
    assert.deepEqual(data, VIEW_UP);
    assert.ok(!r.text.includes(ROUTER_SECRET));
  });

  it("a non-allowlisted peer gets a config_error reduced to its state; models, gpus and the rest verbatim", async () => {
    const h = await start();
    h.monitor.current = VIEW_AUTH;
    h.key.result = { ok: false, reason: 'key_mode', message: `router key file ${KEY_FILE}: mode 644` };
    const r = await h.callAs(await fleetAttach(h), 'endpoints', {}, PEERS.fleet);
    const data = ok(r);
    assert.deepEqual(data, { ...VIEW_AUTH, health: { state: 'config_error' } });
    assert.ok(!r.text.includes(KEY_FILE), 'neither the health message nor the key status reaches it');
    assert.ok(!r.text.includes('key_mode') && !r.text.includes('"auth"'));
  });

  it('a down health is not key status: a non-allowlisted peer sees it verbatim', async () => {
    const h = await start();
    h.monitor.current = VIEW_DOWN;
    const data = ok(await h.callAs(await fleetAttach(h), 'endpoints', {}, PEERS.fleet));
    assert.deepEqual(data.health, VIEW_DOWN.health);
  });

  it('an unknown key → 400', async () => {
    const h = await start();
    refused(await h.callAs(await h.attach(), 'endpoints', { endpoint: 'llama-router' }), 400, 'bad_request');
  });
});

// =============================================================================================
describe('the call table (index.ts)', () => {
  let buildCalls: ((deps: Deps) => CallSpec<any, any>[]) | undefined;
  before(async () => {
    const mod = (await import('../../src/socket/handlers/index.ts')) as Record<string, unknown>;
    assert.equal(typeof mod.buildCalls, 'function', 'index.ts exports buildCalls');
    buildCalls = mod.buildCalls as (deps: Deps) => CallSpec<any, any>[];
  });
  const table = (d: Deps): CallSpec<any, any>[] => buildCalls!(d);

  const EXPECTED: Record<string, boolean> = {
    status: false, endpoints: false, create_task: false, cancel: false, retry: false, answer: false,
    approve: true, deny: true, grants: true, revoke: true, unseen: false, mark_seen: false,
  };

  it('holds exactly the ten step-1 calls plus unseen (F2) and mark_seen (step 5), acting exactly for approve, deny, grants and revoke', async () => {
    const h = await startHandlerServer({ calls: (d) => table(d) });   // the server accepted the table
    const calls = table(h.deps);
    assert.deepEqual(Object.fromEntries(calls.map((c) => [c.name, c.acting])), EXPECTED);
    assert.equal(calls.length, 12, 'no call twice');
    for (const c of calls) {
      if ((ACTING_CALLS as readonly string[]).includes(c.name)) assert.equal(c.acting, true, c.name);
      assert.ok(!Object.hasOwn(LATER_CALLS, c.name), `${c.name} is a later step's (the server answers it 501)`);
    }
  });

  it('a SocketServer accepts the table next to its built-ins and later calls', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleetd-handlers-'));
    const clock = new FakeClock(T0);
    const store = memoryStore(clock);
    try {
      const cfg = loadHarnessConfig(root);
      const deps = {
        engine: {} as Deps['engine'], gate: {} as Deps['gate'], monitor: {} as Deps['monitor'],
        keyStatus: () => ({ ok: true as const, key: ROUTER_SECRET }), store, config: () => cfg, dev: false,
      };
      assert.doesNotThrow(() => new SocketServer({
        store, config: staticSource(cfg), clock, peerCred: () => PEERS.owner, fleetUid: FLEET_UID, dev: false,
        calls: table(deps),
      }));
    } finally {
      store.close();
      removeTree(root);
    }
  });

  it('end to end through the table: create_task, then status sees nothing new (the engine is a fake), then approve', async () => {
    const h = await startHandlerServer({ calls: (d) => table(d), dev: true });
    const a = await h.attach({ cwd: join(h.work, 'scratch') });
    assert.deepEqual(ok(await h.callAs(a, 'create_task', { template: 'linear', input: 'x' })), { root: FAKE_ROOT });
    assert.equal(ok(await h.callAs(a, 'status', {})).account, 'owner');
    ok(await h.callAs(a, 'approve', { ask: 1 }));
    assert.deepEqual(h.gate.approved, [{ ask: 1, scope: 'once', by: 'owner' }]);
    // The allowlist (6b) still guards the table's acting calls.
    const f = await h.attach({ account: 'owner' }, PEERS.fleet);
    refused(await h.callAs(f, 'approve', { ask: 1 }, PEERS.fleet), 403, 'forbidden_peer');
    assert.equal(h.gate.approved.length, 1);
  });
});
