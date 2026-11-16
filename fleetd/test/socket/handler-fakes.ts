// Fakes and a harness for test/socket/handlers.test.ts (sub-item 6c; STEP-1-PLAN §2.6, §3 6c).
//
// The handlers are thin adapters over the template engine (4c/4d), the policy gate (5c) and the
// router monitor (7b), so these tests drive them with fakes that record calls and return canned
// results; nothing here depends on those items' internals. Each fake implements the minimal
// subset of its contract that 6c uses (the seam, stated in handlers.test.ts's header):
//
//   engine:    Pick<TemplateEngine, 'assign' | 'handle' | 'approveAhead'>     (src/templates/engine.ts)
//   gate:      Pick<PolicyGate, 'approve' | 'deny'>                           (src/policy/gate.ts)
//   monitor:   Pick<RouterMonitor, 'view'>                                    (src/router/monitor.ts)
//   keyStatus: () => RouterKeyResult        (production: () => readRouterKey(keyFile), src/router/router-key.ts)
//
// The store is a real in-memory Store (FakeClock at T0) and the config the socket harness's own
// (helpers/socket-client.ts loadHarnessConfig: owner = afward = OWNER_UID, engineer; second =
// sam = SECOND_UID; projects local/afward/scratch, local/afward/scratch-two, local/afward/none
// (owner) and github/o/nested (second), checkouts under <root>/work).
//
// startHandlerServer({ calls }) builds the deps object first and then a SocketServer whose call
// table is `calls(deps)`, so a describe can register one handler file alone (a missing handler
// module fails only its own describe) or the whole table from handlers/index.ts.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SocketServer } from '../../src/socket/server.ts';
import { PROTOCOL, type CallSpec, type PeerCred } from '../../src/socket/protocol.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { EndpointView } from '../../src/router/monitor.ts';
import type { RouterKeyResult } from '../../src/router/router-key.ts';
import type { AccountName, Performer, TaskId, TaskState } from '../../src/domain.ts';
import { GateError } from '../../src/policy/gate.ts';
import { NotRoutedYet } from '../../src/templates/plan.ts';
import { RETRYABLE_STATES } from '../../src/templates/states.ts';
import type { ConfigTreeSpec } from '../helpers/config-tree.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline, SEED_BUDGET_MS, SEED_MAX_ATTEMPTS } from '../helpers/store.ts';
import { removeTree } from '../helpers/tmp.ts';
import { FLEET_UID, PEERS, call, loadHarnessConfig, staticSource, type Reply } from '../helpers/socket-client.ts';

// ---------------------------------------------------------------------------------------------
// Fakes

/** The engine events 6c emits (STEP-1-PLAN §2.4 EngineEvent's cancel, retry, answer, user-check). */
export type HandlerEvent =
  | { kind: 'cancel'; task: TaskId } | { kind: 'retry'; task: TaskId; by?: string }
  | { kind: 'answer'; question: number; answer: unknown; by: string }
  | { kind: 'user-check'; task: TaskId; decision: 'accept' | 'send-back'; notes?: string; by: AccountName }
  | { kind: string; [k: string]: unknown };

/** What create_task hands TemplateEngine.assign (§2.4 AssignRequest). */
export interface AssignReq {
  account: AccountName; project: string | null; template?: string; task?: string; input: unknown;
  deps?: TaskId[]; priority?: number; judge?: 'project' | 'general'; max_attempts?: number;
  rounds?: Record<string, number>; active_ms?: number; created_by: string; created_session?: string;
}

/** The first root id FakeEngine.assign returns (then +1 per call): far from any seeded id. */
export const FAKE_ROOT = 9001;

export class FakeEngine {
  /** Every assign request, as received (JSON round-tripped, so an `undefined` field is absent). */
  assigned: AssignReq[] = [];
  /** Every event accepted (one the fake rejects, as the real engine would, is not recorded). */
  events: HandlerEvent[] = [];
  ahead: { root: TaskId; by: AccountName }[] = [];
  nextRoot = FAKE_ROOT;
  /** When set, assign / handle throw it. */
  assignError: Error | undefined;
  handleError: Error | undefined;
  /** Set by startHandlerServer: the fake rejects what the real engine rejects, with codeless Errors. */
  store: Store | undefined;

  assign(req: AssignReq): TaskId {
    if (this.assignError) throw this.assignError;
    this.assigned.push(JSON.parse(JSON.stringify(req)) as AssignReq);
    return this.nextRoot++;
  }

  async handle(ev: HandlerEvent): Promise<void> {
    await Promise.resolve();
    if (this.handleError) throw this.handleError;
    const id = (ev as { task?: unknown }).task;
    const t = typeof id === 'number' ? this.store?.tasks.get(id) : undefined;
    // As engine.ts #planCancel: a cancel of a non-root task throws NotRoutedYet, which has no code.
    if (ev.kind === 'cancel' && t && t.id !== t.root) throw new NotRoutedYet(`cancel of non-root task ${t.id}`);
    // A retry of a task in no retryable state is refused (4d's rule; a codeless Error here).
    if (ev.kind === 'retry' && t && !RETRYABLE_STATES.has(t.state)) throw new Error(`retry: task ${t.id} is ${t.state}`);
    this.events.push(JSON.parse(JSON.stringify(ev)) as HandlerEvent);
  }

  approveAhead(root: TaskId, by: AccountName): void {
    this.ahead.push({ root, by });
  }
}

/** A refusal as PolicyGate throws it: a GateError carrying `code` (gate.test.ts header). */
export function gateRefusal(code: 'not_found' | 'conflict' | 'forbidden'): Error {
  return new GateError(code, `gate refused: ${code}`);
}

export class FakeGate {
  approved: { ask: number; scope: string; by: AccountName }[] = [];
  denied: { ask: number; reason: string; by: AccountName }[] = [];
  /** When set, approve / deny throw it (gateRefusal(code), or any Error). */
  error: Error | undefined;

  approve(ask: number, scope: 'once' | 'task' | 'type', by: AccountName): void {
    if (this.error) throw this.error;
    this.approved.push({ ask, scope, by });
  }

  deny(ask: number, reason: string, by: AccountName): void {
    if (this.error) throw this.error;
    this.denied.push({ ask, reason, by });
  }
}

/** A key that must never appear in any answer (G10; DESIGN §8 router.key). */
export const ROUTER_SECRET = 'rk-SECRET-0123456789abcdef';
export const KEY_FILE = '/home/fleet/.config/fleet/router.key';

export const VIEW_UP: EndpointView = {
  endpoint: 'llama-router',
  health: { state: 'up' },
  since: T0 - 60_000,
  gpus: { '0': 'flash-next' },
  models: {
    'flash-next': {
      id: 'flash-next', n_ctx: 65536, vision: false, state: 'ready', resident: true, gpus: [0], inflight: 1,
      slots: 4, queued: 0, leases: [], maxParallel: 2,
    },
  } as EndpointView['models'],
  observedAt: T0,
};

export const VIEW_KEY_MISSING: EndpointView = {
  ...VIEW_UP,
  health: { state: 'config_error', reason: 'key_missing', message: `router key file ${KEY_FILE}: not found` },
  models: {},
  gpus: {},
};

export const VIEW_AUTH: EndpointView = {
  ...VIEW_UP,
  health: {
    state: 'config_error', reason: 'auth',
    message: `llama-router rejected the key in ${KEY_FILE}; put a client key there with: fleet router-key set`,
  },
};

export const VIEW_DOWN: EndpointView = {
  ...VIEW_UP,
  health: { state: 'down', reason: 'unreachable', message: 'connect ECONNREFUSED 127.0.0.1:11434' },
};

export class FakeMonitor {
  current: EndpointView = VIEW_UP;
  viewCalls = 0;

  view(): EndpointView {
    this.viewCalls++;
    return structuredClone(this.current);
  }
}

export class FakeKeyStatus {
  /** What readRouterKey would return; `ok: true` carries the key itself, which no answer may hold. */
  result: RouterKeyResult = { ok: true, key: ROUTER_SECRET };
  calls = 0;
  readonly fn = (): RouterKeyResult => {
    this.calls++;
    return structuredClone(this.result);
  };
}

// ---------------------------------------------------------------------------------------------
// Harness

/** handlers/index.ts's HandlerDeps, as these tests build it. */
export interface Deps {
  engine: FakeEngine; gate: FakeGate; monitor: FakeMonitor; keyStatus: () => RouterKeyResult;
  store: Store; config: () => FleetConfig; dev: boolean;
}

export interface HandlerHarnessOpts {
  calls: (deps: Deps) => CallSpec<any, any>[];
  fleetUid?: number;
  dev?: boolean;
  users?: Record<string, number>;
  overlay?: ConfigTreeSpec;
}

export interface HandlerHarness {
  root: string; work: string; socket: string; clock: FakeClock; store: Store; cfg: FleetConfig;
  engine: FakeEngine; gate: FakeGate; monitor: FakeMonitor; key: FakeKeyStatus; deps: Deps;
  server: SocketServer;
  peer: PeerCred;
  /** POST /v1/<name> as `peer` (default PEERS.owner). */
  call(name: string, body?: Record<string, unknown>, peer?: PeerCred): Promise<Reply>;
  /** Attach (asserting 200) and return the id; defaults: chat, account owner, cwd /, as PEERS.owner. */
  attach(over?: Record<string, unknown>, peer?: PeerCred): Promise<string>;
  /** call() with `attachment` added to the body. */
  callAs(attachment: string, name: string, body?: Record<string, unknown>, peer?: PeerCred): Promise<Reply>;
  close(): Promise<void>;
}

const open: HandlerHarness[] = [];
let sessionSeq = 0;

export async function closeAllHandlerServers(): Promise<void> {
  for (const h of open.splice(0)) await h.close();
}

export async function startHandlerServer(opts: HandlerHarnessOpts): Promise<HandlerHarness> {
  const root = mkdtempSync(join(tmpdir(), 'fleetd-handlers-'));
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const fleetUid = opts.fleetUid ?? FLEET_UID;
  const dev = opts.dev ?? false;
  let cfg: FleetConfig;
  try {
    cfg = loadHarnessConfig(root, { fleetUid, dev, users: opts.users, overlay: opts.overlay });
  } catch (e) {
    store.close();
    removeTree(root);
    throw e;
  }
  const engine = new FakeEngine();
  engine.store = store;
  const gate = new FakeGate();
  const monitor = new FakeMonitor();
  const key = new FakeKeyStatus();
  const deps: Deps = { engine, gate, monitor, keyStatus: key.fn, store, config: () => cfg, dev };
  const socket = join(root, 'run', 'fleetd.sock');
  const h = {
    root, work: join(root, 'work'), socket, clock, store, cfg, engine, gate, monitor, key, deps,
    peer: PEERS.owner as PeerCred,
  } as HandlerHarness;
  let closed = false;
  h.close = async () => {
    if (closed) return;
    closed = true;
    try { await h.server.close().catch(() => undefined); } finally {
      store.close();
      removeTree(root);
    }
  };
  try {
    h.server = new SocketServer({
      store, config: staticSource(cfg), clock, peerCred: () => h.peer, fleetUid, dev, calls: opts.calls(deps),
    });
    await h.server.listen(socket);
  } catch (e) {
    closed = true;
    store.close();
    removeTree(root);
    throw e;
  }
  open.push(h);
  h.call = (name, body = {}, peer = PEERS.owner) => {
    h.peer = peer;
    return call(socket, name, body);
  };
  h.attach = async (over = {}, peer = PEERS.owner) => {
    const body = { session_id: `hsess-${++sessionSeq}`, cwd: '/', account: 'owner', protocol: PROTOCOL, ...over };
    const r = await h.call('attach', body, peer);
    if (r.status !== 200 || r.json?.ok !== true) throw new Error(`attach failed: ${r.status} ${r.text}`);
    return r.json.data.attachment as string;
  };
  h.callAs = (attachment, name, body = {}, peer = PEERS.owner) => h.call(name, { ...body, attachment }, peer);
  return h;
}

// ---------------------------------------------------------------------------------------------
// Store seeding (raw rows; the engine is a fake, so nothing else writes them)

/** A pipeline root (open, root task running) of `account`; its project defaults to the harness's scratch. */
export function pipeline(store: Store, account: AccountName = 'owner', project: string | null = 'local/afward/scratch'): TaskId {
  return seedPipeline(store, { account, project, template: 'linear' });
}

/** A node task in `root`'s pipeline. */
export function node(store: Store, root: TaskId, opts: {
  state?: TaskState; fn?: 'produce' | 'check' | 'act' | 'revise'; performer?: Performer | null; node?: string;
} = {}): TaskId {
  const r = store.tasks.get(root)!;
  return store.tasks.insert({
    template: r.template, node: opts.node ?? 'n', fn: opts.fn ?? 'produce', root, seq: store.tasks.nextSeq(root),
    project: r.project, state: opts.state ?? 'queued',
    performer: opts.performer === undefined ? { kind: 'agent', type: 'implementer' } : opts.performer,
    agent_type: opts.performer === undefined ? 'implementer' : null,
    max_attempts: SEED_MAX_ATTEMPTS, budget_active_ms: SEED_BUDGET_MS, created_by: 'test',
  });
}

/** A pending user check (performer user, fn check, needs-approval) in `root`'s pipeline. */
export function userCheck(store: Store, root: TaskId, state: TaskState = 'needs-approval'): TaskId {
  // Its template node sends back to draft, as the spec's approve does (socket check-actions.ts reads it).
  store.db.prepare(`UPDATE pipelines SET template_def = ? WHERE root = ? AND template_def = '{}'`)
    .run(JSON.stringify({ nodes: [{ id: 'approve', function: 'check', by: 'user', send_back: ['draft'] }] }), root);
  return node(store, root, { fn: 'check', performer: { kind: 'user' }, state, node: 'approve' });
}

/** Close a pipeline as the engine would: pipeline `closed` (or cancelled), its root task done (or cancelled). */
export function finish(store: Store, root: TaskId, how: 'closed' | 'cancelled' = 'closed'): void {
  store.pipelines.close(root, how);
  store.db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run(how === 'closed' ? 'done' : 'cancelled', root);
}

/** A pending ask on `task` routed to `routedTo`. */
export function ask(store: Store, task: TaskId, routedTo: AccountName): number {
  return store.asks.create({
    task, tool: 'Bash', input: { command: 'npm publish' }, input_key: 'k', scope_key: 'Bash:npm publish',
    reason: 'grey zone', routed_to: routedTo,
  });
}
