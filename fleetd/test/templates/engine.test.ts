// Sub-item 4c: the template engine: instantiation, spawn, join, artifacts, user and external
// checks (STEP-1-PLAN.md §2.4, §3 Item 4 "4c", §7 G4, G5, G15, G19, G21, G22, G29, G30;
// DESIGN.md §0, §3 Accounts, §4 Templates, States, Routing, Merge, Integrate, §10 fleet_assign).
// Routing rules proper (send-back targets and rounds of judge checks, the ladder, steering,
// revisions, the delta, attempt failures) are 4d's; this file needs only the plain paths: a
// produce/act `handoff done`, a judge check's `verdict accept`, a reviewer check's
// `handoff done review: accept`, a script's `ok: true`, user checks, external checks, spawn,
// join and cancel of a root.
// A judge check's `verdict send-back` naming an allowed target on a node with no `rounds`
// (check-cards, and the `respawn` fixture's chk) follows the walk rule below; refusals, rounds
// and gates are 4d's.
//
// Seam (src/templates/*, written by the implementer):
//
//   ports.ts   export interface Ports            — §2.4's eight methods plus two (added by 4c):
//                readArtifact(task: TaskRow, name: string): unknown
//                    a completed task's declared `out` artifact (step 2: its artifact dir). A query:
//                    sync, may be called inside the transaction (spawn reads its `over` list).
//                writeArtifact(task: TaskRow, name: string, value: unknown): void
//                    an effect, issued after commit: the pipeline input on its root, and the
//                    implicit spec parent's `cards[]` on its decompose task.
//              export interface SpawnItem { input: unknown; deps?: number[] }
//                    one item of a list artifact (`cards[]`, `qa-runs[]`); `deps` are 0-based
//                    indices of earlier items of the same list.
//   engine.ts  export type EngineEvent, interface AssignRequest, CardDelta   — §2.4 verbatim
//              export class TemplateEngine                                  — §2.4, plus:
//                inputs(task: TaskId): Record<string, TaskId>
//                    for each name in the task's in_artifacts, the task holding it: the pipeline
//                    root for the template's `input`, else the latest (highest seq) `done`
//                    instance in the same pipeline whose out_artifacts declare it.
//                approveAhead(root: TaskId, by: AccountName): void
//                    an ahead-of-time merge approval for that pipeline (`/fleet approve <spec>`,
//                    §4 Merge, G15); where it is recorded is the implementer's (not pinned).
//
// Pinned (the plan is silent or loose; the simplest rule that fits it):
// - Records. The pipeline root (G5) is a container task: node '@root', fn null, performer null,
//   seq 0, parent null (a child pipeline's root: the spawn task), state 'running' while open,
//   project = the request's (a child's: its parent's), template = the template's name,
//   created_by = the request's. Its `pipelines` row holds account (a child inherits it, §3),
//   template, template_def (a snapshot of the def, §8), parent_task (= the root's parent),
//   implicit_parent, round_limits. Node tasks: template = the pipeline's template, node = the
//   node id, fn = the node's function, root = the pipeline root, project = the root's,
//   in_artifacts / out_artifacts = the node's `in` / `out` ([] when absent), performer from `by`:
//   an agent type → { kind: 'agent', type } with agent_type = type; 'judge' → { kind: 'judge' };
//   'script:<n>' → { kind: 'script', name }; 'user' → { kind: 'user' }; 'external:<n>' →
//   { kind: 'external', name }; spawn and join nodes → null. Every other task field
//   (agent_type, model) is null unless set by that rule.
// - seq: each new task of a pipeline gets 1 + the highest seq in it (root 0, first node 1).
// - Defaults (§4 Record): pipeline round_limits = policy.defaults.rounds, then the template's
//   `rounds`, then the request's `rounds`, key by key; node tasks' max_attempts and priority = the
//   request's max_attempts / priority, else policy.defaults; budget_active_ms = the request's
//   active_ms when given, else null (G326: stored only when given; the budget's precedence,
//   explicit > the agent type's > policy.json's, is 7c's activeBudgetMs, test/watch/active-time.test.ts).
// - assign({ template }) creates the root and the first node only (queued, deps = req.deps), and
//   writes the request's input as the root's artifact named by the template's `input`
//   (ports.writeArtifact). assign({ task: <type> }) creates the root and one produce node
//   performed by that type (deps = req.deps); its node id and the root's template name are not
//   pinned. assign throws for an unknown template or agent type and creates nothing.
// - Implicit spec parent (G5): assign of a template with `parent` creates the parent pipeline
//   (implicit_parent true, same account and project) whose nodes before `spawn_node` and the
//   spawn node itself are `done` with created_by 'fleetd' (one instance each), writes
//   `[{ input: <request input> }]` as the spawn's `over` artifact (`cards[]`) on the parent task
//   declaring it (decompose), and makes the requested pipeline the spawn's only child. assign
//   returns the requested (card) pipeline's root. The parent's join is created queued (dep on
//   the spawn) and entered by the next promote. No issue is raised for the done approval.
// - Walk (G4): handle() and assign() never promote; engine.promote() is the only queued → ready
//   path. A completed node (produce/revise/act done, a check's accept) creates the next node in
//   list order, skipping revise nodes, queued with its dep on the completed one; a check's
//   send-back creates the target alone, dep on the check, and when the target completes the
//   walk resumes after the target. A check that completes (accept or send-back) ends `done`.
//   Past the last node the pipeline closes: root running → done, pipeline 'closed' (this is
//   how integrate closes a card pipeline and merge a spec pipeline, §4 Integrate, Merge).
// - Engine-run nodes. A node performed by `user` or `external:<n>`, and every spawn and join
//   node, is entered by engine.promote() when it becomes ready (ready → assigned → running,
//   with no claim and no attempt: tasks.attempt stays 0 and no attempts row is written), and is
//   never in promote()'s return or left in tasks.ready():
//     user check   → needs-approval, and ports.raiseIssue({ account: the pipeline's account,
//                    root: the pipeline root, kind, title, text }) once, at entry (§4 States);
//                    also ports.writeReport(task) at entry, as a user rung's does (2026-11-09, check-report.ts);
//                    a `user-check` event accept → done and the walk moves on; send-back → done
//                    and its first send_back target appended (a user check has no round here).
//     merge approval (`approval: 'merge'`, G15): with merge.json `approval: 'standing'` for the
//                    pipeline's project, or an approveAhead() for that root, it is accepted at
//                    entry (done, no issue); otherwise (report, or no project/merge.json) it
//                    parks as a user check. Standing applies to merge approvals only.
//     external     → stays running; ports.pollExternal(task) once at entry. An `external`
//                    event success → done, walk on. Failure (G22, as ruled 2026-10-20): when the
//                    node names a send_back, → done with a state_reason naming the failure and
//                    its first target appended alone (dep on the check); with none, running →
//                    escalated with a non-null `trigger` naming the external failure, and no
//                    successor is created (so in qa-like no qa instance exists); as ruled for 4d
//                    (G35) it climbs from fleetd to the judge rung in the same transaction.
//     spawn        → reads the `over` list (ports.readArtifact on the latest done task of the
//                    pipeline declaring it), creates one child pipeline per item in list order
//                    (root parent = the spawn task, its pipelines row parent_task likewise, the
//                    parent's account and project, round limits from policy and the child's
//                    template), writes item.input as each child root's input artifact, creates
//                    each child's first node with deps exactly the roots of the children its
//                    item's `deps` name (none for an item without deps), then ends `done` and
//                    the walk creates the join.
//     join         → running until every child pipeline of its own spawn instance (the latest
//                    instance of its `join` node created before it) is closed (root done) or
//                    cancelled; children of any other spawn or spawn instance do not count. A
//                    child whose task is escalated (or anything else open) holds it (§4
//                    Templates). promote() completes a running join whose children are all
//                    closed (done, and the walk moves on); the tests always call promote()
//                    before looking, so whether handle() also does so is not pinned.
//   promote() runs to a fixpoint: successors created by engine-run nodes (a spawn's join and
//   children, an accepted-at-entry merge approval's successor) are promoted in the same call,
//   and its return is the tasks newly ready (§2.4): the ids this call moved to `ready` that are
//   still `ready` when it returns (never a task already ready before the call), which are only
//   tasks performed by an agent type, a judge or a script. Order not pinned beyond the tests'.
// - Not pinned here: gate commits (commitGate at a gate accept, last_gate_commit) are 4d's;
//   cancel of a non-root task; an agent type's own active_ms against policy's.
// - 'started' (assigned → running) is the runner's report after claim; claim delegates to 4b.
// - Cancel of a root (`cancel` event on a pipeline root): every task of the pipeline and of its
//   child pipelines, recursively, that is not terminal ends cancelled; ports.stopTask(task,
//   'cancel') is called for each such task that was `running` and performed by an agent type, a
//   judge or a script (a worker), and for no other; each pipeline closes 'cancelled' with its
//   root cancelled. A cancelled child counts as closed for its parent's join. Cancel of a
//   closed pipeline's root resolves and changes nothing.
// - Effects (every Ports call but readArtifact and ownsRef) are issued outside the store
//   transaction (FakePorts records store.db.isTransaction at each call).

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, sorted } from '../helpers/store.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { FakePorts } from '../helpers/fake-ports.ts';
import { answer, drain, step, type Harness } from '../helpers/drain.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { FleetConfig, TemplateDef } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { TaskId } from '../../src/domain.ts';
import { TemplateEngine, type AssignRequest } from '../../src/templates/engine.ts';
import type { Plan } from '../../src/templates/plan.ts';

const PROJECT = 'local/afward/scratch';     // the basic tree's project: account owner, merge approval 'report'
const SAM_PROJECT = 'local/sam/notes';      // added per test: account second, no merge.json
const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULTS_T: TemplateDef = {
  name: 'defaults-t', input: 'brief', workspace: 'git', rounds: { test: 2 },
  nodes: [{ id: 'a', function: 'produce', by: 'fact-gatherer', in: ['brief'] }],
};
const MERGEABLE: TemplateDef = {
  name: 'mergeable', input: 'brief', workspace: 'git',
  nodes: [
    { id: 'a', function: 'produce', by: 'fact-gatherer', in: ['brief'] },
    { id: 'merge-approval', function: 'check', by: 'user', approval: 'merge' },
    { id: 'merge', function: 'act', by: 'script:merge' },
  ],
};
const LANDABLE: TemplateDef = {
  name: 'landable', input: 'brief', workspace: 'git',
  nodes: [
    { id: 'a', function: 'produce', by: 'fact-gatherer', in: ['brief'] },
    { id: 'land', function: 'act', by: 'script:land', out: ['qa-runs[]'] },
    { id: 'spawn-qa', function: 'spawn', spawn: { template: 'leaf', over: 'qa-runs[]' } },
    { id: 'join-qa', function: 'join', join: 'spawn-qa' },
    { id: 'merge-approval', function: 'check', by: 'user', approval: 'merge' },
    { id: 'merge', function: 'act', by: 'script:merge' },
  ],
};
const EXT_SB: TemplateDef = {
  name: 'ext-sb', input: 'brief', workspace: 'git',
  nodes: [
    { id: 'build', function: 'produce', by: 'fact-gatherer', in: ['brief'], out: ['build-ref'] },
    { id: 'ci', function: 'check', by: 'external:ci', in: ['build-ref'], send_back: ['build'] },
    { id: 'after', function: 'produce', by: 'fact-gatherer' },
  ],
};

const LEAF: TemplateDef = {
  name: 'leaf', input: 'item', workspace: 'git',
  nodes: [{ id: 'x', function: 'produce', by: 'fact-gatherer', in: ['item'] }],
};
const TWO_SPAWNS: TemplateDef = {
  name: 'two-spawns', input: 'brief', workspace: 'git',
  nodes: [
    { id: 'make', function: 'produce', by: 'fact-gatherer', in: ['brief'], out: ['as[]', 'bs[]'] },
    { id: 'sa', function: 'spawn', spawn: { template: 'leaf', over: 'as[]' } },
    { id: 'sb', function: 'spawn', spawn: { template: 'leaf', over: 'bs[]' } },
    { id: 'jb', function: 'join', join: 'sb' },
    { id: 'ja', function: 'join', join: 'sa' },
    { id: 'end', function: 'produce', by: 'fact-gatherer' },
  ],
};
const RESPAWN: TemplateDef = {
  name: 'respawn', input: 'brief', workspace: 'git',
  nodes: [
    { id: 'make', function: 'produce', by: 'fact-gatherer', in: ['brief'], out: ['xs[]'] },
    { id: 'sp', function: 'spawn', spawn: { template: 'leaf', over: 'xs[]' } },
    { id: 'jn', function: 'join', join: 'sp' },
    { id: 'chk', function: 'check', by: 'judge', send_back: ['make'] },
    { id: 'end', function: 'produce', by: 'fact-gatherer' },
  ],
};

interface H extends Harness { engine: TemplateEngine; store: Store; ports: FakePorts; clock: FakeClock; cfg: FleetConfig }

let h: H;

function setup(): H {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'the basic config tree loads cleanly');
  cfg.projects.set(SAM_PROJECT, { key: SAM_PROJECT, account: 'second' });
  for (const t of [DEFAULTS_T, MERGEABLE, LANDABLE, EXT_SB, LEAF, TWO_SPAWNS, RESPAWN]) cfg.templates.set(t.name, structuredClone(t));
  const ports = new FakePorts({ store });
  const engine = new TemplateEngine({ store, config: () => cfg, ports, clock, steering: () => false });
  return { clock, store, cfg, ports, engine };
}

function req(over: Partial<AssignRequest> = {}): AssignRequest {
  return { account: 'owner', project: PROJECT, input: 'the brief', created_by: 'chat', ...over };
}

/** A pipeline's node tasks (the root container left out), by seq. */
function nodesOf(store: Store, root: TaskId): TaskRow[] {
  return store.tasks.byRoot(root).filter((t) => t.id !== root);
}
const nodeNames = (store: Store, root: TaskId): string[] => nodesOf(store, root).map((t) => t.node);
const instances = (store: Store, root: TaskId, node: string): TaskRow[] =>
  nodesOf(store, root).filter((t) => t.node === node);

/** The one instance of `node` in the pipeline (asserts there is exactly one). */
function one(store: Store, root: TaskId, node: string): TaskRow {
  const xs = instances(store, root, node);
  assert.equal(xs.length, 1, `exactly one ${node} in pipeline ${root}, got ${xs.length}`);
  return xs[0] as TaskRow;
}

/** The latest (highest seq) instance of `node`. */
function latest(store: Store, root: TaskId, node: string): TaskRow {
  const xs = instances(store, root, node);
  assert.ok(xs.length > 0, `some ${node} in pipeline ${root}`);
  return xs[xs.length - 1] as TaskRow;
}

const state = (store: Store, id: TaskId): string | undefined => store.tasks.get(id)?.state;

/** Active time accrued by a task: the sum of its attempts' active_ms (0 with no attempts). */
function accruedMs(store: Store, task: TaskId): number {
  return Number((store.db.prepare('SELECT COALESCE(SUM(active_ms), 0) AS n FROM attempts WHERE task = ?').get(task) as { n: number }).n);
}

function attemptRows(store: Store, task: TaskId): number {
  return Number((store.db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE task = ?').get(task) as { n: number }).n);
}

/** The spec root of a card pipeline created with an implicit parent. */
function specOf(store: Store, cardRoot: TaskId): TaskId {
  const spawn = store.pipelines.get(cardRoot)?.parent_task;
  assert.ok(spawn !== null && spawn !== undefined, 'card pipeline has a parent task');
  return (store.tasks.get(spawn) as TaskRow).root;
}

/** Assert every effect so far was issued outside a transaction. */
function assertEffectsAfterCommit(ports: FakePorts): void {
  for (const c of ports.effects()) assert.equal(c.inTx, false, `${String(c.method)} was called inside a transaction`);
}

beforeEach(() => {
  h = setup();
});

// ---------------------------------------------------------------------------------------------

describe('assign({ template })', () => {
  it('creates the root container and the first node under the request\'s account and project; returns the root', () => {
    const input = { text: 'make a thing' };
    const root = h.engine.assign(req({ template: 'linear', input }));

    const r = h.store.tasks.get(root) as TaskRow;
    assert.equal(r.root, root);
    assert.equal(r.node, '@root');
    assert.equal(r.fn, null);
    assert.equal(r.performer, null);
    assert.equal(r.state, 'running');
    assert.equal(r.seq, 0);
    assert.equal(r.parent, null);
    assert.equal(r.project, PROJECT);
    assert.equal(r.template, 'linear');
    assert.equal(r.created_by, 'chat');

    const p = h.store.pipelines.get(root);
    assert.ok(p);
    assert.equal(p.account, 'owner');
    assert.equal(p.template, 'linear');
    assert.equal(p.state, 'open');
    assert.equal(p.parent_task, null);
    assert.equal(p.implicit_parent, false);
    assert.deepEqual(p.template_def, h.cfg.templates.get('linear'));
    assert.deepEqual(p.rounds, { test: 0, review: 0, qa: 0 });

    assert.deepEqual(nodeNames(h.store, root), ['a'], 'only the first node exists (lazy, G4)');
    const a = one(h.store, root, 'a');
    assert.equal(a.root, root);
    assert.equal(a.project, PROJECT);
    assert.equal(a.template, 'linear');
    assert.equal(a.fn, 'produce');
    assert.deepEqual(a.performer, { kind: 'agent', type: 'implementer' });
    assert.equal(a.agent_type, 'implementer');
    assert.equal(a.state, 'queued');
    assert.equal(a.seq, 1);
    assert.equal(a.parent, null);
    assert.deepEqual(a.in_artifacts, ['brief']);
    assert.deepEqual(a.out_artifacts, ['a-notes']);
    assert.deepEqual(h.store.tasks.deps(a.id), []);

    assert.deepEqual(h.ports.artifact(root, 'brief'), input, 'the input is the root\'s artifact named by the template input');
    assert.deepEqual(h.engine.inputs(a.id), { brief: root });
    assertEffectsAfterCommit(h.ports);
  });

  it('a template\'s definition is snapshotted: a later config edit does not change the running pipeline', () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const before = structuredClone(h.store.pipelines.get(root)?.template_def);
    const edited = structuredClone(h.cfg.templates.get('linear') as TemplateDef);
    edited.nodes = edited.nodes.slice(0, 1);
    h.cfg.templates.set('linear', edited);
    assert.deepEqual(h.store.pipelines.get(root)?.template_def, before);
  });

  it('task defaults come from policy.json, then the template\'s rounds', () => {
    h.cfg.policy = {
      ...h.cfg.policy,
      defaults: { max_attempts: 4, rounds: { test: 5, review: 6, qa: 7 }, active_ms: 111_000, priority: 3 },
    };
    const root = h.engine.assign(req({ template: 'defaults-t' }));
    assert.deepEqual(h.store.pipelines.get(root)?.round_limits, { test: 2, review: 6, qa: 7 });
    const a = one(h.store, root, 'a');
    assert.equal(a.max_attempts, 4);
    assert.equal(a.budget_active_ms, null, 'G326: no active_ms in the request, none stored (not policy\'s 111_000)');
    assert.equal(a.priority, 3);
  });

  it('then the request overrides them (§10 fleet_assign)', () => {
    h.cfg.policy = {
      ...h.cfg.policy,
      defaults: { max_attempts: 4, rounds: { test: 5, review: 6, qa: 7 }, active_ms: 111_000, priority: 3 },
    };
    const root = h.engine.assign(req({
      template: 'defaults-t', max_attempts: 1, rounds: { test: 9, qa: 1 }, active_ms: 222_000, priority: 8,
    }));
    assert.deepEqual(h.store.pipelines.get(root)?.round_limits, { test: 9, review: 6, qa: 1 });
    const a = one(h.store, root, 'a');
    assert.equal(a.max_attempts, 1);
    assert.equal(a.budget_active_ms, 222_000);
    assert.equal(a.priority, 8);
  });

  it('the basic policy plus checked.json\'s rounds give {test: 2, review: 3, qa: 2}', () => {
    const root = h.engine.assign(req({ template: 'checked' }));
    assert.deepEqual(h.store.pipelines.get(root)?.round_limits, { test: 2, review: 3, qa: 2 });
  });

  it('the request\'s deps attach to the first node', async () => {
    const dep = h.engine.assign(req({ task: 'implementer' }));
    const root = h.engine.assign(req({ template: 'linear', deps: [dep] }));
    const a = one(h.store, root, 'a');
    assert.deepEqual(h.store.tasks.deps(a.id), [dep]);
    const ready = h.engine.promote();
    assert.ok(!ready.includes(a.id), 'not ready while its dep is open');
    assert.equal(state(h.store, a.id), 'queued');
  });

  it('an unknown template or agent type throws and creates nothing', () => {
    assert.throws(() => h.engine.assign(req({ template: 'no-such-template' })));
    assert.throws(() => h.engine.assign(req({ task: 'no-such-type' })));
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n, 0);
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM pipelines').get()?.n, 0);
  });
});

describe('assign({ task: <agent type> })', () => {
  it('creates one node performed by that type, with the given deps (§4 Routing)', async () => {
    const rootA = h.engine.assign(req({ task: 'implementer', input: 'do x' }));
    const rootB = h.engine.assign(req({ task: 'reviewer', input: 'check x', deps: [rootA] }));

    for (const [root, type] of [[rootA, 'implementer'], [rootB, 'reviewer']] as const) {
      const r = h.store.tasks.get(root) as TaskRow;
      assert.equal(r.node, '@root');
      assert.equal(r.state, 'running');
      assert.equal(h.store.pipelines.get(root)?.account, 'owner');
      const ns = nodesOf(h.store, root);
      assert.equal(ns.length, 1);
      const n = ns[0] as TaskRow;
      assert.equal(n.fn, 'produce');
      assert.deepEqual(n.performer, { kind: 'agent', type });
      assert.equal(n.agent_type, type);
      assert.equal(n.project, PROJECT);
      assert.equal(n.state, 'queued');
    }
    const nodeA = (nodesOf(h.store, rootA)[0] as TaskRow).id;
    const nodeB = (nodesOf(h.store, rootB)[0] as TaskRow).id;
    assert.deepEqual(h.store.tasks.deps(nodeA), []);
    assert.deepEqual(h.store.tasks.deps(nodeB), [rootA]);

    assert.deepEqual(h.engine.promote(), [nodeA]);
    await drain(h, {}, { defaults: true, only: (t) => t.root === rootA });
    assert.equal(state(h.store, nodeA), 'done');
    assert.equal(state(h.store, rootA), 'done', 'the one node done closes the pipeline');
    assert.equal(h.store.pipelines.get(rootA)?.state, 'closed');
    h.engine.promote();
    assert.equal(state(h.store, nodeB), 'ready', 'B runs once A\'s pipeline is done');
  });
});

describe('implicit spec parent (G5)', () => {
  it('assign of a software-like card creates an approved spec-like parent holding the card', () => {
    const card = [{ header: 'Add a flag', citations: [{ path: 'src/a.ts', lines: [[1, 4]] as [number, number][] }] }];
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: card }));

    const cp = h.store.pipelines.get(cardRoot);
    assert.ok(cp);
    assert.equal(cp.template, 'software-like');
    assert.equal(cp.account, 'owner');
    assert.equal(cp.implicit_parent, false);
    const spawnId = cp.parent_task;
    assert.ok(spawnId !== null);
    assert.equal(h.store.tasks.get(cardRoot)?.parent, spawnId);
    assert.equal(h.store.tasks.get(cardRoot)?.created_by, 'chat');
    assert.equal(h.store.tasks.get(cardRoot)?.project, PROJECT);

    const spawn = h.store.tasks.get(spawnId) as TaskRow;
    assert.equal(spawn.node, 'spawn-cards');
    assert.equal(spawn.fn, 'spawn');
    assert.equal(spawn.state, 'done');
    const specRoot = spawn.root;
    assert.notEqual(specRoot, cardRoot);

    const sp = h.store.pipelines.get(specRoot);
    assert.ok(sp);
    assert.equal(sp.template, 'spec-like');
    assert.equal(sp.implicit_parent, true);
    assert.equal(sp.account, 'owner');
    assert.equal(sp.state, 'open');
    assert.equal(sp.parent_task, null);
    assert.equal(h.store.tasks.get(specRoot)?.state, 'running');
    assert.equal(h.store.tasks.get(specRoot)?.project, PROJECT);

    for (const n of ['draft', 'approve', 'decompose', 'check-cards', 'spawn-cards']) {
      const t = one(h.store, specRoot, n);
      assert.equal(t.state, 'done', `${n} is already done`);
      assert.equal(t.created_by, 'fleetd', `${n} is created by fleetd`);
    }
    const decompose = one(h.store, specRoot, 'decompose');
    assert.deepEqual(h.ports.artifact(decompose.id, 'cards[]'), [{ input: card }], 'the card is its one-item cards[]');
    assert.deepEqual(h.store.tasks.children(specRoot), [cardRoot], 'the card pipeline is the spawn\'s only child');
    assert.deepEqual(h.ports.artifact(cardRoot, 'card'), card);

    assert.deepEqual(nodeNames(h.store, cardRoot), ['facts']);
    assert.deepEqual(h.engine.inputs(one(h.store, cardRoot, 'facts').id), { card: cardRoot });
    assert.deepEqual(h.ports.issues(), [], 'an already approved spec raises no approval issue');
    assertEffectsAfterCommit(h.ports);
  });

  it('4b: created_session is recorded on the pipeline and its implicit spec parent; without it, null', () => {
    const createdSession = (root: TaskId): unknown =>
      (h.store.db.prepare('SELECT created_session AS s FROM pipelines WHERE root = ?').get(root) as { s: unknown }).s;
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: 'card', created_session: 'sess-A' }));
    assert.equal(createdSession(cardRoot), 'sess-A');
    assert.equal(createdSession(specOf(h.store, cardRoot)), 'sess-A');
    assert.equal(createdSession(h.engine.assign(req({ template: 'linear' }))), null);
  });

  it('after promote the parent waits in its join and the card\'s first node is ready', () => {
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: 'card' }));
    const specRoot = specOf(h.store, cardRoot);
    const ready = h.engine.promote();
    const facts = one(h.store, cardRoot, 'facts');
    assert.deepEqual(ready, [facts.id]);
    const join = one(h.store, specRoot, 'join-cards');
    assert.equal(join.state, 'running');
    assert.equal(join.attempt, 0);
    assert.deepEqual(h.store.tasks.deps(join.id), [one(h.store, specRoot, 'spawn-cards').id]);
    assert.deepEqual(nodeNames(h.store, specRoot),
      ['draft', 'approve', 'decompose', 'check-cards', 'spawn-cards', 'join-cards'], 'nothing after the join yet');
  });
});

describe('linear walk and artifacts', () => {
  it('a → b → c in order, each created only when its predecessor is done (lazy, G4)', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const a = one(h.store, root, 'a');

    await step(h, a.id, { outcome: 'done', artifacts: { 'a-notes': 'notes from a' } });
    assert.equal(state(h.store, a.id), 'done');
    assert.deepEqual(nodeNames(h.store, root), ['a', 'b']);
    const b = one(h.store, root, 'b');
    assert.equal(b.state, 'queued');
    assert.equal(b.seq, 2);
    assert.deepEqual(h.store.tasks.deps(b.id), [a.id]);
    assert.deepEqual(h.engine.inputs(b.id), { 'a-notes': a.id });

    // b runs: c does not exist while b is open.
    h.engine.promote();
    const { attempt } = h.engine.claim(b.id);
    await h.engine.handle({ kind: 'started', task: b.id, attempt });
    assert.deepEqual(nodeNames(h.store, root), ['a', 'b']);
    await h.engine.handle({ kind: 'handoff', task: b.id, outcome: 'done', summary: '', citations: [] });
    assert.deepEqual(nodeNames(h.store, root), ['a', 'b', 'c']);
    const c = one(h.store, root, 'c');
    assert.equal(c.seq, 3);
    assert.deepEqual(h.store.tasks.deps(c.id), [b.id]);
    assert.deepEqual(h.engine.inputs(c.id), { 'b-notes': b.id });

    // c is an act by script: no model, no agent type.
    assert.equal(c.fn, 'act');
    assert.deepEqual(c.performer, { kind: 'script', name: 'test' });
    assert.equal(c.agent_type, null);
    assert.equal(c.model, null);
    const before = h.ports.calls.length;
    await step(h, c.id, { ok: true });
    for (const call of h.ports.calls.slice(before)) {
      assert.ok(!['chooseType', 'deliverAnswer', 'stopTask', 'commitGate'].includes(String(call.method)),
        `a script act made a ${String(call.method)} call`);
    }
    assert.equal(state(h.store, c.id), 'done');
    assert.equal(state(h.store, root), 'done', 'past the last node the pipeline closes');
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
    assert.deepEqual(nodeNames(h.store, root), ['a', 'b', 'c']);
  });

  it('drain walks the same pipeline in order', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const steps = await drain(h, { a: [{ outcome: 'done' }], b: [{ outcome: 'done' }], c: [{ ok: true }] });
    assert.deepEqual(steps.map((s) => s.node), ['a', 'b', 'c']);
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
  });

  it('checked: a draft and a plain judge accept close the pipeline', async () => {
    const root = h.engine.assign(req({ template: 'checked' }));
    const steps = await drain(h, { draft: [{ outcome: 'done' }], check: [{ decision: 'accept' }] });
    assert.deepEqual(steps.map((s) => s.node), ['draft', 'check']);
    assert.equal(state(h.store, one(h.store, root, 'check').id), 'done');
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
    assert.equal(state(h.store, root), 'done');
  });

  it('an `in` artifact resolves to the latest completed instance that declared it', async () => {
    const root = h.engine.assign(req({ template: 'spec-like', input: 'requirements v1' }));
    const draft1 = one(h.store, root, 'draft');
    assert.deepEqual(h.engine.inputs(draft1.id), { requirements: root });
    await step(h, draft1.id, { outcome: 'done' });
    h.engine.promote();
    const approve1 = one(h.store, root, 'approve');
    assert.deepEqual(h.engine.inputs(approve1.id), { spec: draft1.id });

    await answer(h, approve1.id, { user: 'send-back', notes: 'too vague' });
    assert.equal(state(h.store, approve1.id), 'done');
    const draft2 = latest(h.store, root, 'draft');
    assert.notEqual(draft2.id, draft1.id);
    assert.equal(draft2.state, 'queued');
    assert.deepEqual(h.store.tasks.deps(draft2.id), [approve1.id]);
    assert.deepEqual(nodeNames(h.store, root), ['draft', 'approve', 'draft'], 'the send-back target alone');
    assert.deepEqual(h.engine.inputs(approve1.id), { spec: draft1.id }, 'draft 2 is queued: draft 1 is still the latest completed');

    h.engine.promote();
    const { attempt } = h.engine.claim(draft2.id);
    await h.engine.handle({ kind: 'started', task: draft2.id, attempt });
    assert.deepEqual(h.engine.inputs(approve1.id), { spec: draft1.id }, 'draft 2 is running: still draft 1');
    await h.engine.handle({ kind: 'handoff', task: draft2.id, outcome: 'done', summary: '', citations: [] });
    assert.deepEqual(nodeNames(h.store, root), ['draft', 'approve', 'draft', 'approve'], 'the walk resumes after the target');
    const approve2 = latest(h.store, root, 'approve');
    assert.deepEqual(h.engine.inputs(approve2.id), { spec: draft2.id });
    h.engine.promote();
    await answer(h, approve2.id, { user: 'accept' });
    const decompose = one(h.store, root, 'decompose');
    assert.deepEqual(h.engine.inputs(decompose.id), { spec: draft2.id });
    assert.deepEqual(nodesOf(h.store, root).map((t) => t.seq), [1, 2, 3, 4, 5]);
  });

  it('after a check-cards send-back, the spawn reads decompose 2\'s cards[], not decompose 1\'s', async () => {
    const root = h.engine.assign(req({ template: 'spec-like' }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    await answer(h, one(h.store, root, 'approve').id, { user: 'accept' });
    const decompose1 = one(h.store, root, 'decompose');
    await step(h, decompose1.id, { outcome: 'done', artifacts: { 'cards[]': [{ input: 'old card' }] } });
    const check1 = one(h.store, root, 'check-cards');
    assert.deepEqual(h.engine.inputs(check1.id), { spec: one(h.store, root, 'draft').id, 'cards[]': decompose1.id });
    await step(h, check1.id, { decision: 'send-back', target: 'decompose', notes: 'card too big' });
    assert.equal(state(h.store, check1.id), 'done');
    const decompose2 = latest(h.store, root, 'decompose');
    assert.notEqual(decompose2.id, decompose1.id);
    assert.deepEqual(h.store.tasks.deps(decompose2.id), [check1.id]);
    assert.deepEqual(h.engine.inputs(check1.id)['cards[]'], decompose1.id, 'decompose 2 is queued: decompose 1 still holds cards[]');
    assert.deepEqual(instances(h.store, root, 'spawn-cards'), []);

    await step(h, decompose2.id, { outcome: 'done', artifacts: { 'cards[]': [{ input: 'new 1' }, { input: 'new 2' }] } });
    const check2 = latest(h.store, root, 'check-cards');
    assert.equal(h.engine.inputs(check2.id)['cards[]'], decompose2.id);
    await step(h, check2.id, { decision: 'accept' });
    h.engine.promote();
    const kids = h.store.tasks.children(root);
    assert.deepEqual(sorted(kids.map((k) => String(h.ports.artifact(k, 'card')))), ['new 1', 'new 2']);
    const reads = h.ports.of('readArtifact').filter((c) => c.args[1] === 'cards[]');
    assert.ok(reads.length > 0);
    for (const c of reads) assert.equal((c.args[0] as TaskRow).id, decompose2.id);
  });
});

describe('user check', () => {
  it('entering it raises an issue for the pipeline\'s account at once and parks it in needs-approval', async () => {
    const root = h.engine.assign(req({ template: 'spec-like' }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    const approve = one(h.store, root, 'approve');
    assert.equal(approve.state, 'queued');
    assert.deepEqual(approve.performer, { kind: 'user' });

    const ready = h.engine.promote();
    assert.ok(!ready.includes(approve.id), 'a user check is never handed to the scheduler');
    assert.equal(state(h.store, approve.id), 'needs-approval');
    assert.equal(h.store.tasks.get(approve.id)?.attempt, 0, 'no attempt');
    assert.equal(attemptRows(h.store, approve.id), 0);
    const issues = h.ports.issues();
    assert.equal(issues.length, 1);
    const issue = issues[0];
    assert.ok(issue);
    assert.equal(issue.account, 'owner');
    assert.equal(issue.root, root);
    for (const f of [issue.kind, issue.title, issue.text]) assert.ok(typeof f === 'string' && f.length > 0);
    assertEffectsAfterCommit(h.ports);

    h.engine.promote();
    assert.equal(h.ports.issues().length, 1, 'raised once, at entry');
    h.clock.advance(365 * DAY_MS);
    h.engine.promote();
    assert.equal(state(h.store, approve.id), 'needs-approval', 'a park has no timeout');
  });

  it('a user-check accept moves on', async () => {
    const root = h.engine.assign(req({ template: 'spec-like' }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    const approve = one(h.store, root, 'approve');
    await answer(h, approve.id, { user: 'accept', by: 'owner' });
    assert.equal(state(h.store, approve.id), 'done');
    const decompose = one(h.store, root, 'decompose');
    assert.equal(decompose.state, 'queued');
    assert.deepEqual(h.store.tasks.deps(decompose.id), [approve.id]);
    assert.ok(h.engine.promote().includes(decompose.id));
  });

  it('the second person\'s spec approval goes to her account, not the owner\'s (§3 Accounts)', async () => {
    const root = h.engine.assign(req({ template: 'spec-like', account: 'second', project: SAM_PROJECT }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['second', root]]);
  });
});

describe('merge approval (G15)', () => {
  async function toMergeApproval(over: Partial<AssignRequest> = {}): Promise<{ root: TaskId; ma: TaskRow; ready: TaskId[] }> {
    const root = h.engine.assign(req({ template: 'mergeable', ...over }));
    await step(h, one(h.store, root, 'a').id, { outcome: 'done' });
    const ready = h.engine.promote();
    return { root, ma: one(h.store, root, 'merge-approval'), ready };
  }

  it('report (merge.json default): parks with an issue; an accept moves on to merge, whose ok closes the pipeline', async () => {
    const { root, ma } = await toMergeApproval();
    assert.equal(ma.state, 'needs-approval');
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', root]]);
    assert.deepEqual(instances(h.store, root, 'merge'), []);
    await answer(h, ma.id, { user: 'accept' });
    const merge = one(h.store, root, 'merge');
    await step(h, merge.id, { ok: true });
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
    assert.equal(state(h.store, root), 'done');
  });

  it('G241: a merge that took a moved target in (reland) goes back through land and QA (the new land\'s runs only), then merge approval again, then merge', async () => {
    const root = h.engine.assign(req({ template: 'landable' }));
    await step(h, one(h.store, root, 'a').id, { outcome: 'done' });
    h.engine.promote();
    await step(h, one(h.store, root, 'land').id, { ok: true, artifacts: { 'qa-runs[]': [{ input: 'old head' }] } });
    h.engine.promote();
    const [qa1] = h.store.tasks.children(root);
    assert.ok(qa1 !== undefined);
    await drain(h, {}, { defaults: true, only: (t) => t.root === qa1 });
    h.engine.promote();
    await answer(h, one(h.store, root, 'merge-approval').id, { user: 'accept' });
    const merge1 = one(h.store, root, 'merge');
    await step(h, merge1.id, { ok: false, reland: true, report: 'the merge target moved since QA' });
    assert.equal(state(h.store, merge1.id), 'done', 'no escalation');
    const land2 = latest(h.store, root, 'land');
    assert.equal(instances(h.store, root, 'land').length, 2);
    assert.deepEqual(h.store.tasks.deps(land2.id), [merge1.id]);
    assert.deepEqual(land2.notes, { report: 'the merge target moved since QA' });
    await step(h, land2.id, { ok: true, artifacts: { 'qa-runs[]': [{ input: 'new head' }] } });
    h.engine.promote();
    const sp2 = latest(h.store, root, 'spawn-qa');
    const qa2 = h.store.tasks.children(root).find((k) => h.store.pipelines.get(k)?.parent_task === sp2.id);
    assert.ok(qa2 !== undefined && qa2 !== qa1);
    assert.equal(h.ports.artifact(qa2, 'item'), 'new head', 'QA runs on the new land\'s head');
    const jq2 = latest(h.store, root, 'join-qa');
    h.engine.promote();
    assert.equal(state(h.store, jq2.id), 'running', 'the first QA\'s closed child does not release the new join');
    await drain(h, {}, { defaults: true, only: (t) => t.root === qa2 });
    h.engine.promote();
    const ma2 = latest(h.store, root, 'merge-approval');
    assert.equal(ma2.state, 'needs-approval', 'report mode asks again: what merges is no longer what was approved');
    await answer(h, ma2.id, { user: 'accept' });
    await step(h, latest(h.store, root, 'merge').id, { ok: true });
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
  });

  it('G241: reland in a template with no land node escalates as script-failed', async () => {
    const { root, ma } = await toMergeApproval();
    await answer(h, ma.id, { user: 'accept' });
    const merge = one(h.store, root, 'merge');
    await step(h, merge.id, { ok: false, reland: true, report: 'moved' });
    assert.equal(state(h.store, merge.id), 'escalated');
    assert.deepEqual(instances(h.store, root, 'land'), []);
  });

  it('standing: accepts on entry with no issue, and the merge is ready in the same promote', async () => {
    const proj = h.cfg.projects.get(PROJECT);
    assert.ok(proj?.merge);
    proj.merge = { ...proj.merge, approval: 'standing' };
    const { root, ma, ready } = await toMergeApproval();
    assert.equal(ma.state, 'done');
    assert.equal(ma.attempt, 0);
    assert.deepEqual(h.ports.issues(), []);
    const merge = one(h.store, root, 'merge');
    assert.deepEqual(ready, [merge.id]);
  });

  it('standing applies to merge approvals only: a spec approval still parks', async () => {
    const proj = h.cfg.projects.get(PROJECT);
    assert.ok(proj?.merge);
    proj.merge = { ...proj.merge, approval: 'standing' };
    const root = h.engine.assign(req({ template: 'spec-like' }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    assert.equal(state(h.store, one(h.store, root, 'approve').id), 'needs-approval');
    assert.equal(h.ports.issues().length, 1);
  });

  it('ahead of time: an approval recorded for that pipeline accepts on entry; another pipeline still parks', async () => {
    const rootA = h.engine.assign(req({ template: 'mergeable' }));
    const rootB = h.engine.assign(req({ template: 'mergeable' }));
    h.engine.approveAhead(rootA, 'owner');
    await drain(h, { a: [{ outcome: 'done' }, { outcome: 'done' }] }, { only: (t) => t.node === 'a' });
    assert.equal(state(h.store, one(h.store, rootA, 'merge-approval').id), 'done');
    assert.equal(one(h.store, rootA, 'merge').state, 'ready');
    assert.equal(state(h.store, one(h.store, rootB, 'merge-approval').id), 'needs-approval');
    assert.deepEqual(h.ports.issues().map((i) => i.root), [rootB]);
  });

  it('a pipeline with no project (so no merge.json) parks as report does', async () => {
    const { ma } = await toMergeApproval({ project: null });
    assert.equal(ma.state, 'needs-approval');
    assert.equal(h.ports.issues().length, 1);
  });
});

describe('external check (G22)', () => {
  it('entering it calls pollExternal once; it waits running, with no attempt and no active time', async () => {
    const root = h.engine.assign(req({ template: 'qa-like', input: 'run 1' }));
    const ci = one(h.store, root, 'ci');
    assert.deepEqual(ci.performer, { kind: 'external', name: 'ci' });
    const ready = h.engine.promote();
    assert.deepEqual(ready, []);
    assert.equal(state(h.store, ci.id), 'running');
    assert.deepEqual(h.ports.polled(), [ci.id]);
    assertEffectsAfterCommit(h.ports);

    h.clock.advance(DAY_MS);
    h.engine.promote();
    const after = h.store.tasks.get(ci.id) as TaskRow;
    assert.equal(after.state, 'running');
    assert.equal(after.attempt, 0);
    assert.equal(attemptRows(h.store, ci.id), 0, 'no worker, no attempts row');
    assert.equal(accruedMs(h.store, ci.id), 0, 'no active time accrued while waiting');
    assert.deepEqual(h.ports.polled(), [ci.id], 'polled once, at entry');
    assert.deepEqual(nodeNames(h.store, root), ['ci']);
  });

  it('success → accept: the QA node follows', async () => {
    const root = h.engine.assign(req({ template: 'qa-like', input: 'run 1' }));
    h.engine.promote();
    const ci = one(h.store, root, 'ci');
    await answer(h, ci.id, { external: 'success' });
    assert.equal(state(h.store, ci.id), 'done');
    const qa = one(h.store, root, 'qa');
    assert.deepEqual(h.store.tasks.deps(qa.id), [ci.id]);
    assert.deepEqual(h.engine.inputs(qa.id), { 'qa-run': root });
  });

  it('failure with no send_back (qa-like) escalates at fleetd and climbs to the judge: no qa instance (G22, G35)', async () => {
    const root = h.engine.assign(req({ template: 'qa-like', input: 'run 1' }));
    h.engine.promote();
    const ci = one(h.store, root, 'ci');
    await answer(h, ci.id, { external: 'failure' });
    const ended = h.store.tasks.get(ci.id) as TaskRow;
    assert.equal(ended.state, 'escalated');
    assert.ok(ended.trigger !== null && ended.trigger !== undefined, 'the escalation carries its trigger');
    assert.match(JSON.stringify(ended.trigger), /fail/);
    assert.deepEqual(nodeNames(h.store, root), ['ci', '@escalation'], 'no qa instance; the judge rung node (4d ruling)');
    const esc = one(h.store, root, '@escalation');
    assert.deepEqual(esc.performer, { kind: 'judge' });
    assert.equal(h.store.escalations.open(ci.id)[0]?.rung, 'judge');
    assert.deepEqual(h.engine.promote(), [esc.id]);
    assert.equal(state(h.store, ci.id), 'escalated', 'ci stays escalated');
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
  });

  it('failure with send_back: the target is appended alone, dep on the check', async () => {
    const root = h.engine.assign(req({ template: 'ext-sb' }));
    const build1 = one(h.store, root, 'build');
    await step(h, build1.id, { outcome: 'done' });
    h.engine.promote();
    const ci = one(h.store, root, 'ci');
    assert.deepEqual(h.engine.inputs(ci.id), { 'build-ref': build1.id });
    await answer(h, ci.id, { external: 'failure' });
    assert.equal(state(h.store, ci.id), 'done');
    assert.deepEqual(nodeNames(h.store, root), ['build', 'ci', 'build']);
    const build2 = latest(h.store, root, 'build');
    assert.deepEqual(h.store.tasks.deps(build2.id), [ci.id]);

    await step(h, build2.id, { outcome: 'done' });
    h.engine.promote();
    const ci2 = latest(h.store, root, 'ci');
    assert.notEqual(ci2.id, ci.id);
    assert.deepEqual(h.engine.inputs(ci2.id), { 'build-ref': build2.id });
    assert.deepEqual(h.ports.polled(), [ci.id, ci2.id]);
    await answer(h, ci2.id, { external: 'success' });
    assert.equal(one(h.store, root, 'after').state, 'queued');
  });
});

describe('spawn and join', () => {
  /** spec-like on the second person's project, walked to its spawn over three cards (card 3 depends on card 1). */
  async function toSpawn(): Promise<{ specRoot: TaskId; spawn: TaskRow; c1: TaskId; c2: TaskId; c3: TaskId; ready: TaskId[] }> {
    const specRoot = h.engine.assign(req({ template: 'spec-like', account: 'second', project: SAM_PROJECT }));
    await step(h, one(h.store, specRoot, 'draft').id, { outcome: 'done' });
    h.engine.promote();
    await answer(h, one(h.store, specRoot, 'approve').id, { user: 'accept' });
    await step(h, one(h.store, specRoot, 'decompose').id, {
      outcome: 'done', artifacts: { 'cards[]': [{ input: 'card-1' }, { input: 'card-2' }, { input: 'card-3', deps: [0] }] },
    });
    await step(h, one(h.store, specRoot, 'check-cards').id, { decision: 'accept' });
    const ready = h.engine.promote();
    const spawn = one(h.store, specRoot, 'spawn-cards');
    const kids = h.store.tasks.children(specRoot);
    assert.equal(kids.length, 3);
    const byCard = (card: string): TaskId => {
      const k = kids.find((x) => h.ports.artifact(x, 'card') === card);
      assert.ok(k !== undefined, `a child pipeline for ${card}`);
      return k;
    };
    return { specRoot, spawn, c1: byCard('card-1'), c2: byCard('card-2'), c3: byCard('card-3'), ready };
  }

  it('spawn over cards[] with deps creates one child pipeline per card; card 3\'s first node depends on card 1\'s root', async () => {
    const { specRoot, spawn, c1, c2, c3, ready } = await toSpawn();
    assert.equal(spawn.state, 'done');
    assert.equal(spawn.performer, null);
    assert.equal(spawn.attempt, 0);

    for (const [child, input] of [[c1, 'card-1'], [c2, 'card-2'], [c3, 'card-3']] as const) {
      const p = h.store.pipelines.get(child);
      assert.ok(p);
      assert.equal(p.template, 'software-like');
      assert.equal(p.account, 'second', 'children inherit the account (§3 Accounts)');
      assert.equal(p.parent_task, spawn.id);
      assert.equal(p.state, 'open');
      assert.equal(p.implicit_parent, false);
      const r = h.store.tasks.get(child) as TaskRow;
      assert.equal(r.node, '@root');
      assert.equal(r.parent, spawn.id);
      assert.equal(r.project, SAM_PROJECT);
      assert.equal(r.state, 'running');
      assert.deepEqual(h.ports.artifact(child, 'card'), input);
      assert.deepEqual(nodeNames(h.store, child), ['facts']);
    }
    const facts1 = one(h.store, c1, 'facts');
    const facts2 = one(h.store, c2, 'facts');
    const facts3 = one(h.store, c3, 'facts');
    assert.deepEqual(h.store.tasks.deps(facts1.id), []);
    assert.deepEqual(h.store.tasks.deps(facts2.id), []);
    assert.deepEqual(h.store.tasks.deps(facts3.id), [c1], 'card 3 waits on card 1\'s root, and only on it');
    assert.deepEqual(sorted(ready), sorted([facts1.id, facts2.id]), 'the same promote readies the cards with no deps');
    assert.equal(state(h.store, facts3.id), 'queued');

    const join = one(h.store, specRoot, 'join-cards');
    assert.equal(join.state, 'running');
    assert.deepEqual(nodeNames(h.store, specRoot),
      ['draft', 'approve', 'decompose', 'check-cards', 'spawn-cards', 'join-cards']);
    assertEffectsAfterCommit(h.ports);
  });

  it('join waits for every child; an escalated child holds it; a cancelled child counts as closed', async () => {
    const { specRoot, c1, c2, c3 } = await toSpawn();
    const join = one(h.store, specRoot, 'join-cards');

    await drain(h, {}, { defaults: true, only: (t) => t.root === c1 });
    assert.equal(h.store.pipelines.get(c1)?.state, 'closed');
    assert.equal(state(h.store, c1), 'done');
    h.engine.promote();
    assert.equal(state(h.store, join.id), 'running', 'cards 2 and 3 are still open');
    assert.deepEqual(instances(h.store, specRoot, 'land'), []);

    const facts2 = one(h.store, c2, 'facts');
    await step(h, facts2.id, { hold: true });
    assert.equal(state(h.store, facts2.id), 'running');
    h.store.tasks.setState(facts2.id, 'escalated', 'test: stands in for 4d\'s ladder');
    h.engine.promote();
    h.clock.advance(DAY_MS);
    h.engine.promote();
    assert.equal(state(h.store, join.id), 'running', 'an escalated child holds the join');

    await drain(h, {}, { defaults: true, only: (t) => t.root === c3 });
    assert.equal(h.store.pipelines.get(c3)?.state, 'closed');
    h.engine.promote();
    assert.equal(state(h.store, join.id), 'running', 'cards 1 and 3 closed, card 2 escalated: still held');
    assert.deepEqual(instances(h.store, specRoot, 'land'), []);

    await h.engine.handle({ kind: 'cancel', task: c2 });
    assert.equal(h.store.pipelines.get(c2)?.state, 'cancelled');
    assert.equal(state(h.store, facts2.id), 'cancelled');
    h.engine.promote();
    assert.equal(state(h.store, join.id), 'done', 'cancelled counts as closed');
    const land = one(h.store, specRoot, 'land');
    assert.deepEqual(h.store.tasks.deps(land.id), [join.id]);
    assert.deepEqual(land.performer, { kind: 'script', name: 'land' });
    assert.equal(h.store.pipelines.get(specRoot)?.state, 'open');
  });

  it('a join counts only its own spawn\'s children', async () => {
    const root = h.engine.assign(req({ template: 'two-spawns' }));
    await step(h, one(h.store, root, 'make').id, {
      outcome: 'done', artifacts: { 'as[]': [{ input: 'a1' }], 'bs[]': [{ input: 'b1' }] },
    });
    h.engine.promote();
    const sa = one(h.store, root, 'sa');
    const sb = one(h.store, root, 'sb');
    const kidsOf = (spawn: TaskId): TaskId[] => h.store.tasks.children(root).filter((k) => h.store.pipelines.get(k)?.parent_task === spawn);
    const [a] = kidsOf(sa.id);
    const [b] = kidsOf(sb.id);
    assert.ok(a !== undefined && b !== undefined);
    const jb = one(h.store, root, 'jb');
    assert.equal(jb.state, 'running');

    await drain(h, {}, { defaults: true, only: (t) => t.root === b });
    h.engine.promote();
    assert.equal(state(h.store, jb.id), 'done', 'sb\'s only child closed; sa\'s open child does not count');
    const ja = one(h.store, root, 'ja');
    assert.equal(ja.state, 'running', 'sa\'s child is still open');
    assert.deepEqual(instances(h.store, root, 'end'), []);

    await drain(h, {}, { defaults: true, only: (t) => t.root === a });
    h.engine.promote();
    assert.equal(state(h.store, ja.id), 'done');
    assert.equal(one(h.store, root, 'end').state, 'ready');
  });

  it('a join counts only the children of its own spawn instance (the latest before it)', async () => {
    const root = h.engine.assign(req({ template: 'respawn' }));
    await step(h, one(h.store, root, 'make').id, { outcome: 'done', artifacts: { 'xs[]': [{ input: 'first' }] } });
    h.engine.promote();
    const sp1 = one(h.store, root, 'sp');
    const [first] = h.store.tasks.children(root);
    assert.ok(first !== undefined);
    await drain(h, {}, { defaults: true, only: (t) => t.root === first });
    h.engine.promote();
    assert.equal(state(h.store, one(h.store, root, 'jn').id), 'done');
    await step(h, one(h.store, root, 'chk').id, { decision: 'send-back', target: 'make' });
    await step(h, latest(h.store, root, 'make').id, { outcome: 'done', artifacts: { 'xs[]': [{ input: 'second' }] } });
    h.engine.promote();
    const sp2 = latest(h.store, root, 'sp');
    assert.notEqual(sp2.id, sp1.id);
    const second = h.store.tasks.children(root).find((k) => h.store.pipelines.get(k)?.parent_task === sp2.id);
    assert.ok(second !== undefined);
    assert.equal(h.ports.artifact(second, 'item'), 'second');
    const jn2 = latest(h.store, root, 'jn');
    h.engine.promote();
    assert.equal(state(h.store, jn2.id), 'running', 'the first spawn\'s closed child does not release the second join');

    await drain(h, {}, { defaults: true, only: (t) => t.root === second });
    h.engine.promote();
    assert.equal(state(h.store, jn2.id), 'done');
    assert.equal(latest(h.store, root, 'chk').state, 'ready');
  });
});

describe('pipeline close', () => {
  it('a card assigned from chat: integrate closes the card pipeline, merge closes the spec (§4 Integrate, Merge)', async () => {
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: 'card' }));
    const specRoot = specOf(h.store, cardRoot);

    const cardSteps = await drain(h, {}, { defaults: true, only: (t) => t.root === cardRoot });
    assert.deepEqual(cardSteps.map((s) => s.node),
      ['facts', 'tests', 'judge-tests', 'implement', 'review', 'pre-judge', 'judge-card', 'integrate']);
    assert.deepEqual(instances(h.store, cardRoot, 'fix'), [], 'a revise node is entered only by a send-back');
    assert.equal(state(h.store, one(h.store, cardRoot, 'integrate').id), 'done');
    assert.equal(h.store.pipelines.get(cardRoot)?.state, 'closed');
    assert.equal(state(h.store, cardRoot), 'done');
    assert.equal(h.store.pipelines.get(specRoot)?.state, 'open');
    h.engine.promote();
    assert.equal(state(h.store, one(h.store, specRoot, 'join-cards').id), 'done');
    assert.equal(one(h.store, specRoot, 'land').state, 'ready');

    const rest = await drain(h, { ci: [{ external: 'success' }], 'merge-approval': [{ user: 'accept' }] },
      { defaults: true });
    assert.deepEqual(rest.map((s) => s.node), ['land', 'ci', 'qa', 'merge-approval', 'merge']);

    const qaKids = h.store.tasks.children(specRoot).filter((k) => k !== cardRoot);
    assert.equal(qaKids.length, 1, 'spawn-qa over a one-item list: one qa pipeline');
    const qaRoot = qaKids[0] as TaskId;
    assert.equal(h.store.pipelines.get(qaRoot)?.template, 'qa-like');
    assert.equal(h.store.pipelines.get(qaRoot)?.parent_task, one(h.store, specRoot, 'spawn-qa').id);
    assert.equal(h.store.pipelines.get(qaRoot)?.state, 'closed');
    const land = one(h.store, specRoot, 'land');
    assert.deepEqual(h.ports.artifact(qaRoot, 'qa-run'), `land#${land.id}`, 'the list item\'s input is the child\'s input');

    assert.deepEqual(nodeNames(h.store, specRoot), ['draft', 'approve', 'decompose', 'check-cards', 'spawn-cards',
      'join-cards', 'land', 'spawn-qa', 'join-qa', 'merge-approval', 'merge']);
    for (const t of nodesOf(h.store, specRoot)) assert.equal(t.state, 'done', `${t.node} done`);
    assert.equal(h.store.pipelines.get(specRoot)?.state, 'closed');
    assert.equal(state(h.store, specRoot), 'done');
    assert.deepEqual(h.ports.issues().map((i) => [i.account, i.root]), [['owner', specRoot]],
      'one issue: the merge approval (merge.json approval report)');
    assertEffectsAfterCommit(h.ports);
  });

  it('cancel of a root cancels every open task of it and its children, stops running workers, closes cancelled', async () => {
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: 'card' }));
    const specRoot = specOf(h.store, cardRoot);
    await drain(h, { facts: [{ outcome: 'done' }], tests: [{ hold: true }] });
    const facts = one(h.store, cardRoot, 'facts');
    const tests = one(h.store, cardRoot, 'tests');
    const join = one(h.store, specRoot, 'join-cards');
    assert.equal(tests.state, 'running');
    assert.equal(join.state, 'running');

    await h.engine.handle({ kind: 'cancel', task: specRoot });

    assert.equal(h.store.pipelines.get(specRoot)?.state, 'cancelled');
    assert.equal(h.store.pipelines.get(cardRoot)?.state, 'cancelled');
    assert.equal(state(h.store, specRoot), 'cancelled');
    assert.equal(state(h.store, cardRoot), 'cancelled');
    assert.equal(state(h.store, tests.id), 'cancelled');
    assert.equal(state(h.store, join.id), 'cancelled');
    assert.equal(state(h.store, facts.id), 'done', 'finished work stays done');
    for (const n of ['draft', 'approve', 'decompose', 'check-cards', 'spawn-cards']) {
      assert.equal(one(h.store, specRoot, n).state, 'done');
    }
    assert.deepEqual(h.ports.stopped(), [{ task: tests.id, why: 'cancel' }], 'only the running worker is stopped');
    assertEffectsAfterCommit(h.ports);

    const open = h.store.db.prepare(
      "SELECT COUNT(*) AS n FROM tasks WHERE state NOT IN ('done', 'failed', 'cancelled')").get() as { n: number };
    assert.equal(Number(open.n), 0);
    assert.deepEqual(h.engine.promote(), []);
  });

  it('cancel of a queued-only pipeline stops nothing', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    const a = one(h.store, root, 'a');
    await h.engine.handle({ kind: 'cancel', task: root });
    assert.equal(state(h.store, a.id), 'cancelled');
    assert.equal(state(h.store, root), 'cancelled');
    assert.equal(h.store.pipelines.get(root)?.state, 'cancelled');
    assert.deepEqual(h.ports.stopped(), []);
  });

  it('cancel of a closed pipeline resolves and changes nothing', async () => {
    const root = h.engine.assign(req({ template: 'linear' }));
    await drain(h, {}, { defaults: true });
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
    const before = sorted(h.store.tasks.byRoot(root).map((t) => t.id)).map((id) => [id, state(h.store, id)]);
    await h.engine.handle({ kind: 'cancel', task: root });
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
    assert.deepEqual(sorted(h.store.tasks.byRoot(root).map((t) => t.id)).map((id) => [id, state(h.store, id)]), before);
    assert.deepEqual(h.ports.stopped(), []);
  });
});

// ---------------------------------------------------------------------------------------------
// Added by 4c's implementation review (try 1).

describe('cancel under an implicit spec parent', () => {
  it('cancelling a card whose spec parent is implicit cancels from the spec root: its join never releases', async () => {
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: 'card' }));
    const specRoot = specOf(h.store, cardRoot);
    h.engine.promote();
    const join = one(h.store, specRoot, 'join-cards');
    assert.equal(join.state, 'running');

    await h.engine.handle({ kind: 'cancel', task: cardRoot });
    assert.equal(h.store.pipelines.get(cardRoot)?.state, 'cancelled');
    assert.equal(h.store.pipelines.get(specRoot)?.state, 'cancelled');
    assert.equal(state(h.store, specRoot), 'cancelled');
    assert.equal(state(h.store, join.id), 'cancelled');
    assert.deepEqual(h.engine.promote(), []);
    assert.deepEqual(instances(h.store, specRoot, 'land'), [], 'land, QA and merge never run on cancelled work');
  });

  it('the implicit parent\'s done nodes carry a reason in their history and an ended_at', () => {
    const cardRoot = h.engine.assign(req({ template: 'software-like', input: 'card' }));
    const specRoot = specOf(h.store, cardRoot);
    for (const n of ['draft', 'approve', 'decompose', 'check-cards', 'spawn-cards']) {
      const t = one(h.store, specRoot, n);
      assert.equal(t.ended_at, T0);
      const ev = h.store.tasks.events(t.id);
      assert.equal(ev.length, 1);
      assert.equal(ev[0]?.to, 'done');
      assert.match(String(ev[0]?.reason), /implicit/);
    }
  });
});

describe('effects that fail after the commit', () => {
  it('are logged; assign still returns the root and its records stand', () => {
    h.ports.writeArtifact = (): void => { throw new Error('disk full'); };
    const root = h.engine.assign(req({ template: 'linear' }));
    assert.equal(h.store.tasks.get(root)?.node, '@root');
    assert.deepEqual(nodeNames(h.store, root), ['a']);
  });
});

describe('plans and follow-ups (the seam for 4d, §2.4)', () => {
  /** `checked` walked to a running judge check. */
  async function runningCheck(): Promise<{ root: TaskId; check: TaskRow }> {
    const root = h.engine.assign(req({ template: 'checked' }));
    await step(h, one(h.store, root, 'draft').id, { outcome: 'done' });
    const check = one(h.store, root, 'check');
    await step(h, check.id, { hold: true });
    return { root, check: h.store.tasks.get(check.id) as TaskRow };
  }

  /** Make commitGate wait for release() (or fail) after recording its call. */
  function holdCommitGate(fail = false): () => void {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const commitGate = h.ports.commitGate.bind(h.ports);
    h.ports.commitGate = async (t: TaskRow): Promise<{ commit: string }> => {
      const r = await commitGate(t);
      await gate;
      if (fail) throw new Error('git refused');
      return r;
    };
    return release;
  }

  const gateAccept = (check: TaskId): Plan => [
    { op: 'state', task: check, to: 'done', reason: 'gate accept' },
    { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
  ];

  it('an async effect\'s follow-up runs in its own transaction; the step that needs its result waits for it', async () => {
    const { root, check } = await runningCheck();
    const release = holdCommitGate();
    const done = h.engine.execute(gateAccept(check.id));
    await new Promise((r) => setImmediate(r));
    assert.equal(state(h.store, check.id), 'done', 'the first transaction committed');
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null);
    assert.equal(h.store.pipelines.get(root)?.state, 'open', 'the walk waits for the commit');
    release();
    await done;
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, `gate-1-${check.id}`);
    assert.equal(h.store.pipelines.get(root)?.state, 'closed', 'then the follow-up walked on');
    assertEffectsAfterCommit(h.ports);
  });

  it('a failed async effect runs no follow-up; the first commit stands', async () => {
    const { root, check } = await runningCheck();
    const release = holdCommitGate(true);
    const done = h.engine.execute(gateAccept(check.id));
    release();
    await done;
    assert.equal(state(h.store, check.id), 'done');
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null);
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
  });

  it('a follow-up landing after a cancel does not walk the cancelled pipeline', async () => {
    const { root, check } = await runningCheck();
    const release = holdCommitGate();
    const done = h.engine.execute(gateAccept(check.id));
    await new Promise((r) => setImmediate(r));
    await h.engine.handle({ kind: 'cancel', task: root });
    release();
    await done;
    assert.equal(h.store.pipelines.get(root)?.state, 'cancelled');
    assert.deepEqual(nodeNames(h.store, root), ['draft', 'check']);
  });

  it('append carries task fields onto the new instance', async () => {
    const { root, check } = await runningCheck();
    const conflict = [{ header: 'both cards edit src/a.ts', citations: [{ path: 'src/a.ts', lines: [[1, 2]] as [number, number][] }] }];
    await h.engine.execute([
      { op: 'state', task: check.id, to: 'done' },
      { op: 'append', after: check.id, node: 'draft', fields: { notes: { conflict }, carry_snapshot: true } },
    ]);
    const d2 = latest(h.store, root, 'draft');
    assert.deepEqual(h.store.tasks.deps(d2.id), [check.id]);
    assert.deepEqual(d2.notes, { conflict });
    assert.equal(d2.carry_snapshot, true);
  });

  it('a ladder node with no escalation record is refused, not a crash, and nothing changes', async () => {
    const { root, check } = await runningCheck();
    const esc = h.store.tasks.insert({
      template: 'checked', node: '@escalation', fn: 'check', root, seq: h.store.tasks.nextSeq(root),
      performer: { kind: 'judge' }, state: 'running', max_attempts: 2, budget_active_ms: 1, created_by: 'test',
    });
    assert.deepEqual(h.engine.inputs(esc), {});
    const before = h.store.tasks.byRoot(root).map((t) => [t.id, t.state]);
    await assert.rejects(h.engine.handle({ kind: 'verdict', task: esc, decision: 'accept', notes: '', citations: [] }),
      (err: unknown) => err instanceof Error && !(err instanceof TypeError));
    assert.deepEqual(h.store.tasks.byRoot(root).map((t) => [t.id, t.state]), before);
    assert.equal(state(h.store, check.id), 'running');
    assert.deepEqual(h.store.escalations.open(), []);
  });
});
