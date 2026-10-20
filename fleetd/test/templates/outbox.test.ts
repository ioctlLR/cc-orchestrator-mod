// Sub-item 0b, engine half: the effects outbox inside TemplateEngine (STEP-2-PLAN.md §1 "The
// outbox", §2.4, §3 Item 0 "0b", §6 G45; STEP-1-PLAN.md §2.4 "Plans and effects" and 4d's
// ruling 3; DESIGN.md §4 Outcomes). The store half (the `effects` table, EffectRepo, schema
// version 2) is test/store/effects.test.ts.
//
// Seam (written by the implementer):
//
//   src/templates/engine.ts   TemplateEngine.resumeEffects(): Promise<void>        (§2.4)
//                             export const EFFECT_MAX_TRIES = 3   (the reviewer's ruling 4; new G-item)
//   src/templates/ports.ts    every effect method of Ports takes the effects row id as its last
//                             parameter, `key: number` (§2.4 "the effect's id is passed to the
//                             port as `key`"): raiseIssue(i, key), pollExternal(task, key),
//                             stopTask(task, why, key), deliverAnswer(task, answer, key),
//                             writeArtifact(task, name, value, key), commitGate(task, key),
//                             snapshotAndReset(root, to, key). The queries (readArtifact, ownsRef)
//                             and chooseType take none. (FakePorts, which declares fewer
//                             parameters, still implements Ports.)
//   src/store/effects.ts      as pinned in test/store/effects.test.ts (store.effects).
//
// Crash simulation: a file-backed store; a port "dies" by closing the store's database and
// throwing, or ('after') by performing the call, closing it and then returning / resolving, so
// nothing the dead engine does afterwards reaches the file. restart() opens the same file with a
// fresh Store, FakePorts and TemplateEngine, as a new fleetd process would. Every file store a
// test opens is closed when the test ends, before its temp directory goes.
//
// Pinned (the plan is silent or loose; the simplest rules that fit §2.4 and G45):
// - In the transaction: every effect op a transaction queues (handle, execute, assign, promote,
//   and follow-up plans alike) is inserted into `effects` in that transaction, state 'pending',
//   in queue order. Columns: `task` = the op's task (null for raise-issue); `root` = that task's
//   pipeline root (snapshot-reset: its `root`; raise-issue: its issue.root, or null). A
//   transaction that throws leaves no rows and issues nothing.
// - Issue: after the commit, in id order; each effect port call gets its row id as `key`. A
//   re-issue (resumeEffects) passes the same key. The task row the port gets is re-read by id at
//   issue time (a row created earlier in the same plan exists; a row changed since is current).
// - `tries` (owner's ruling): how many times the row was issued, the live run plus each resume.
//   It is incremented at issue, durably, before the port is called (outside the event's
//   transaction), so a call a crashed process made counts. add() writes 0. The EffectRepo method
//   that counts an issue is the implementer's (not pinned); only the column's value is.
// - Sync effects: settled 'done' after the port returns, 'failed' (error = the thrown message)
//   when it throws; a failed row is never retried, by that run or by resumeEffects. A process
//   that dies after the port performed the call but before the settle leaves the row pending;
//   resumeEffects re-issues it with the same key (the port dedupes on it, §2.4).
// - Async effects (commit-gate, snapshot-reset): the row is settled 'done' in the same
//   transaction that applies the follow-up plan, so the follow-up's own effect rows and the
//   settle commit together: a crash after that transaction re-issues the follow-up's effects
//   only, never the async effect again. A follow-up that throws rolls back the settle too: the
//   row stays pending (resumeEffects re-issues it) and the event rejects with that error.
// - An async rejection settles the row 'failed' with its error and escalates at fleetd as
//   ruling 3 says (no follow-up), the settle and the escalation (its ladder-open) in one
//   transaction: if that transaction fails the row stays pending, never 'failed' with nobody
//   told. The escalation's accept re-issues the effect as a new row (a new key) and the failed
//   row stays 'failed'. The settle and the escalation commit in one transaction in both
//   directions: a settle that cannot be written leaves no escalation either. An effect whose
//   pipeline is no longer open (closed or cancelled) is settled 'failed' with no escalation.
// - resumeEffects(): issues every row pending when it is called, in id order, whatever the
//   state of its task now (the ports are idempotent and decide, §2.4), and resolves once each has
//   been dealt with (settled, or left pending by a follow-up that threw). It never rejects and
//   never stops at a failure: a row that fails, rejects or whose follow-up throws does not keep
//   the rows after it from being issued. Constructing a TemplateEngine issues nothing.
// - The tries cap (ruling 4: a follow-up that always throws cannot stay pending forever):
//   resumeEffects does not re-issue a pending row whose tries ≥ EFFECT_MAX_TRIES; it settles it
//   'failed' (error: any non-empty text) and escalates at fleetd on its task as ruling 3 does,
//   the two in one transaction (if the escalation cannot be written the row stays pending), and
//   with no escalation when its pipeline is no longer open. A capped row with no task (a
//   raise-issue) is not pinned here.
// - Not tested here (the real ports' own tests): §2.4's port idempotency, e.g. commitGate's
//   Fleet-Task trailer lookup (2c, G44), raiseIssue's dedupe on issue_events.effect (0e),
//   stopTask on an ended attempt and deliverAnswer on a closed question as no-ops (1c, 5a).
//   These tests pin what those rules rest on: one key per effect, stable across redelivery.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { FakePorts } from '../helpers/fake-ports.ts';
import { step, type Harness } from '../helpers/drain.ts';
import { loadConfig } from '../../src/config/load.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import { Store } from '../../src/store/store.ts';
import type { EffectRow } from '../../src/store/effects.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { TaskId } from '../../src/domain.ts';
import { EFFECT_MAX_TRIES, TemplateEngine } from '../../src/templates/engine.ts';
import type { EffectOp, Plan } from '../../src/templates/plan.ts';
import type { IssueSpec } from '../../src/templates/ports.ts';

const PROJECT = 'local/afward/scratch';

type EffectMethod = 'raiseIssue' | 'pollExternal' | 'stopTask' | 'deliverAnswer' | 'writeArtifact' | 'commitGate'
  | 'snapshotAndReset';

/** FakePorts that also records each effect call's trailing `key`, and can fail or die on cue. */
class OutboxPorts extends FakePorts {
  /** Effect calls made while alive, in order, with the key each got. */
  readonly keyed: { method: EffectMethod; key: unknown }[] = [];
  /** Effect calls a dead process still made (recorded, never performed). */
  readonly afterDeath: EffectMethod[] = [];
  /** Called at each live effect call, before it is performed (a test peeks at the store). */
  onCall: ((m: EffectMethod) => void) | undefined;
  readonly #store: Store;
  #dead = false;
  #die: { method: EffectMethod; mode: 'throw' | 'after' } | undefined;
  readonly #fail = new Map<EffectMethod, { msg: string; left: number }>();

  constructor(store: Store) {
    super({ store });
    this.#store = store;
  }

  get dead(): boolean { return this.#dead; }

  /** The next call of `method` kills the process: the db closes, then it throws ('throw'); or
   *  ('after') it performs the call, the db closes, and it returns / resolves. */
  dieOn(method: EffectMethod, mode: 'throw' | 'after' = 'throw'): void {
    this.#die = { method, mode };
  }

  /** The next `times` calls of `method` fail with `msg` (a throw; a rejection for async ones). */
  failOn(method: EffectMethod, msg: string, times = 1): void {
    this.#fail.set(method, { msg, left: times });
  }

  #kill(): void {
    this.#dead = true;
    this.#store.close();
  }

  /** 'go' to perform the call; otherwise the error to throw / reject with. 'after' performs, then kills. */
  #enter(method: EffectMethod, key: unknown): 'go' | 'after' | Error {
    if (this.#dead) {
      this.afterDeath.push(method);
      return new Error('process died (a call from a dead process)');
    }
    this.keyed.push({ method, key });
    this.onCall?.(method);
    if (this.#die?.method === method) {
      const mode = this.#die.mode;
      this.#die = undefined;
      if (mode === 'after') return 'after';
      this.#kill();
      return new Error('process died');
    }
    const f = this.#fail.get(method);
    if (f && f.left > 0) {
      f.left -= 1;
      return new Error(f.msg);
    }
    return 'go';
  }

  #sync(method: EffectMethod, key: unknown, perform: () => void): void {
    const e = this.#enter(method, key);
    if (e instanceof Error) throw e;
    perform();
    if (e === 'after') this.#kill();
  }

  async #async<T>(method: EffectMethod, key: unknown, perform: () => Promise<T>): Promise<T> {
    const e = this.#enter(method, key);
    if (e instanceof Error) throw e;
    const r = await perform();
    if (e === 'after') this.#kill();
    return r;
  }

  override raiseIssue(i: IssueSpec, key?: number): void {
    this.#sync('raiseIssue', key, () => super.raiseIssue(i));
  }
  override pollExternal(task: TaskRow, key?: number): void {
    this.#sync('pollExternal', key, () => super.pollExternal(task));
  }
  override stopTask(task: TaskRow, why: 'cancel' | 'superseded', key?: number): void {
    this.#sync('stopTask', key, () => super.stopTask(task, why));
  }
  override deliverAnswer(task: TaskRow, answer: unknown, key?: number): void {
    this.#sync('deliverAnswer', key, () => super.deliverAnswer(task, answer));
  }
  override writeArtifact(task: TaskRow, name: string, value: unknown, key?: number): void {
    this.#sync('writeArtifact', key, () => super.writeArtifact(task, name, value));
  }
  override commitGate(task: TaskRow, key?: number): Promise<{ commit: string }> {
    return this.#async('commitGate', key, () => super.commitGate(task));
  }
  override snapshotAndReset(root: TaskId, to: 'last_gate' | string, key?: number): Promise<void> {
    return this.#async('snapshotAndReset', key, () => super.snapshotAndReset(root, to));
  }
}

interface FileStores { file: string; opened: Store[] }
interface H extends Harness {
  engine: TemplateEngine; store: Store; ports: OutboxPorts; clock: FakeClock; cfg: FleetConfig; files?: FileStores;
}

function build(store: Store, clock: FakeClock, cfg: FleetConfig, files?: FileStores): H {
  files?.opened.push(store);
  const ports = new OutboxPorts(store);
  const engine = new TemplateEngine({ store, config: () => cfg, ports, clock, steering: () => false });
  return { store, clock, cfg, ports, engine, ...(files !== undefined ? { files } : {}) };
}

/** A fresh engine over an in-memory store, or (file: true) over a file store restart() can reopen. */
function setup(o: { file?: boolean } = {}): H {
  const clock = new FakeClock(T0);
  const cfg = loadConfig(BASIC_CONFIG, loadDeps());
  assert.deepEqual(cfg.errors, [], 'the basic config tree loads cleanly');
  if (!o.file) return build(memoryStore(clock), clock, cfg);
  // Registered before tmpDir()'s own hook: node:test runs a test's `after` hooks in the order
  // they were added, so every store is closed before the directory holding its file is removed.
  const opened: Store[] = [];
  after(() => {
    for (const s of opened) {
      try { s.close(); } catch { /* already closed (a dying port, or restart) */ }
    }
  });
  const file = join(tmpDir(), 'fleet.db');
  return build(Store.open(file, clock), clock, cfg, { file, opened });
}

/** A new fleetd process on the same database file: fresh Store, ports and engine. */
function restart(h: H): H {
  assert.ok(h.files, 'restart needs a file store');
  try { h.store.close(); } catch { /* already closed by a dying port */ }
  return build(Store.open(h.files.file, h.clock), h.clock, h.cfg, h.files);
}

/** Await a promise from a process that died; its outcome is not pinned. */
async function settled(p: Promise<unknown> | (() => unknown)): Promise<void> {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch { /* a dead process's own error */ }
}

/** The error a plan's `{ op: 'state', task: 999_999 }` throws: it names the unknown task. */
const UNKNOWN_TASK = (e: unknown): boolean => e instanceof Error && /999999/.test(e.message);

/** An error whose message matches `re` (a temp trigger's RAISE text), not a TypeError. */
const raised = (re: RegExp) => (e: unknown): boolean => e instanceof Error && !(e instanceof TypeError) && re.test(e.message);

const maxId = (store: Store): number =>
  Number((store.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM effects').get() as { n: number }).n);

/** The effects rows with id > after, in id order. */
function rowsAfter(store: Store, after: number): EffectRow[] {
  const ids = store.db.prepare('SELECT id FROM effects WHERE id > ? ORDER BY id').all(after) as { id: number }[];
  return ids.map(({ id }) => store.effects.get(Number(id)) as EffectRow);
}

const issue = (root: TaskId, text = 'x'): IssueSpec => ({ account: 'owner', kind: 'note', root, title: 'outbox', text });

const nodesOf = (store: Store, root: TaskId): TaskRow[] => store.tasks.byRoot(root).filter((t) => t.id !== root);
function one(store: Store, root: TaskId, node: string): TaskRow {
  const xs = nodesOf(store, root).filter((t) => t.node === node);
  assert.equal(xs.length, 1, `exactly one ${node} in pipeline ${root}`);
  return xs[0] as TaskRow;
}

/** `checked` (draft → check, a judge gate) walked to a running check. */
async function runningCheck(h: H): Promise<{ root: TaskId; check: TaskId; draft: TaskId }> {
  const root = h.engine.assign({ account: 'owner', project: PROJECT, template: 'checked', input: 'the brief', created_by: 'chat' });
  const draft = one(h.store, root, 'draft').id;
  await step(h, draft, { outcome: 'done' });
  const check = one(h.store, root, 'check').id;
  await step(h, check, { hold: true });
  assert.equal(h.store.tasks.get(check)?.state, 'running');
  return { root, check, draft };
}

/** The plan 0b's first bullet names: a state change, raise-issue, commit-gate { then }. */
const issueThenGate = (root: TaskId, check: TaskId): Plan => [
  { op: 'state', task: check, to: 'done', reason: 'gate accept' },
  { op: 'raise-issue', issue: issue(root) },
  { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
];

// ---------------------------------------------------------------------------------------------

describe('effects rows are written in the event\'s transaction', () => {
  it('a plan queuing raise-issue and commit-gate { then } writes two pending rows with its state change; both are there at the first port call', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    let seen: { rows: { op: string; state: string; tries: number }[]; check: string | undefined; inTx: boolean } | undefined;
    h.ports.onCall = (m) => {
      if (m !== 'raiseIssue' || seen) return;
      seen = {
        rows: rowsAfter(h.store, base).map((r) => ({ op: r.op.op, state: r.state, tries: r.tries })),
        check: h.store.tasks.get(check)?.state,
        inTx: h.store.db.isTransaction,
      };
    };
    await h.engine.execute(issueThenGate(root, check));
    assert.ok(seen, 'raiseIssue was called');
    assert.deepEqual(seen.rows, [
      { op: 'raise-issue', state: 'pending', tries: 1 },
      { op: 'commit-gate', state: 'pending', tries: 0 },
    ], 'tries is counted before the port call');
    assert.equal(seen.check, 'done', 'the state change committed with the rows');
    assert.equal(seen.inTx, false, 'issued after the commit');

    const [ri, cg] = rowsAfter(h.store, base);
    assert.ok(ri && cg);
    assert.equal(ri.state, 'done');
    assert.equal(cg.state, 'done', 'settled once its follow-up applied');
    assert.deepEqual([ri.tries, cg.tries], [1, 1], 'each issued once');
    assert.deepEqual(h.ports.keyed.slice(-2), [{ method: 'raiseIssue', key: ri.id }, { method: 'commitGate', key: cg.id }]);
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, `gate-1-${check}`);
    assert.equal(h.store.pipelines.get(root)?.state, 'closed', 'the follow-up walked on');
    for (const r of rowsAfter(h.store, base)) assert.notEqual(r.state, 'pending', `row ${r.id} (${r.op.op}) settled`);
  });

  it('a transaction that throws after queuing effects leaves no rows and issues nothing', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    const calls = h.ports.keyed.length;
    await assert.rejects(h.engine.execute([...issueThenGate(root, check), { op: 'state', task: 999_999, to: 'done' }]),
      UNKNOWN_TASK);
    assert.deepEqual(rowsAfter(h.store, base), []);
    assert.equal(h.ports.keyed.length, calls);
    assert.equal(h.store.tasks.get(check)?.state, 'running', 'rolled back');
  });

  it('an effects row that cannot be inserted rolls back the event\'s state change: the rows are written in its transaction, not at issue', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    const calls = h.ports.keyed.length;
    h.store.db.exec("CREATE TEMP TRIGGER block_effect_rows BEFORE INSERT ON effects BEGIN SELECT RAISE(ABORT, 'effect rows blocked'); END;");
    await assert.rejects(h.engine.execute(issueThenGate(root, check)), raised(/effect rows blocked/));
    assert.equal(h.store.tasks.get(check)?.state, 'running', 'the state change rolled back with the rows');
    assert.equal(h.ports.keyed.length, calls, 'nothing issued');
    assert.deepEqual(rowsAfter(h.store, base), []);
    h.store.db.exec('DROP TRIGGER block_effect_rows');

    // The positive counterpart: the same plan with the trigger gone commits, writes and issues.
    await h.engine.execute(issueThenGate(root, check));
    assert.equal(h.store.tasks.get(check)?.state, 'done');
    assert.deepEqual(rowsAfter(h.store, base).slice(0, 2).map((r) => [r.op.op, r.state]), [['raise-issue', 'done'], ['commit-gate', 'done']]);
    assert.deepEqual(h.ports.keyed.slice(calls).map((c) => c.method), ['raiseIssue', 'commitGate']);
  });

  it('every effect op gets a row, its task and root, and its row id as the port\'s key, in queue order', async () => {
    const h = setup();
    const { root, check, draft } = await runningCheck(h);
    const base = maxId(h.store);
    const calls = h.ports.keyed.length;
    await h.engine.execute([
      { op: 'raise-issue', issue: issue(root) },
      { op: 'poll-external', task: check },
      { op: 'stop', task: check, why: 'cancel' },
      { op: 'write-artifact', task: draft, name: 'draft', value: 'v2' },
      { op: 'deliver-answer', task: check, answer: 'yes' },
      { op: 'snapshot-reset', task: check, root, to: 'last_gate', then: [] },
      { op: 'commit-gate', task: check, then: [] },
    ]);
    const rows = rowsAfter(h.store, base).slice(0, 7);
    assert.deepEqual(rows.map((r) => [r.op.op, r.task, r.root]), [
      ['raise-issue', null, root],
      ['poll-external', check, root],
      ['stop', check, root],
      ['write-artifact', draft, root],
      ['deliver-answer', check, root],
      ['snapshot-reset', check, root],
      ['commit-gate', check, root],
    ]);
    assert.deepEqual(h.ports.keyed.slice(calls), [
      'raiseIssue', 'pollExternal', 'stopTask', 'writeArtifact', 'deliverAnswer', 'snapshotAndReset', 'commitGate',
    ].map((method, i) => ({ method, key: rows[i]?.id })));
    for (const r of rows) {
      assert.equal(r.state, 'done', `${r.op.op} settled done`);
      assert.equal(r.error, null);
      assert.equal(r.settled_at, T0);
    }
    assert.equal(h.ports.artifact(draft, 'draft'), 'v2');
  });

  it('a raise-issue without a root has a null root', async () => {
    const h = setup();
    await runningCheck(h);
    const base = maxId(h.store);
    await h.engine.execute([{ op: 'raise-issue', issue: { account: 'owner', kind: 'note', title: 't', text: 'x' } }]);
    const [r] = rowsAfter(h.store, base);
    assert.ok(r);
    assert.equal(r.task, null);
    assert.equal(r.root, null);
  });

  it('assign (a synchronous path) writes the pipeline input through the outbox too', () => {
    const h = setup();
    const root = h.engine.assign({ account: 'owner', project: PROJECT, template: 'linear', input: 'the brief', created_by: 'chat' });
    const [r] = rowsAfter(h.store, 0);
    assert.ok(r, 'a row for the input artifact');
    assert.deepEqual(r.op, { op: 'write-artifact', task: root, name: 'brief', value: 'the brief' });
    assert.equal(r.task, root);
    assert.equal(r.root, root);
    assert.equal(r.state, 'done');
    assert.deepEqual(h.ports.keyed, [{ method: 'writeArtifact', key: r.id }]);
  });

  it('promote (a synchronous path) writes an entered node\'s effect through the outbox: an external check\'s poll', () => {
    const h = setup();
    const root = h.engine.assign({ account: 'owner', project: PROJECT, template: 'qa-like', input: 'run 1', created_by: 'chat' });
    const ci = one(h.store, root, 'ci');
    const base = maxId(h.store);
    const calls = h.ports.keyed.length;
    h.engine.promote();
    assert.equal(h.store.tasks.get(ci.id)?.state, 'running', 'entered');
    const rows = rowsAfter(h.store, base);
    assert.deepEqual(rows.map((r) => [r.op, r.task, r.root, r.state, r.tries]),
      [[{ op: 'poll-external', task: ci.id }, ci.id, root, 'done', 1]]);
    assert.deepEqual(h.ports.keyed.slice(calls), [{ method: 'pollExternal', key: rows[0]?.id }]);
    assertAfterCommit(h);
  });

  it('the task row is re-read by id at issue: a node created earlier in the same plan is passed as it is after the commit', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    await h.engine.execute([
      { op: 'state', task: check, to: 'done' },
      { op: 'create-node', root, node: 'draft', deps: [check], write: [{ name: 'draft', value: 'revised' }] },
    ]);
    const drafts = nodesOf(h.store, root).filter((t) => t.node === 'draft');
    const d2 = drafts[drafts.length - 1] as TaskRow;
    const [call] = h.ports.of('writeArtifact').slice(-1);
    assert.ok(call);
    const passed = call.args[0] as TaskRow;
    assert.equal(passed.id, d2.id);
    assert.deepEqual(passed, h.store.tasks.get(d2.id), 'the row as committed');
    assert.equal(h.ports.artifact(d2.id, 'draft'), 'revised');
  });
});

describe('effects that fail', () => {
  it('a sync effect that throws is failed with its error and not retried; later effects are still issued', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.ports.failOn('pollExternal', 'the forge is down');
    await settled(h.engine.execute([{ op: 'poll-external', task: check }, { op: 'raise-issue', issue: issue(root) }]));
    const [poll, ri] = rowsAfter(h.store, base);
    assert.ok(poll && ri);
    assert.equal(poll.state, 'failed');
    assert.match(String(poll.error), /the forge is down/);
    assert.notEqual(poll.settled_at, null);
    assert.equal(ri.state, 'done', 'the next effect is issued');
    assert.equal(h.ports.keyed.filter((c) => c.method === 'pollExternal').length, 1);
    assert.equal(poll.tries, 1);

    await h.engine.resumeEffects();
    assert.equal(h.ports.keyed.filter((c) => c.method === 'pollExternal').length, 1, 'not retried by resumeEffects');
    assert.equal(h.store.effects.get(poll.id)?.state, 'failed');
    assert.equal(h.store.effects.get(poll.id)?.tries, 1, 'tries unchanged: not issued again');
  });

  it('an async effect that rejects is failed, escalates at fleetd (ruling 3) and runs no follow-up; the accept re-issues it as a new row', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.ports.failOn('commitGate', 'git refused');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]));
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.equal(cg.op.op, 'commit-gate');
    assert.equal(cg.state, 'failed');
    assert.match(String(cg.error), /git refused/);
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null, 'no follow-up');
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
    const open = h.store.escalations.open().filter((e) => e.task === check);
    assert.equal(open.length, 1, 'an escalation on the task the effect was issued for');
    assert.match(JSON.stringify(open[0]?.trigger), /commit/);

    const esc = one(h.store, root, '@escalation');
    await step(h, esc.id, { decision: 'accept' });
    const gates = h.ports.keyed.filter((c) => c.method === 'commitGate');
    assert.equal(gates.length, 2, 're-issued once');
    assert.equal(gates[0]?.key, cg.id);
    assert.notEqual(gates[1]?.key, cg.id, 'the re-issue is a new row');
    const again = h.store.effects.get(Number(gates[1]?.key));
    assert.equal(again?.op.op, 'commit-gate');
    assert.equal(again?.state, 'done');
    assert.equal(h.store.effects.get(cg.id)?.state, 'failed', 'the failed row stays failed');
    assert.match(String(h.store.pipelines.get(root)?.last_gate_commit), new RegExp(`-${check}$`));
  });

  it('an async rejection\'s settle and escalation commit together: when the escalation cannot be written the row stays pending, not failed', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.store.db.exec("CREATE TEMP TRIGGER block_escalations BEFORE INSERT ON escalations BEGIN SELECT RAISE(ABORT, 'escalations blocked'); END;");
    h.ports.failOn('commitGate', 'git refused');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]));
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.equal(cg.op.op, 'commit-gate');
    assert.deepEqual(h.ports.keyed.at(-1), { method: 'commitGate', key: cg.id }, 'the commit was issued and rejected');
    assert.equal(cg.state, 'pending', 'the failed settle rolled back with its escalation');
    assert.equal(cg.error, null);
    assert.deepEqual(h.store.escalations.open().filter((e) => e.task === check), []);
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null);
  });

  it('the mirror: when the failed settle cannot be written, no escalation is left behind and the row stays pending', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.store.db.exec(`CREATE TEMP TRIGGER block_failed_settle BEFORE UPDATE ON effects FOR EACH ROW
      WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'failed settle blocked'); END;`);
    h.ports.failOn('commitGate', 'git refused');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]));
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.equal(cg.op.op, 'commit-gate');
    assert.deepEqual(h.ports.keyed.at(-1), { method: 'commitGate', key: cg.id }, 'the commit was issued and rejected');
    assert.equal(cg.state, 'pending', 'never failed');
    assert.equal(cg.error, null);
    assert.deepEqual(h.store.escalations.open(), [], 'the escalation rolled back with the settle');
    assert.deepEqual(nodesOf(h.store, root).filter((t) => t.node === '@escalation'), []);
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null);
  });

  it('an async rejection for a pipeline no longer open is settled failed with no escalation', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.ports.onCall = (m) => {
      if (m === 'commitGate') h.store.pipelines.close(root, 'cancelled'); // cancelled while the commit was in flight
    };
    h.ports.failOn('commitGate', 'git refused');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]));
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.deepEqual(h.ports.keyed.at(-1), { method: 'commitGate', key: cg.id });
    assert.equal(cg.state, 'failed');
    assert.match(String(cg.error), /git refused/);
    assert.deepEqual(h.store.escalations.open(), []);
    assert.deepEqual(nodesOf(h.store, root).filter((t) => t.node === '@escalation'), []);
    assert.equal(h.store.pipelines.get(root)?.state, 'cancelled');
  });

  it('the async \'done\' settle commits in the follow-up\'s transaction: when it cannot be written the follow-up rolls back and the row stays pending', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.store.db.exec(`CREATE TEMP TRIGGER block_done_settle BEFORE UPDATE ON effects FOR EACH ROW
      WHEN NEW.state = 'done' BEGIN SELECT RAISE(ABORT, 'done settle blocked'); END;`);
    await assert.rejects(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]), raised(/done settle blocked/), 'the follow-up\'s transaction threw: the event rejects with its error');
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.equal(cg.op.op, 'commit-gate');
    assert.deepEqual(h.ports.keyed.at(-1), { method: 'commitGate', key: cg.id }, 'the commit was issued and resolved');
    assert.equal(cg.state, 'pending', 'never settled');
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null, 'set-last-gate rolled back with the settle');
    assert.equal(h.store.pipelines.get(root)?.state, 'open', 'the walk rolled back with the settle');
    h.store.db.exec('DROP TRIGGER block_done_settle');

    // The positive counterpart: with the trigger gone the pending row is re-issued and settles with its follow-up.
    await h.engine.resumeEffects();
    assert.deepEqual(h.ports.keyed.at(-1), { method: 'commitGate', key: cg.id });
    assert.equal(h.store.effects.get(cg.id)?.state, 'done');
    assert.equal(h.store.effects.get(cg.id)?.tries, 2);
    // The fake numbers commits over its life: the live call was gate-1, the re-issue is gate-2.
    assert.equal(h.ports.of('commitGate').length, 2, 're-issued once');
    assert.match(String(h.store.pipelines.get(root)?.last_gate_commit), new RegExp(`-${check}$`));
    assert.equal(h.store.pipelines.get(root)?.state, 'closed');
  });

  it('an async effect whose follow-up throws: the settle rolls back with it, the row stays pending and the event rejects', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    await assert.rejects(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }, { op: 'state', task: 999_999, to: 'done' }] },
    ]), UNKNOWN_TASK);
    assert.equal(h.ports.of('commitGate').length, 1, 'the commit was made');
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.equal(cg.op.op, 'commit-gate');
    assert.equal(cg.state, 'pending', 'not settled: its follow-up never committed');
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null, 'set-last-gate rolled back');
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
    assert.deepEqual(h.store.effects.pending().map((r) => r.id), [cg.id], 'resumeEffects would re-issue it');
  });
});

describe('a crash and resumeEffects()', () => {
  it('the process dies at the first effect: both rows stay pending and the states committed; a fresh engine re-issues them in id order, once, with the same keys, and the follow-up runs', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    const before = h.ports.keyed.length;
    h.ports.dieOn('raiseIssue');
    await settled(h.engine.execute(issueThenGate(root, check)));
    assert.ok(h.ports.dead);
    const firstKey = h.ports.keyed.at(-1);
    assert.equal(firstKey?.method, 'raiseIssue');
    // A dead process may still call commitGate (afterDeath: recorded, never performed); not pinned.
    assert.deepEqual(h.ports.keyed.slice(before).map((c) => c.method), ['raiseIssue'], 'no commit before the crash');

    const h2 = restart(h);
    assert.equal(h2.store.tasks.get(check)?.state, 'done', 'the event\'s transaction committed');
    const pending = rowsAfter(h2.store, base);
    assert.deepEqual(pending.map((r) => [r.op.op, r.state]), [['raise-issue', 'pending'], ['commit-gate', 'pending']]);
    assert.deepEqual(h2.store.effects.pending().map((r) => r.id), pending.map((r) => r.id));
    assert.equal(firstKey?.key, pending[0]?.id, 'the dead process issued it with its row id');
    assert.deepEqual(pending.map((r) => r.tries), [1, 0], 'tries: the dead process\'s issue counted, before its port call');
    assert.deepEqual(h2.ports.keyed, [], 'constructing an engine issues nothing');

    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [
      { method: 'raiseIssue', key: pending[0]?.id },
      { method: 'commitGate', key: pending[1]?.id },
    ]);
    assert.deepEqual(h2.ports.issues(), [issue(root)]);
    assert.deepEqual((h2.ports.of('commitGate')[0]?.args[0] as TaskRow).id, check);
    assert.equal(h2.store.pipelines.get(root)?.last_gate_commit, `gate-1-${check}`, 'set-last-gate ran');
    assert.equal(h2.store.pipelines.get(root)?.state, 'closed', 'the walk ran');
    assert.deepEqual(rowsAfter(h2.store, base).slice(0, 2).map((r) => r.state), ['done', 'done']);
    assert.deepEqual(rowsAfter(h2.store, base).slice(0, 2).map((r) => r.tries), [2, 1],
      'tries: raise-issue issued by the live run and the resume, commit-gate by the resume only');
    assert.deepEqual(h2.store.effects.pending(), []);
    assertAfterCommit(h2);

    const n = h2.ports.keyed.length;
    await h2.engine.resumeEffects();
    assert.equal(h2.ports.keyed.length, n, 'a second resumeEffects issues nothing');
    assert.deepEqual(rowsAfter(h2.store, base).slice(0, 2).map((r) => r.tries), [2, 1], 'unchanged');
  });

  it('a sync effect performed, then a crash before its settle: the row stays pending and is re-issued with the same key', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.ports.dieOn('raiseIssue', 'after');
    await settled(h.engine.execute([{ op: 'state', task: check, to: 'done' }, { op: 'raise-issue', issue: issue(root) }]));
    assert.ok(h.ports.dead);
    assert.deepEqual(h.ports.issues(), [issue(root)], 'the dead process performed the call');
    const first = h.ports.keyed.at(-1);
    assert.equal(first?.method, 'raiseIssue');

    const h2 = restart(h);
    const [r] = rowsAfter(h2.store, base);
    assert.ok(r);
    assert.equal(r.op.op, 'raise-issue');
    assert.equal(r.state, 'pending', 'the settle died with the process');
    assert.equal(first?.key, r.id);

    await h2.engine.resumeEffects();
    // The fake performs it again; the real issues port dedupes on this key (0e).
    assert.deepEqual(h2.ports.keyed, [{ method: 'raiseIssue', key: r.id }], 're-issued with the dead process\'s key');
    assert.equal(h2.store.effects.get(r.id)?.state, 'done');
    assert.equal(h2.store.effects.get(r.id)?.tries, 2);
  });

  it('a crash after commitGate resolved but before its follow-up committed: re-issued with the same key, then the follow-up runs', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    h.ports.dieOn('commitGate', 'after');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]));
    const key = h.ports.keyed.at(-1);
    assert.equal(key?.method, 'commitGate');

    const h2 = restart(h);
    const [cg] = rowsAfter(h2.store, base);
    assert.ok(cg);
    assert.equal(cg.state, 'pending');
    assert.equal(cg.tries, 1, 'the dead process\'s issue counted');
    assert.equal(key?.key, cg.id);
    assert.equal(h2.store.pipelines.get(root)?.last_gate_commit, null, 'the follow-up was lost with the process');
    assert.equal(h2.store.pipelines.get(root)?.state, 'open');

    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [{ method: 'commitGate', key: cg.id }]);
    assert.equal(h2.store.pipelines.get(root)?.last_gate_commit, `gate-1-${check}`);
    assert.equal(h2.store.pipelines.get(root)?.state, 'closed');
    assert.equal(h2.store.effects.get(cg.id)?.state, 'done');
    assert.equal(h2.store.effects.get(cg.id)?.tries, 2, 'the live run and the resume');
  });

  it('a crash after the follow-up committed: only the follow-up\'s own effect is re-issued, never the async effect', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    let atDeath: { op: string; state: string }[] | undefined;
    h.ports.onCall = (m) => {
      if (m === 'raiseIssue') atDeath = rowsAfter(h.store, base).map((r) => ({ op: r.op.op, state: r.state }));
    };
    h.ports.dieOn('raiseIssue');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'raise-issue', issue: issue(root, 'gate committed') }, { op: 'advance', from: check }] },
    ]));
    assert.deepEqual(atDeath?.slice(0, 2), [{ op: 'commit-gate', state: 'done' }, { op: 'raise-issue', state: 'pending' }],
      'the commit-gate row settled with its follow-up, whose effect row is pending');

    const h2 = restart(h);
    const [cg, ri] = rowsAfter(h2.store, base);
    assert.ok(cg && ri);
    assert.equal(cg.state, 'done');
    assert.equal(ri.state, 'pending');
    assert.equal(h2.store.pipelines.get(root)?.last_gate_commit, `gate-1-${check}`);

    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [{ method: 'raiseIssue', key: ri.id }]);
    assert.deepEqual(h2.ports.issues(), [issue(root, 'gate committed')]);
    assert.equal(h2.store.pipelines.get(root)?.last_gate_commit, `gate-1-${check}`, 'unchanged: no second commit');
    assert.equal(h2.store.effects.get(ri.id)?.state, 'done');
  });

  it('on redelivery the task row is re-read by id: a node created in the crashed plan, as it is now', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    h.ports.dieOn('writeArtifact');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done' },
      { op: 'create-node', root, node: 'draft', deps: [check], write: [{ name: 'draft', value: 'revised' }] },
    ]));

    const h2 = restart(h);
    const drafts = nodesOf(h2.store, root).filter((t) => t.node === 'draft');
    assert.equal(drafts.length, 2, 'the create-node committed');
    const d2 = drafts[1] as TaskRow;
    h2.store.tasks.update(d2.id, { notes: { touched: 'after the crash' } });

    await h2.engine.resumeEffects();
    const [call] = h2.ports.of('writeArtifact');
    assert.ok(call);
    const passed = call.args[0] as TaskRow;
    assert.equal(passed.id, d2.id);
    assert.deepEqual(passed.notes, { touched: 'after the crash' }, 'the current row, not the one captured in the transaction');
    assert.equal(h2.ports.artifact(d2.id, 'draft'), 'revised');
  });

  it('a pipeline input lost to a crash in assign is written by resumeEffects', async () => {
    const h = setup({ file: true });
    h.ports.dieOn('writeArtifact');
    await settled(() => h.engine.assign({ account: 'owner', project: PROJECT, template: 'linear', input: 'the brief', created_by: 'chat' }));
    assert.ok(h.ports.dead);

    const h2 = restart(h);
    const roots = h2.store.db.prepare('SELECT root FROM pipelines').all() as { root: number }[];
    assert.equal(roots.length, 1, 'assign\'s transaction committed');
    const root = Number(roots[0]?.root);
    const [r] = h2.store.effects.pending();
    assert.ok(r);
    assert.deepEqual(r.op, { op: 'write-artifact', task: root, name: 'brief', value: 'the brief' });

    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [{ method: 'writeArtifact', key: r.id }]);
    assert.equal(h2.ports.artifact(root, 'brief'), 'the brief');
    assert.equal(h2.store.effects.get(r.id)?.state, 'done');
  });

  it('a pending effect is re-issued whatever its task\'s state now (the port decides): a stop for a task since cancelled', async () => {
    const h = setup({ file: true });
    const { check } = await runningCheck(h);
    h.ports.dieOn('stopTask');
    await settled(h.engine.execute([{ op: 'state', task: check, to: 'cancelled', reason: 'cancel' }, { op: 'stop', task: check, why: 'cancel' }]));
    const key = h.ports.keyed.at(-1)?.key;

    const h2 = restart(h);
    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.stopped(), [{ task: check, why: 'cancel' }]);
    assert.deepEqual(h2.ports.keyed, [{ method: 'stopTask', key }], 'the same key as the dead process\'s call');
    assert.equal((h2.ports.of('stopTask')[0]?.args[0] as TaskRow).state, 'cancelled');
  });

  it('pending rows are issued in id order whatever their kinds', async () => {
    const h = setup({ file: true });
    const { root, check, draft } = await runningCheck(h);
    const h2 = restart(h);
    const ids = [
      h2.store.effects.add({ op: 'poll-external', task: check }, check, root),
      h2.store.effects.add({ op: 'raise-issue', issue: issue(root) }, undefined, root),
      h2.store.effects.add({ op: 'write-artifact', task: draft, name: 'draft', value: 'w' }, draft, root),
      h2.store.effects.add({ op: 'deliver-answer', task: check, answer: 42 }, check, root),
    ];
    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [
      { method: 'pollExternal', key: ids[0] }, { method: 'raiseIssue', key: ids[1] },
      { method: 'writeArtifact', key: ids[2] }, { method: 'deliverAnswer', key: ids[3] },
    ]);
    assert.deepEqual(h2.store.effects.pending(), []);
  });

  it('resumeEffects with nothing pending resolves and issues nothing', async () => {
    const h = setup();
    await h.engine.resumeEffects();
    assert.deepEqual(h.ports.calls, []);
  });

  it('a re-issued sync effect that throws is failed and not retried by a second resumeEffects', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    h.ports.dieOn('raiseIssue');
    await settled(h.engine.execute([{ op: 'state', task: check, to: 'done' }, { op: 'raise-issue', issue: issue(root) }]));

    const h2 = restart(h);
    const [r] = h2.store.effects.pending();
    assert.ok(r);
    h2.ports.failOn('raiseIssue', 'issue port down');
    await h2.engine.resumeEffects();
    assert.equal(h2.store.effects.get(r.id)?.state, 'failed');
    assert.match(String(h2.store.effects.get(r.id)?.error), /issue port down/);
    assert.equal(h2.store.effects.get(r.id)?.tries, 2, 'the dead process\'s issue and the resume');
    await h2.engine.resumeEffects();
    assert.equal(h2.ports.keyed.length, 1, 'not retried');
    assert.equal(h2.store.effects.get(r.id)?.tries, 2, 'tries unchanged');
  });

  it('a re-issued async effect that rejects is failed and escalates at fleetd; no follow-up', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    h.ports.dieOn('commitGate');
    await settled(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] },
    ]));

    const h2 = restart(h);
    const [r] = h2.store.effects.pending();
    assert.ok(r);
    assert.equal(r.op.op, 'commit-gate');
    assert.deepEqual(h2.store.escalations.open().filter((e) => e.task === check), [], 'the dead process escalated nothing');
    h2.ports.failOn('commitGate', 'git refused');
    await h2.engine.resumeEffects();
    assert.equal(h2.store.effects.get(r.id)?.state, 'failed');
    assert.match(String(h2.store.effects.get(r.id)?.error), /git refused/);
    assert.equal(h2.store.effects.get(r.id)?.tries, 2, 'the dead process\'s issue and the resume');
    const open = h2.store.escalations.open().filter((e) => e.task === check);
    assert.equal(open.length, 1);
    assert.match(JSON.stringify(open[0]?.trigger), /commit/);
    assert.equal(h2.store.pipelines.get(root)?.last_gate_commit, null);
    assert.equal(h2.store.pipelines.get(root)?.state, 'open');

    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [{ method: 'commitGate', key: r.id }], 'not retried by a second resume');
    assert.equal(h2.store.effects.get(r.id)?.tries, 2, 'tries unchanged');
    assert.equal(h2.store.escalations.open().filter((e) => e.task === check).length, 1, 'no second escalation');
  });

  it('a failure does not stop resumeEffects: it resolves (never rejects), the failed row is failed and the next row is issued and done', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    const h2 = restart(h);
    const first = h2.store.effects.add({ op: 'poll-external', task: check }, check, root);
    const second = h2.store.effects.add({ op: 'raise-issue', issue: issue(root) }, undefined, root);
    h2.ports.failOn('pollExternal', 'the forge is down');
    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [{ method: 'pollExternal', key: first }, { method: 'raiseIssue', key: second }]);
    assert.equal(h2.store.effects.get(first)?.state, 'failed');
    assert.match(String(h2.store.effects.get(first)?.error), /the forge is down/);
    assert.equal(h2.store.effects.get(second)?.state, 'done');
    assert.deepEqual(h2.ports.issues(), [issue(root)]);
    assert.deepEqual(h2.store.effects.pending(), []);
  });

  it('an async follow-up that throws does not stop resumeEffects: it resolves, that row stays pending and the next row is issued and done', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const first = h.store.effects.add({ op: 'commit-gate', task: check, then: [{ op: 'state', task: 999_999, to: 'done' }] }, check, root);
    const second = h.store.effects.add({ op: 'raise-issue', issue: issue(root) }, undefined, root);
    const calls = h.ports.keyed.length;
    await h.engine.resumeEffects();
    assert.deepEqual(h.ports.keyed.slice(calls), [{ method: 'commitGate', key: first }, { method: 'raiseIssue', key: second }]);
    assert.equal(h.store.effects.get(first)?.state, 'pending', 'its follow-up threw: not settled');
    assert.equal(h.store.effects.get(first)?.tries, 1);
    assert.equal(h.store.effects.get(second)?.state, 'done');
    assert.deepEqual(h.ports.issues(), [issue(root)]);
    assert.deepEqual(h.store.effects.pending().map((r) => r.id), [first]);
  });
});

describe('the tries cap (EFFECT_MAX_TRIES)', () => {
  const setTries = (store: Store, id: number, n: number): void => {
    store.db.prepare('UPDATE effects SET tries = ? WHERE id = ?').run(n, id);
  };
  const gate = (check: TaskId): EffectOp => ({ op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }] });

  it('is 3', () => {
    assert.equal(EFFECT_MAX_TRIES, 3);
  });

  it('a follow-up that always throws: re-issued by each resume until tries reaches the cap, then settled failed and escalated, never issued again', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const base = maxId(h.store);
    await assert.rejects(h.engine.execute([
      { op: 'state', task: check, to: 'done', reason: 'gate accept' },
      { op: 'commit-gate', task: check, then: [{ op: 'advance', from: check }, { op: 'state', task: 999_999, to: 'done' }] },
    ]), UNKNOWN_TASK);
    const [cg] = rowsAfter(h.store, base);
    assert.ok(cg);
    assert.equal(cg.tries, 1);
    const gates = (): number => h.ports.keyed.filter((c) => c.method === 'commitGate').length;

    for (let n = 2; n <= EFFECT_MAX_TRIES; n++) {
      await h.engine.resumeEffects(); // the follow-up throws again: resumeEffects still resolves
      assert.equal(gates(), n, `issued again by resume ${n - 1}`);
      assert.equal(h.store.effects.get(cg.id)?.state, 'pending');
      assert.equal(h.store.effects.get(cg.id)?.tries, n);
    }
    assert.deepEqual(h.store.escalations.open().filter((e) => e.task === check), [], 'nothing escalated below the cap');

    await h.engine.resumeEffects();
    assert.equal(gates(), EFFECT_MAX_TRIES, 'not issued at the cap');
    const capped = h.store.effects.get(cg.id);
    assert.equal(capped?.state, 'failed');
    assert.ok(typeof capped?.error === 'string' && capped.error.length > 0, 'an error says why');
    assert.equal(capped?.tries, EFFECT_MAX_TRIES, 'not counted: not issued');
    assert.equal(h.store.escalations.open().filter((e) => e.task === check).length, 1, 'escalated at fleetd on its task');
    assert.equal(h.store.pipelines.get(root)?.last_gate_commit, null, 'no follow-up');
    assert.equal(h.store.pipelines.get(root)?.state, 'open');

    await h.engine.resumeEffects();
    assert.equal(gates(), EFFECT_MAX_TRIES);
    assert.equal(h.store.escalations.open().filter((e) => e.task === check).length, 1, 'escalated once');
  });

  it('at resume, a row at the cap is settled failed and escalated without being issued; a row below it is issued as usual', async () => {
    const h = setup({ file: true });
    const { root, check } = await runningCheck(h);
    const h2 = restart(h);
    const atCap = h2.store.effects.add(gate(check), check, root);
    const below = h2.store.effects.add({ op: 'poll-external', task: check }, check, root);
    setTries(h2.store, atCap, EFFECT_MAX_TRIES);
    setTries(h2.store, below, EFFECT_MAX_TRIES - 1);
    await h2.engine.resumeEffects();
    assert.deepEqual(h2.ports.keyed, [{ method: 'pollExternal', key: below }]);
    assert.equal(h2.store.effects.get(atCap)?.state, 'failed');
    assert.equal(h2.store.effects.get(atCap)?.tries, EFFECT_MAX_TRIES);
    const open = h2.store.escalations.open().filter((e) => e.task === check);
    assert.equal(open.length, 1);
    assert.match(JSON.stringify(open[0]?.trigger), /commit/);
    assert.equal(h2.store.effects.get(below)?.state, 'done');
    assert.equal(h2.store.effects.get(below)?.tries, EFFECT_MAX_TRIES);
  });

  it('the capped settle and its escalation commit together: when the escalation cannot be written the row stays pending', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const id = h.store.effects.add(gate(check), check, root);
    setTries(h.store, id, EFFECT_MAX_TRIES);
    h.store.db.exec("CREATE TEMP TRIGGER block_escalations BEFORE INSERT ON escalations BEGIN SELECT RAISE(ABORT, 'escalations blocked'); END;");
    const calls = h.ports.keyed.length;
    await h.engine.resumeEffects();
    assert.equal(h.ports.keyed.length, calls, 'not issued');
    assert.equal(h.store.effects.get(id)?.state, 'pending');
    assert.equal(h.store.effects.get(id)?.error, null);
    assert.deepEqual(h.store.escalations.open().filter((e) => e.task === check), []);
  });

  it('the mirror: when the capped failed settle cannot be written, no escalation is left behind and the row stays pending', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const id = h.store.effects.add(gate(check), check, root);
    setTries(h.store, id, EFFECT_MAX_TRIES);
    h.store.db.exec(`CREATE TEMP TRIGGER block_failed_settle BEFORE UPDATE ON effects FOR EACH ROW
      WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'failed settle blocked'); END;`);
    const calls = h.ports.keyed.length;
    await h.engine.resumeEffects();
    assert.equal(h.ports.keyed.length, calls, 'not issued');
    assert.equal(h.store.effects.get(id)?.state, 'pending', 'never failed');
    assert.equal(h.store.effects.get(id)?.error, null);
    assert.deepEqual(h.store.escalations.open(), [], 'the escalation rolled back with the settle');
    assert.deepEqual(nodesOf(h.store, root).filter((t) => t.node === '@escalation'), []);
    assert.equal(h.store.pipelines.get(root)?.state, 'open');
    h.store.db.exec('DROP TRIGGER block_failed_settle');

    // The positive counterpart: with the trigger gone the next resume settles and escalates it.
    await h.engine.resumeEffects();
    assert.equal(h.ports.keyed.length, calls, 'still not issued');
    assert.equal(h.store.effects.get(id)?.state, 'failed');
    assert.equal(h.store.escalations.open().filter((e) => e.task === check).length, 1);
  });

  it('a capped row whose pipeline is no longer open is settled failed with no escalation', async () => {
    const h = setup();
    const { root, check } = await runningCheck(h);
    const id = h.store.effects.add(gate(check), check, root);
    setTries(h.store, id, EFFECT_MAX_TRIES);
    h.store.pipelines.close(root, 'cancelled');
    const calls = h.ports.keyed.length;
    await h.engine.resumeEffects();
    assert.equal(h.ports.keyed.length, calls, 'not issued');
    assert.equal(h.store.effects.get(id)?.state, 'failed');
    assert.deepEqual(h.store.escalations.open(), []);
    assert.deepEqual(nodesOf(h.store, root).filter((t) => t.node === '@escalation'), []);
  });
});

/** Every effect a live port saw was issued outside a transaction. */
function assertAfterCommit(h: H): void {
  for (const c of h.ports.effects()) assert.equal(c.inTx, false, `${String(c.method)} was called inside a transaction`);
}
