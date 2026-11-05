// Shared rig for sub-item 1c's unit tests (test/esa/backend.test.ts, test/esa/backend-endings.test.ts). Not a
// test file (the runner's glob is `*.test.ts`). The seam and the rules are in the header of backend.test.ts.
//
// What is real and what is fake:
//   - real: the store, the TemplateEngine (test/templates/harness-4d.ts `setup`, FakePorts, the basic config
//     tree), the PolicyGate (wrapped by SpyGate, which records each check and recordResult and delegates), the
//     citation validator over an fs TreeView of the rig's worktree at rev `rev1`, the LeasePool.
//   - fake: ESA's Engine (FakeEsaEngine below: delegate, hold, release, stop, reply, cancel, sharedLease, and the
//     `job` / `event` emitters, driven by the test), the RouterMonitor (records reportJobError).
//   - the engine's `handle` is wrapped so every event it is given (by the backend or by the gate) is recorded in
//     `handled`, then passed on to the real engine.
//
// launchTests(r): a card walked to its `tests` node (test-writer, profile flash) held running with a running
// attempts row (the harness's claim wrapper writes it), then `backend.launch` of that attempt. `handled` is
// cleared just before the launch, so it holds only what follows.
//
// FakeEsaEngine's drivers mirror ESA's own order (pi's agent loop: tool_execution_start, then the
// beforeToolCall hook, then tool_execution_end): `call` fires `tool_call`, then awaits the delegated
// onToolCall; `result` fires `tool_result`. Every `at` is a distinct ISO time, one ms apart.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DelegateResponse, DelegateSpec, Engine, JobEvent, JobSnapshot, JobState, PassThroughResult, PendingQuestion,
  PolicyVerdict, ReplyResponse, StopResponse,
} from 'external-subagents/core';
import { EsaBackend } from '../../src/esa/backend.ts';
import type { AttemptHandle, LaunchSpec, WorkerEvent } from '../../src/backends/types.ts';
import { LeasePool } from '../../src/esa/leases.ts';
import { PolicyGate, type AttemptRef, type CallResult, type CheckResult } from '../../src/policy/gate.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { ToolCall } from '../../src/policy/evaluate.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { RouterMonitor } from '../../src/router/monitor.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { TaskId } from '../../src/domain.ts';
import { FakeEsa } from '../helpers/fake-shared-lease.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { treeHashStub } from '../helpers/tree-hash.ts';
import type { TreeHashFn } from '../../src/watch/loops.ts';
import { BASIC_CONFIG } from '../helpers/config-tree.ts';
import { cardAt, latest, setup, type H } from '../templates/harness-4d.ts';

export const MODEL = 'Qwen3.8-Flash-Next';   // the basic tree's `flash` profile, test-writer's
export const FILE = 'src/a.ts';              // in the rig's worktree, three lines
export const REV = 'rev1';                   // the gate's tree rev

export type EsaCall =
  | { m: 'hold'; id: string; opts: unknown } | { m: 'release'; id: string } | { m: 'stop'; id: string; opts: unknown }
  | { m: 'reply'; id: string; text: string } | { m: 'cancel'; id: string };

export interface Delegated {
  spec: DelegateSpec;
  job: string;
  /** Listener counts on the engine at the moment delegate was called. */
  listeners: { event: number; job: number };
}

export class FakeEsaEngine extends EventEmitter<{ job: [JobSnapshot]; event: [JobEvent] }> {
  readonly leaseEsa = new FakeEsa();
  readonly delegated: Delegated[] = [];
  readonly calls: EsaCall[] = [];
  /** Runs inside delegate, after the job id exists and before delegate resolves (ESA emits events then). */
  duringDelegate: ((job: string) => void | Promise<void>) | undefined;
  delegateError: Error | undefined;
  stopHandoff: string | undefined = 'the stop handoff';
  #n = 0;
  #t = Date.parse('2026-10-28T12:00:00.000Z');

  asEngine(): Engine {
    return this as unknown as Engine;
  }

  sharedLease(model: string, opts?: { pin?: boolean }) {
    return this.leaseEsa.sharedLease(model, opts);
  }

  snap(job: string, state: JobState, over: Partial<JobSnapshot> = {}): JobSnapshot {
    const at = new Date(this.#t).toISOString();
    return {
      id: job, kind: 'code', model: MODEL, state, session: 1, max_sessions: 6, lease: 'shared', tool_calls: 0,
      model_requests: 0, last_activity_s_ago: null, started_at: at, updated_at: at, results_dir: `/jobs/${job}`,
      transcripts: [], ...over,
    };
  }

  async delegate(spec: DelegateSpec): Promise<DelegateResponse> {
    if (this.delegateError) throw this.delegateError;
    this.#n += 1;
    const job = `j-fake${this.#n}`;
    this.delegated.push({ spec, job, listeners: { event: this.listenerCount('event'), job: this.listenerCount('job') } });
    await this.duringDelegate?.(job);
    return { job, status: 'running', snapshot: this.snap(job, 'running') };
  }

  async hold(id: string, opts?: { keepLease?: boolean }): Promise<JobSnapshot> {
    this.calls.push({ m: 'hold', id, opts });
    return this.snap(id, 'running');
  }

  async release(id: string): Promise<JobSnapshot> {
    this.calls.push({ m: 'release', id });
    return this.snap(id, 'running');
  }

  async stop(id: string, opts?: { handoff?: 'model' | 'file' }): Promise<StopResponse> {
    this.calls.push({ m: 'stop', id, opts });
    return { job: id, ...(this.stopHandoff !== undefined ? { handoff: this.stopHandoff } : {}), snapshot: this.snap(id, 'stopped') };
  }

  async reply(id: string, text: string): Promise<ReplyResponse> {
    this.calls.push({ m: 'reply', id, text });
    return { job: id, status: 'answered', snapshot: this.snap(id, 'running') };
  }

  async cancel(id: string): Promise<JobSnapshot> {
    this.calls.push({ m: 'cancel', id });
    return this.snap(id, 'cancelled');
  }

  // ---- drivers ----

  /** Emits one JobEvent for `job` (session 1 unless given); returns it as emitted. */
  event(job: string, body: Record<string, unknown> & { type: string }, session = 1): JobEvent {
    this.#t += 1;
    const ev = { job, session, at: new Date(this.#t).toISOString(), ...body } as JobEvent;
    this.emit('event', ev);
    return ev;
  }

  /** The delegated spec of `job`. */
  specOf(job: string): DelegateSpec {
    const d = this.delegated.find((x) => x.job === job);
    if (!d) throw new Error(`no delegate for ${job}`);
    return d.spec;
  }

  /**
   * pi's order: `tool_call`, then the policy hook (awaited by the caller through `verdict`). The abort
   * controller is the call's: aborting it is what ESA does when the call is withdrawn (R12).
   */
  call(job: string, tool: string, input: unknown, callId = `call-${tool}-${this.#t}`, session = 1):
    { callId: string; verdict: Promise<PolicyVerdict>; abort: AbortController } {
    this.event(job, { type: 'tool_call', tool, call_id: callId, input }, session);
    const hook = this.specOf(job).onToolCall;
    if (!hook) throw new Error(`delegate for ${job} has no onToolCall`);
    const abort = new AbortController();
    const verdict = Promise.resolve(hook(this.snap(job, 'running'), { tool, input, call_id: callId }, { signal: abort.signal }));
    return { callId, verdict, abort };
  }

  result(job: string, tool: string, callId: string, isError: boolean, session = 1): JobEvent {
    return this.event(job, { type: 'tool_result', tool, call_id: callId, result: { content: [] }, is_error: isError, duration_ms: 5 }, session);
  }

  /** A whole call: tool_call, the verdict, then tool_result (an error when denied, or when `failed`). */
  async run(job: string, tool: string, input: unknown, o: { failed?: boolean; session?: number } = {}): Promise<PolicyVerdict> {
    const c = this.call(job, tool, input, undefined, o.session);
    const v = await c.verdict;
    this.result(job, tool, c.callId, v !== 'allow' || o.failed === true, o.session);
    return v;
  }

  /** The job's terminal snapshot (state and result). */
  end(job: string, state: JobState, result: Partial<PassThroughResult>): void {
    this.emit('job', this.snap(job, state, { result: { job, kind: 'code', sessions: 1, ...result } as PassThroughResult }));
  }

  /** The job settled on a question (state waiting_input). */
  ask(job: string, q: Partial<PendingQuestion> & { text: string }): void {
    const question: PendingQuestion = { id: 'q-1', asked_at: new Date(this.#t).toISOString(), ...q };
    this.emit('job', this.snap(job, 'waiting_input', { question }));
  }
}

/** PolicyGate with every check and recordResult recorded, then passed on. */
export class SpyGate extends PolicyGate {
  readonly checks: { ref: AttemptRef; call: ToolCall; signal: AbortSignal; result?: CheckResult }[] = [];
  readonly results: { ref: AttemptRef; r: CallResult }[] = [];

  override check(ref: AttemptRef, call: ToolCall, opts: { signal: AbortSignal }): Promise<CheckResult> {
    const rec: (typeof this.checks)[number] = { ref, call: structuredClone(call), signal: opts.signal };
    this.checks.push(rec);
    const p = super.check(ref, call, opts);
    void p.then((r) => { rec.result = r; });
    return p;
  }

  override recordResult(ref: AttemptRef, r: CallResult): void {
    this.results.push({ ref, r: { ...r } });
    super.recordResult(ref, r);
  }
}

export class FakeMonitor {
  readonly reports: { class: string; message: string }[] = [];
  reportJobError(e: { class: 'router' | 'auth' | 'harness'; message: string }): void {
    this.reports.push({ ...e });
  }
  canLaunch(): boolean {
    return true;
  }
}

export interface Rig {
  h: H; esa: FakeEsaEngine; pool: LeasePool; gate: SpyGate; monitor: FakeMonitor; backend: EsaBackend; p: Paths;
  worker: WorkerEvent[]; handled: EngineEvent[];
  dirs: { worktree: string; artifacts: string; exchange: string; gitDir: string };
}

/** `treeHash`: the backend's 7b dep (default treeHashStub's fresh hash per call, test/helpers/tree-hash.ts).
 * `home`: the backend's 7g dep (G566 ruling: the sandbox's $HOME its launch check resolves home_binds against;
 * absent, the backend's own default, os.homedir()). */
export function rig(o: { treeHash?: TreeHashFn; home?: string } = {}): Rig {
  const h = setup();
  const root = fs.realpathSync(tmpDir('fleetd-esa-backend-'));
  const dirs = {
    worktree: path.join(root, 'wt'), artifacts: path.join(root, 'tasks', 'artifacts'),
    exchange: path.join(root, 'tasks', 'exchange'), gitDir: path.join(root, 'clone', 'worktrees', 'wt'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(dirs.worktree, 'src'));
  fs.writeFileSync(path.join(dirs.worktree, FILE), 'one\ntwo\nthree\n');
  // The prompts are read from <configDir>/<system_prompt_file>: the basic tree's.
  const p = paths({ stateDir: path.join(root, 'state'), configDir: BASIC_CONFIG, socket: path.join(root, 'run', 'fleetd.sock') });

  const handled: EngineEvent[] = [];
  const handle = h.engine.handle.bind(h.engine);
  h.engine.handle = async (ev: EngineEvent): Promise<void> => {
    handled.push(structuredClone(ev));
    await handle(ev);
  };
  const gate = new SpyGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: createCitationValidator(),
    tree: () => fsTreeView(dirs.worktree, REV),
  });
  const esa = new FakeEsaEngine();
  const pool = new LeasePool({ esa: esa.asEngine(), clock: h.clock });
  const monitor = new FakeMonitor();
  const worker: WorkerEvent[] = [];
  const backend = new EsaBackend({
    esa: esa.asEngine(), leases: pool, gate, engine: h.engine, store: h.store,
    monitor: monitor as unknown as RouterMonitor, config: () => h.cfg, paths: p, clock: h.clock,
    emit: (e: WorkerEvent) => { worker.push(structuredClone(e)); },
    ...(o.treeHash !== undefined ? { treeHash: o.treeHash } : treeHashStub()),
    ...(o.home !== undefined ? { home: o.home } : {}),
  });
  return { h, esa, pool, gate, monitor, backend, p, worker, handled, dirs };
}

export interface Launched {
  cardRoot: TaskId; task: TaskRow; attemptId: number; spec: LaunchSpec; handle: AttemptHandle; job: string;
  delegated: Delegated;
}

/** The LaunchSpec for the running `tests` task of a fresh card (see the header). */
export async function testsSpec(r: Rig, over: Partial<LaunchSpec> = {}): Promise<{ cardRoot: TaskId; spec: LaunchSpec }> {
  const cardRoot = await cardAt(r.h, 'tests');
  const task = latest(r.h.store, cardRoot, 'tests');
  const att = r.h.store.attempts.byTask(task.id).at(-1);
  if (!att || att.state !== 'running') throw new Error('rig: the tests task has no running attempt row');
  const type = r.h.cfg.agents.get('test-writer');
  if (!type) throw new Error('rig: no test-writer type');
  const spec: LaunchSpec = {
    task, attemptId: att.id, attemptN: att.n, type, account: 'owner', worktree: r.dirs.worktree, gitDir: r.dirs.gitDir,
    artifactDir: r.dirs.artifacts, exchangeDir: r.dirs.exchange, firstTurn: 'Write the tests the card asks for.',
    replacement: false, ...over,
  };
  return { cardRoot, spec };
}

export async function launchTests(r: Rig, over: Partial<LaunchSpec> = {}): Promise<Launched> {
  const { cardRoot, spec } = await testsSpec(r, over);
  r.handled.splice(0);
  const before = r.esa.delegated.length;
  const handle = await r.backend.launch(spec);
  const delegated = r.esa.delegated[before];
  if (!delegated || r.esa.delegated.length !== before + 1) throw new Error('rig: launch did not delegate exactly once');
  return { cardRoot, task: spec.task, attemptId: spec.attemptId, spec, handle, job: delegated.job, delegated };
}

/** Let queued promise callbacks and immediates run (the backend's event handling may be async). */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
};

/** JSON round trip: drops undefined-valued keys, so a missing optional field and an undefined one compare equal. */
export const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export const group = (header: string, lines: [number, number] = [1, 2]) =>
  ({ header, citations: [{ path: FILE, lines: [lines] }] });
