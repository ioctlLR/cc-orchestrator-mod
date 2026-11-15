// Shared harness for sub-item 4d's tests (test/templates/{routing,ladder,delta}.test.ts):
// the basic config tree, a TemplateEngine over an in-memory store with FakePorts, and the
// lookups engine.test.ts uses, plus a runner stand-in (`run`) that writes `attempts` rows the
// way step 2's runner will, so "the attempt row is ended" can be observed. Not a test file
// (the runner's glob is `test/**/*.test.ts`).
//
// Attempt rows: setup() wraps the engine's `claim` so that every claim (by `run`, by drain's
// `step` and `drain`, or by a test) writes the attempts row as the runner will: a fresh attempt
// (`replacement: false`) gets `attempts.start`, a replacement gets `addSession` on the attempt
// row still running. `attempts.start` throws while another attempt of the task is running, so a
// retry whose previous row the engine left running fails loudly: that is the 4b note "end the
// attempt row on every path that uses up an attempt". The tests never call `attempts.end`.
// setup() also passes the engine an `onAttemptEnded` spy (`h.ended`: the ids it was called
// with, and whether a transaction was open at the call).
//
// run(h, task): promote; the task must be ready; claim; `started`.

import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { FakePorts } from '../helpers/fake-ports.ts';
import { answer, drain, step, type Answer, type Harness, type Script } from '../helpers/drain.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { FleetConfig, TemplateDef } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { AccountName, CitationGroup, TaskId } from '../../src/domain.ts';
import { TemplateEngine, type AssignRequest, type EngineEvent } from '../../src/templates/engine.ts';

export { answer, drain, step, type Answer, type Script };

export const PROJECT = 'local/afward/scratch';     // the basic tree's project: account owner, merge approval 'report'
export const SAM_PROJECT = 'local/sam/notes';      // added here: account second (not the engineer), no merge.json
export const DAY_MS = 24 * 60 * 60 * 1000;

/** a (local implementer) → b (Anthropic fact-gatherer) → c (Anthropic fact-gatherer). */
export const STEER_T: TemplateDef = {
  name: 'steer-t', input: 'brief', workspace: 'git',
  nodes: [
    { id: 'a', function: 'produce', by: 'implementer', in: ['brief'] },
    { id: 'b', function: 'produce', by: 'fact-gatherer' },
    { id: 'c', function: 'produce', by: 'fact-gatherer' },
  ],
};

export interface H extends Harness {
  engine: TemplateEngine; store: Store; ports: FakePorts; clock: FakeClock; cfg: FleetConfig;
  /** What the engine's `steering(account)` answers; tests flip it. */
  steer: Record<AccountName, boolean>;
  /** onAttemptEnded's calls, in order. */
  ended: { attempt: number; inTx: boolean }[];
}

export function setup(): H {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'the basic config tree loads cleanly');
  cfg.projects.set(SAM_PROJECT, { key: SAM_PROJECT, account: 'second' });
  for (const t of [STEER_T]) cfg.templates.set(t.name, structuredClone(t));
  const ports = new FakePorts({ store });
  const steer: Record<AccountName, boolean> = {};
  const ended: { attempt: number; inTx: boolean }[] = [];
  const engine = new TemplateEngine({
    store, config: () => cfg, ports, clock, steering: (a) => steer[a] === true,
    onAttemptEnded: (attempt: number) => { ended.push({ attempt, inTx: store.db.isTransaction }); },
  });
  // The runner stand-in: every claim writes its attempts row (see the header).
  const claim = engine.claim.bind(engine);
  engine.claim = (task: TaskId): { attempt: number; replacement: boolean } => {
    const c = claim(task);
    if (c.replacement) {
      const live = store.attempts.byTask(task).find((a) => a.state === 'running');
      assert.ok(live, `claim: a replacement claim of task ${task} with no running attempt row`);
      assert.equal(live.n, c.attempt);
      store.attempts.addSession(live.id, {});
    } else {
      const t = store.tasks.get(task) as TaskRow;
      store.attempts.start({
        task, endpoint: 'test', model: 'test', account: store.pipelines.get(t.root)?.account ?? 'owner',
        agent_type_def: null, template_def: null,
      });
    }
    return c;
  };
  return { clock, store, cfg, ports, engine, steer, ended };
}

export function req(over: Partial<AssignRequest> = {}): AssignRequest {
  return { account: 'owner', project: PROJECT, input: 'the brief', created_by: 'chat', ...over };
}

export const group = (header: string, path = 'src/a.ts'): CitationGroup =>
  ({ header, citations: [{ path, lines: [[1, 2]] }] });

// ---- lookups ----

/** A pipeline's node tasks (the root container left out), by seq. */
export function nodesOf(store: Store, root: TaskId): TaskRow[] {
  return store.tasks.byRoot(root).filter((t) => t.id !== root);
}
export const nodeNames = (store: Store, root: TaskId): string[] => nodesOf(store, root).map((t) => t.node);
export const instances = (store: Store, root: TaskId, node: string): TaskRow[] =>
  nodesOf(store, root).filter((t) => t.node === node);

/** The one instance of `node` in the pipeline (asserts there is exactly one). */
export function one(store: Store, root: TaskId, node: string): TaskRow {
  const xs = instances(store, root, node);
  assert.equal(xs.length, 1, `exactly one ${node} in pipeline ${root}, got ${xs.length} (${nodeNames(store, root).join(', ')})`);
  return xs[0] as TaskRow;
}

/** The latest (highest seq) instance of `node`. */
export function latest(store: Store, root: TaskId, node: string): TaskRow {
  const xs = instances(store, root, node);
  assert.ok(xs.length > 0, `some ${node} in pipeline ${root} (${nodeNames(store, root).join(', ')})`);
  return xs[xs.length - 1] as TaskRow;
}

export const state = (store: Store, id: TaskId): string | undefined => store.tasks.get(id)?.state;
export const row = (store: Store, id: TaskId): TaskRow => {
  const t = store.tasks.get(id);
  assert.ok(t, `task ${id} exists`);
  return t;
};

/** The spec root of a card pipeline. */
export function specOf(store: Store, cardRoot: TaskId): TaskId {
  const spawn = store.pipelines.get(cardRoot)?.parent_task;
  assert.ok(spawn !== null && spawn !== undefined, 'card pipeline has a parent task');
  return row(store, spawn).root;
}

/** Tasks that are not done, failed or cancelled (the root container left out). */
export const openNodes = (store: Store, root: TaskId): TaskRow[] =>
  nodesOf(store, root).filter((t) => !['done', 'failed', 'cancelled'].includes(t.state));

/** Assert every effect so far was issued outside a transaction. */
export function assertEffectsAfterCommit(ports: FakePorts): void {
  for (const c of ports.effects()) assert.equal(c.inTx, false, `${String(c.method)} was called inside a transaction`);
}

export function trigger(t: TaskRow): Record<string, unknown> {
  assert.ok(typeof t.trigger === 'object' && t.trigger !== null, `task ${t.id} (${t.node}) carries a trigger object, got ${JSON.stringify(t.trigger)}`);
  return t.trigger as Record<string, unknown>;
}

// ---- the runner stand-in ----

/** Promote, claim (which writes the attempts row, see setup), report started. */
export async function run(h: H, task: TaskId): Promise<{ attempt: number; replacement: boolean }> {
  h.engine.promote();
  const t = row(h.store, task);
  assert.equal(t.state, 'ready', `run: task ${task} (${t.node}) is ${t.state}, not ready`);
  const c = h.engine.claim(task);
  await h.engine.handle({ kind: 'started', task, attempt: c.attempt });
  return c;
}

/**
 * The task's latest attempt row is ended (in `state` when given), and onAttemptEnded was called
 * with its id, once, outside a transaction.
 */
export function assertAttemptEnded(h: H, task: TaskId, st?: 'done' | 'failed' | 'cancelled'): void {
  const last = h.store.attempts.byTask(task).at(-1);
  assert.ok(last, `task ${task} has an attempt row`);
  assert.notEqual(last.state, 'running', `task ${task}'s attempt ${last.n} is ended`);
  if (st !== undefined) assert.equal(last.state, st);
  const calls = h.ended.filter((e) => e.attempt === last.id);
  assert.equal(calls.length, 1, `onAttemptEnded called once for attempt row ${last.id}`);
  assert.equal(calls[0]?.inTx, false, 'onAttemptEnded is called after the commit');
}

/** Make an async port fail its first `times` calls, then behave as the fake does. */
export function failFirst<K extends 'commitGate' | 'snapshotAndReset'>(h: H, method: K, times = 1): void {
  let left = times;
  const orig = (h.ports[method] as (...a: unknown[]) => Promise<unknown>).bind(h.ports);
  (h.ports as unknown as Record<string, unknown>)[method] = async (...args: unknown[]): Promise<unknown> => {
    const r = await orig(...args);
    if (left > 0) {
      left -= 1;
      throw new Error(`${method} refused`);
    }
    return r;
  };
}

export const handoff = (task: TaskId, outcome: 'done' | 'blocked' | 'gave-up', over: Partial<Extract<EngineEvent, { kind: 'handoff' }>> = {}): EngineEvent =>
  ({ kind: 'handoff', task, outcome, summary: `${outcome} summary`, citations: [], ...over });

export const verdict = (task: TaskId, decision: 'accept' | 'send-back' | 'spec-revision' | 'escalate' | 'dismiss-defects',
  over: Record<string, unknown> = {}): EngineEvent =>
  ({ kind: 'verdict', task, decision, notes: '', citations: [], ...over }) as EngineEvent;

/** The attempts rows of a task, as { n, state }. */
export const attemptStates = (store: Store, task: TaskId): { n: number; state: string }[] =>
  store.attempts.byTask(task).map((a) => ({ n: a.n, state: a.state }));

/** One source of truth for failed attempts: the task column agrees with the attempts rows. */
export function assertFailedCountAgrees(store: Store, task: TaskId): void {
  assert.equal(row(store, task).failed_attempts, store.attempts.failedCount(task),
    `task ${task}: tasks.failed_attempts and attempts.failedCount disagree`);
}

// ---- walks ----

/** A card assigned from chat (implicit spec parent), walked to `stopAt` held running. */
export async function cardAt(h: H, stopAt: string, script: Script = {}, over: Partial<AssignRequest> = {}): Promise<TaskId> {
  const cardRoot = h.engine.assign(req({ template: 'software-like', input: [group('the card')], ...over }));
  await drain(h, { ...script, [stopAt]: [...(script[stopAt] ?? []), { hold: true }] },
    { defaults: true, only: (t) => t.root === cardRoot });
  const at = latest(h.store, cardRoot, stopAt);
  assert.equal(at.state, 'running', `${stopAt} is held running`);
  return cardRoot;
}

/**
 * An explicit spec-like walked to its spawn over the given cards (a card's input is
 * [group(name)]; `deps` are indices of earlier cards). Returns the spec root and the card roots
 * in card order.
 */
export async function specWithCards(h: H, specs: (string | { card: string; deps: number[] })[],
  over: Partial<AssignRequest> = {}): Promise<{ specRoot: TaskId; cards: TaskId[] }> {
  const items = specs.map((s) => typeof s === 'string' ? { card: s, deps: [] as number[] } : s);
  const cards = items.map((i) => i.card);
  const specRoot = h.engine.assign(req({ template: 'spec-like', input: 'requirements', ...over }));
  await step(h, one(h.store, specRoot, 'draft').id, { outcome: 'done', artifacts: { spec: [group('spec v1')] } });
  h.engine.promote();
  await answer(h, one(h.store, specRoot, 'approve').id, { user: 'accept' });
  await step(h, one(h.store, specRoot, 'decompose').id, {
    outcome: 'done',
    artifacts: { 'cards[]': items.map((i) => ({ input: [group(i.card)], ...(i.deps.length > 0 ? { deps: i.deps } : {}) })) },
  });
  await step(h, one(h.store, specRoot, 'check-cards').id, { decision: 'accept' });
  h.engine.promote();
  const kids = h.store.tasks.children(specRoot);
  const byCard = (c: string): TaskId => {
    const k = kids.find((x) => JSON.stringify(h.ports.artifact(x, 'card')) === JSON.stringify([group(c)]));
    assert.ok(k !== undefined, `a child pipeline for ${c}`);
    return k;
  };
  return { specRoot, cards: cards.map(byCard) };
}

/** Make an async port wait for release() (and optionally fail) after recording its call. */
export function hold<K extends 'commitGate' | 'snapshotAndReset'>(h: H, method: K, fail = false): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const orig = (h.ports[method] as (...a: unknown[]) => Promise<unknown>).bind(h.ports);
  (h.ports as unknown as Record<string, unknown>)[method] = async (...args: unknown[]): Promise<unknown> => {
    const r = await orig(...args);
    await gate;
    if (fail) throw new Error(`${method} refused`);
    return r;
  };
  return release;
}

export const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
