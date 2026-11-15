// EsaBackend: fleetd's local workers as ESA jobs, one job per attempt (STEP-2-PLAN §2.1, §2.2, §3 1c; DESIGN §0
// attempt, park, hold; §2a X1–X6, X8, X11, R1, R3, R11, R12; §4 Escalation; §5 Endpoint outage; §6 Local workers,
// Grey zone, Questions). The rules are pinned in the headers of test/esa/backend.test.ts (B, P, E) and
// test/esa/backend-endings.test.ts (N, Q).
//
// launch() builds the delegate (1b's buildDelegate: the 2b worktree, the type's profile on the pool's one shared
// lease for its model, the prompt and skills read from the config dir) and delegates exactly once. The policy hook
// is a closure over the launch's own record, so it needs no job id: every call goes to gate.check once (ask_parent's
// flat citations converted to groups first, G37), and the verdict per call_id is kept for the tool_result's
// recordResult (the error streak counts denies and errors alike). The gate writes the tool_calls row and parks the
// task itself; the backend writes neither (G184, P5).
//
// Events and snapshots are routed by job id. ESA's delegate starts the job before it returns (G180), so while any
// delegate is pending, events of a job not yet known are buffered by job id and replayed in order when that job is
// bound: at the delegate's return, or earlier at the job's first policy call (the hook's snapshot names the job).
// A buffer holds at most EARLY_CAP items; past it events are dropped (logged once) but the newest snapshot is kept
// in its own slot, so an ending is never lost. Once no delegate is pending, unclaimed buffers are dropped (E5), a
// terminal router or auth error among them reported to the monitor first. A delegate that throws rejects launch
// with an EsaLaunchError carrying the class of its job's buffered failure, when there is one.
//
// A stale attempt: once the engine has ended the attempts row (the error streak, a cancel), the job is no longer
// that attempt. Its next policy call is denied and the job stopped (handoff 'file'); a snapshot of it is dropped
// (a non-terminal one also stops it); either way the handle ends. So an old job's handoff never reaches the engine,
// which would apply it to the task's next attempt.
//
// Event handling is synchronous (recordResult in tool_result order); only engine.handle is async, and its promise
// is never awaited here. Endings come from 'job' snapshots in a terminal state (done, failed, cancelled, stopped)
// that carry the result, once per job however often the snapshot repeats: endingToEvent's event to the engine, and
// an error of class router or auth reported to the monitor. The backend never ends an attempts row (the engine
// does, or 5a replaces it, G29) and never drops the gate's streak (the engine's onAttemptEnded does).
//
// G202 (5a; amends 1c, which assumed ESA always sets the result first): ESA's end() emits the stopped or cancelled
// state before it tears down and sets the result, so a stopped or cancelled snapshot with no result is not the
// ending; the one carrying the result is. If that never comes (end()'s teardown threw), the handle ends by the
// state RESULT_WAIT_MS after the result-less one. A done or failed snapshot always follows its result.
//
// 5a (the rules are in the header of test/esa/replace.test.ts):
//   - A harness question (R15, G39; G1): fleetd answers 'cancel' itself, never from inside ESA's emit, at each
//     snapshot of that question until ESA says 'answered' (G203: its first snapshots precede the waiter); no park,
//     no person. The cancel ending that follows is attempt-failed 'harness' with its handoff (G2).
//   - A router or auth ending writes its handoff to the attempts row, which stays running (O1). C1 (G96): with
//     monitor.canLaunch() true as read before the report, a router ending counts against its attempts row across
//     its replacement jobs; the ROUTER_ENDINGS_CAP-th is attempt-failed 'harness' instead of an outage. The count
//     is in memory (a restart starts it again).
//   - A replacement clears the row's handoff at its job's first tool_result or text (it has been handed on); a
//     replacement that ends or is stopped before that hands on the note it carried, not ESA's fallback over an idle
//     session. The C1 count is dropped once the row ends.
//   - The handle's stop marks the launch stopped (unmarked if esa.stop rejects), so the stale path never stops its
//     job a second time.
//   - Every check names the job's own handoff file (<esaState>/jobs/<job>/handoff.md), the one path under ESA's
//     state dir the gate lets that job write (G204).
//
// Citations (G181): the gate's pinned groups are kept per call_id. An ending or a question carries those of the
// call that made it: the last call of that tool whose tool_result succeeded, else the last one allowed; [] when
// the gate pinned none (never the raw arguments).
//
// Decided here where the plan is silent: a done or failed snapshot with no result is ended as a harness error (and a
// stopped or cancelled one past RESULT_WAIT_MS as cancel or stop, G202); a harness question (R15) parks nothing; a
// non-string answer is sent as its JSON; deliverAnswer with an outbox key replies once per key.
//
// The recorder (5b, src/esa/events.ts EventRecorder; test/esa/events.test.ts W): begun at launch before the
// delegate, it is given every event of a bound attempt (replayed early ones included; it writes the sessions rows),
// the pool's waiting, granted, released and lost at clock.now(), and is ended at the ending, a retire and a failed
// launch; if another launch of the same attempt is still live, only the ending job's spans and sessions end
// (endJob). The gate's check gets ESA's call_id (G211). A deny the backend makes itself (a stale attempt, a call
// withdrawn while waiting for the detector, an ask_parent that does not convert, an internal failure) writes its own tool_calls row (verdict 'deny', its esa.* rule, 10a,
// the reason, the call_id) unless an open one exists, so its tool_result fills it like a gate row.
//
// Loop detection and active time (7b, 7c; the rules are pinned in test/esa/loops-wiring.test.ts L1–L8 and
// test/watch/active-time.test.ts A1–A6). Each launch has its own LoopDetector (config().loops, the spec's artifact
// dir, the attempt's active time at launch), fed every WorkerEvent the backend emits, in event order; requests and
// results carry the attempt's active time (LedgerRepo.activeMs, the union of its closed request and tool spans,
// read as the event arrives, after the recorder wrote its span), and a write, edit or bash result that was allowed
// carries treeHash(<the task's pipeline root>) (a rejected hash is no observation). While a hash is pending, later
// events queue behind it and a policy call waits for the queue before it is decided, so the call after a tripping
// result is denied however slow git is (G323). After each model_request and tool_result the attempt's active time
// is checked against activeBudgetMs(spec.task, spec.type, policy) (G326). A trip (loop or active-time, once per
// launch) sets the attempt's stopping (the evaluator then allows only fleet_handoff; the job's own handoff.md stays
// writable, G204/G290), stops the job with handoff 'model', and when the stop returns gives the engine one
// attempt-failed with that failure and the stop's handoff. While stopping, results do not feed the gate's error
// streak and the job's own ending is not the attempt's outcome, though a router or auth error in it still reaches
// the monitor. A worker that answers the stop with fleet_handoff or fleet_escalate has its summary (or reason) and
// pinned citations kept, and that is the failure's handoff when the stop returns none. A stop that rejects fails
// the attempt with that note or none (the stale path then stops the job with 'file' at its next call).
//
// Review fixes (G363–G367): the tree at launch is taken (queued like a result's) and seeded as seen, not progress
// (a replacement launch starts its own no-progress backstop, P3; C1's cap and the active-time budget bound the
// repeats); a tree hash waits at most TREE_HASH_TIMEOUT_MS, then it is no observation (L6); a call waiting
// for the queue is withdrawn when its signal aborts; the detector resolves a relative path against the worktree.

import { deliverResult, keepOutputs } from '../backends/ending.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  Engine, JobError, JobEvent, JobResult, JobSnapshot, JobState, PendingQuestion, PolicyCall, PolicyVerdict,
} from 'external-subagents/core';
import type { AgentBackend, AttemptHandle, LaunchSpec, WorkerEvent } from '../backends/types.ts';
import { bindRefusal, resolveBind } from '../config/home-places.ts';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import { fleetTools, toolBinds } from '../daemon/tools.ts';
import { within } from '../runners/bootstrap/util.ts';
import type { AttemptFailure, CitationGroup } from '../domain.ts';
import { DIAGNOSTICS } from '../policy/evaluate.ts';
import type { AttemptRef, PolicyGate } from '../policy/gate.ts';
import { defaultRealpath } from '../policy/paths.ts';
import type { RouterMonitor } from '../router/monitor.ts';
import { LedgerRepo } from '../store/ledger.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent, TemplateEngine } from '../templates/engine.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { activeBudgetMs } from '../watch/active-time.ts';
import { LoopDetector, type FeedObs, type LoopTrigger, type TreeHashFn } from '../watch/loops.ts';
import { buildDelegate, jobDirFor } from './delegate-spec.ts';
import { gradleSpec } from '../runners/bootstrap/gradle.ts';
import { EventRecorder, type AnswerOf, type LeaseFact, endingToEvent } from './events.ts';
import { verdictInput } from './result-tools.ts';
import { esaJobDir } from './handoff-file.ts';
import type { LeasePool } from './leases.ts';
import { askParentToGroups } from './questions.ts';
import { ROUTER_ENDINGS_CAP } from './replace.ts';
import type { RuleId } from '../policy/evaluate.ts';

export interface EsaBackendDeps {
  esa: Engine;
  leases: LeasePool;
  gate: PolicyGate;
  engine: Pick<TemplateEngine, 'handle'>;
  store: Store;
  monitor: Pick<RouterMonitor, 'reportJobError' | 'canLaunch'>;
  config: () => FleetConfig;
  paths: Paths;
  clock: Clock;
  emit: (e: WorkerEvent) => void;
  /** 7b: the pipeline root's worktree tree hash (main.ts: GitSnapshots.treeHash, G328). */
  treeHash: TreeHashFn;
  /** 7g: the sandbox's $HOME, which launch() resolves home_binds against (G566); default os.homedir(). */
  home?: string;
}

/** launch() rejected: the delegate threw. `class` is the job's error class when its failure was seen first. */
export class EsaLaunchError extends Error {
  readonly class: JobError['class'] | undefined;
  readonly job: string | undefined;
  constructor(message: string, o: { cause: unknown; class?: JobError['class']; job?: string }) {
    super(message, { cause: o.cause });
    this.name = 'EsaLaunchError';
    this.class = o.class;
    this.job = o.job;
  }
}

/** ESA's terminal states (its engine's TERMINAL is not exported from the vendored core). */
const TERMINAL = new Set<JobState>(['done', 'failed', 'cancelled', 'stopped']);
/** The calls whose pinned citations an ending or a question carries (G181). */
const PINNED_CALLS = new Set(['fleet_handoff', 'fleet_escalate', 'fleet_verdict', 'fleet_answer', 'ask_parent']);
/** Buffered items per unknown job while a delegate is pending; past it events drop, the newest snapshot is kept. */
export const EARLY_CAP = 2000;
const INTERNAL = 'fleetd could not decide this call; it is denied';
const STALE = 'this attempt has ended; stop now';
/** G202: how long a stopped or cancelled snapshot with no result waits for the one carrying it. */
export const RESULT_WAIT_MS = 60_000;
/** How long a tree hash may take before the result is fed without it (L6; G361). */
export const TREE_HASH_TIMEOUT_MS = 30_000;
const WITHDRAWN = 'the call was withdrawn while it waited for the loop detector';
/** Tools whose result may change the tree: the loop detector gets the tree hash after them (G53). */
const TREE_TOOLS = new Set(['write', 'edit', 'bash']);
/** fleetd's answer to a harness question (G39: ESA already retried pi once). */
const HARNESS_ANSWER = 'cancel';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An attempt failure of class harness, with the ending's handoff when it has one. */
const failedHarness = (task: TaskRow['id'], handoff: string | undefined): EngineEvent =>
  (handoff === undefined ? { kind: 'attempt-failed', task, failure: 'harness' } : { kind: 'attempt-failed', task, failure: 'harness', handoff });

type Early = { event: JobEvent } | { snapshot: JobSnapshot };

interface EarlyBuffer {
  items: Early[];
  /** The newest snapshot that arrived past the cap. */
  tail: JobSnapshot | undefined;
  capped: boolean;
}

interface Pinned { tool: string; groups: CitationGroup[] }

/** One launch: its spec, its job once known, and what its events and calls have told the backend. */
interface Attempt {
  spec: LaunchSpec;
  /** D-P10: removes the Gradle scratch when the attempt ends. */
  cleanup?: () => void;
  job: string | undefined;
  /** call_id → whether that call was denied (the gate's verdict, or the backend's for a bad ask_parent). */
  denied: Map<string, boolean>;
  /** call_id → the gate's pinned groups for an allowed fleet_handoff, fleet_escalate or ask_parent (G181). */
  pinned: Map<string, Pinned>;
  /** Tool → the call_id of its latest call whose tool_result succeeded. */
  made: Map<string, string>;
  /** Calls ESA reported parked (policy_parked) and not yet settled. */
  parkedCalls: Set<string>;
  /** A waiting_input snapshot with an agent question, until the next running snapshot. */
  questionParked: boolean;
  held: boolean;
  ended: boolean;
  /** The ending's error, once the ending was read. */
  endError: JobError | undefined;
  /** Question ids already given to the engine. */
  asked: Set<string>;
  /** Outbox keys already delivered (deliverAnswer is idempotent per key). */
  delivered: Set<number>;
  /** The handle's stop was called (5a): the stale path does not stop the job again. */
  stopped: boolean;
  /** The job's first tool_result or text arrived: a replacement has used the handoff it carried. */
  progressed: boolean;
  /** G1: fleetd answered a harness question 'cancel', so a cancel ending is the attempt failure (G2). */
  harness: { cancelled: boolean; answered: Set<string>; inFlight: boolean; again: boolean };
  /** G202: the timer that ends the handle when a result-less stopped/cancelled snapshot is not followed up. */
  resultWait: ReturnType<typeof setTimeout> | undefined;
  /** 7b: this launch's loop detector. */
  loops: LoopDetector;
  /** 7b, 7c: the trip that set the attempt's stopping (once per launch). */
  trip: AttemptFailure | undefined;
  /** 7b: the tail of the detector's feed queue, and how many feeds wait in it (a tree hash pending, G323). */
  feeding: Promise<void>;
  queued: number;
  /** A fleet_handoff or fleet_escalate made while stopping: the failure's handoff when the stop returns none. */
  tripNote: { summary: string; citations: CitationGroup[] } | undefined;
  handle: AttemptHandle;
}

export class EsaBackend implements AgentBackend {
  readonly kind = 'esa' as const;
  readonly #d: EsaBackendDeps;
  readonly #byJob = new Map<string, Attempt>();
  /** Events and snapshots of jobs not yet bound, by job id, kept only while a delegate is pending. */
  readonly #early = new Map<string, EarlyBuffer>();
  #pending = 0;
  /** The sandbox's $HOME: ESA makes the host's home a tmpfs at the same path (sandbox.ts: spec.home ?? os.homedir()). */
  readonly #home: string;
  readonly #rec: EventRecorder;
  /** Launches begun in the recorder and not yet ended there. */
  readonly #recording = new Set<Attempt>();
  /** C1 (G96): router endings while the monitor could launch, per attempts row id, across its replacement jobs. */
  readonly #routerEndings = new Map<number, number>();
  readonly #ledger: LedgerRepo;

  constructor(d: EsaBackendDeps) {
    this.#d = d;
    let home = d.home ?? os.homedir();
    try { home = defaultRealpath(home); } catch { /* the lexical path then */ }
    this.#home = home;
    this.#rec = new EventRecorder({ store: d.store });
    this.#ledger = new LedgerRepo(d.store);
    // Before any delegate: ESA emits from inside delegate (G180).
    d.esa.on('event', (ev) => this.#arrive(ev.job, { event: ev }));
    d.esa.on('job', (s) => this.#arrive(s.id, { snapshot: s }));
    // The pool's lease facts (ESA emits none per job): the recorder's lease waits (L5).
    const lease = (model: string, ev: LeaseFact): void => this.#rec.lease(model, ev, d.clock.now());
    d.leases.on('waiting', (model, ev) => lease(model, ev));
    d.leases.on('granted', (model) => lease(model, { type: 'granted' }));
    d.leases.on('released', (model) => lease(model, { type: 'released' }));
    d.leases.on('lost', (model) => lease(model, { type: 'lost' }));
  }

  async launch(spec: LaunchSpec): Promise<AttemptHandle> {
    const type = spec.type;
    const profile = type.profile;
    if (profile === undefined) throw new Error(`agent type ${type.name} names no ESA profile`);
    const cfg = this.#d.config();
    const prof = Object.hasOwn(cfg.esaProfiles, profile) ? cfg.esaProfiles[profile] : undefined;
    if (prof === undefined) throw new Error(`unknown profile ${profile}`);
    const prompt = fs.readFileSync(path.resolve(this.#d.paths.configDir, type.system_prompt_file), 'utf8');
    const skills: Record<string, string> = {};
    for (const name of type.skills) {
      const file = cfg.skills.get(name);
      if (file !== undefined) skills[name] = fs.readFileSync(file, 'utf8');
    }

    // G566, G567: ESA checks home_binds lexically and its bwrap follows links, so each is judged here by its
    // realpath, before anything is begun; a refusal is this attempt's failure, not an outage.
    const at = (p: string): string => path.join(this.#home, p.startsWith('~/') ? p.slice(2) : p);
    for (const b of type.home_binds ?? []) {
      const why = bindRefusal(this.#home, at(b.path), { writable: b.writable === true });
      if (why !== undefined) throw new Error(`agent type ${type.name}: home bind ${b.path}: ${why}`);
    }
    // G567 beyond the fixed list: a writable bind may not overlap whatever fleet's toolchains bind (a package root).
    const writable = (type.home_binds ?? []).filter((b) => b.writable === true);
    if (writable.length > 0) {
      let tools: string[];
      try {
        tools = toolBinds(this.#home, fleetTools(this.#home)).map((t) => resolveBind(t.path));
      } catch (e) {
        throw new Error(`agent type ${type.name}: the toolchains' binds cannot be judged: ${e instanceof Error ? e.message : String(e)}`);
      }
      for (const b of writable) {
        const r = resolveBind(at(b.path));
        const t = tools.find((x) => within(r, x) || within(x, r));
        if (t !== undefined) throw new Error(`agent type ${type.name}: writable home bind ${b.path} resolves to ${r}, which overlaps the toolchain bind ${t}`);
      }
    }
    // D-P10: a Gradle project's job gets the offline build environment; its scratch is in the job dir, removed
    // when the attempt ends (and with the job dir by cleanup). A refusal is this attempt's failure. Only a type with
    // bash can run Gradle; one without (scout-local) never needs it, so an unwarmed cache cannot fail it (2026-11-08).
    const jobDir = jobDirFor(this.#d.paths.esaState, spec.task.id, spec.attemptN);
    const key = this.#d.store.tasks.get(spec.task.root)?.project ?? null;
    const merge = key === null || !type.tools.includes('bash') ? undefined : cfg.projects.get(key)?.merge;
    const build = merge === undefined || key === null ? undefined : gradleSpec({
      paths: this.#d.paths, key, merge, worktree: spec.worktree, tools: fleetTools(this.#home), task: spec.task.id,
      scratch: path.join(jobDir, 'gradle-scratch'),
    });
    const a = this.#attempt(spec);
    if (build !== undefined) a.cleanup = build.done;
    const delegate = buildDelegate({
      spec, profile, profiles: cfg.esaProfiles, lease: this.#d.leases.for(prof.model),
      onToolCall: (job, call, o) => this.#onToolCall(a, job, call, o.signal),
      jobDir, prompt, skills, ...(build !== undefined ? { build } : {}),
    });

    // The tree at launch: seen, not progress (queued, so the first call waits for it).
    this.#enqueue(a, this.#hash(a), (hash) => { if (hash !== undefined) a.loops.baseline(hash); });
    this.#recording.add(a);
    this.#rec.begin({ attemptId: spec.attemptId, task: spec.task.id, model: prof.model, artifactDir: spec.artifactDir }, this.#d.clock.now());
    this.#pending += 1;
    try {
      const res = await this.#d.esa.delegate(delegate);
      // R5: a caller's lease never gets model_busy; if it ever did, nothing was started.
      if (res.status === 'model_busy') throw new Error(`delegate returned model_busy for ${prof.model}: ${res.advice}`);
      this.#bind(a, res.job);
      return a.handle;
    } catch (err) {
      throw this.#launchFailed(a, err);
    } finally {
      this.#pending -= 1;
      if (this.#pending === 0) this.#dropEarly();
    }
  }

  live(): AttemptHandle[] {
    return [...this.#byJob.values()].filter((a) => !a.ended).map((a) => a.handle);
  }

  /** FleetPorts' workers half: the engine's answer to the task's live job (Q3); nothing once the job ended. */
  deliverAnswer(task: TaskRow, answer: unknown, key?: number): void {
    let a: Attempt | undefined;
    for (const x of this.#byJob.values()) if (!x.ended && x.spec.task.id === task.id) a = x;
    const job = a?.job;
    if (a === undefined || job === undefined) {
      log('info', 'esa: an answer for a task with no live job; dropped', { task: task.id });
      return;
    }
    if (key !== undefined) {
      if (a.delivered.has(key)) return;
      a.delivered.add(key);
    }
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    this.#d.esa.reply(job, text).catch((err: unknown) => log('error', 'esa: reply failed', { task: task.id, job, err }));
  }

  // -------------------------------------------------------------------------------------
  // The launch record and its handle.

  #attempt(spec: LaunchSpec): Attempt {
    const esa = this.#d.esa;
    const jobOf = (): string => {
      if (a.job === undefined) throw new Error(`attempt ${spec.attemptId} has no ESA job yet`);
      return a.job;
    };
    const handle: AttemptHandle = {
      attemptId: spec.attemptId,
      get jobId(): string | undefined { return a.job; },
      hold: async (o) => { await esa.hold(jobOf(), { keepLease: o.keepLease }); },
      release: async () => { await esa.release(jobOf()); },
      stop: async (o) => {
        const job = jobOf();
        a.stopped = true;
        let r: Awaited<ReturnType<Engine['stop']>>;
        try {
          r = await esa.stop(job, { handoff: o.handoff });
        } catch (err) {
          a.stopped = false;   // not stopped: the stale path may still stop it
          throw err;
        }
        const handoff = this.#handoffOf(a, r.handoff);
        return handoff === undefined ? {} : { handoff };
      },
      reply: async (text) => { await esa.reply(jobOf(), text); },
      cancel: async () => { await esa.cancel(jobOf()); },
      state: () => {
        if (a.ended) return 'ended';
        if (a.held) return 'held';
        if (a.parkedCalls.size > 0 || a.questionParked) return 'parked';
        return 'running';
      },
    };
    const a: Attempt = {
      spec, job: undefined, denied: new Map(), pinned: new Map(), made: new Map(), parkedCalls: new Set(),
      questionParked: false, held: false, ended: false, endError: undefined, asked: new Set(), delivered: new Set(),
      stopped: false, progressed: false, harness: { cancelled: false, answered: new Set(), inFlight: false, again: false }, resultWait: undefined,
      loops: this.#detector(spec),
      trip: undefined, feeding: Promise.resolve(), queued: 0, tripNote: undefined,
      handle,
    };
    return a;
  }

  /** The job is this attempt's: route its events from now on, and replay what arrived before. */
  #bind(a: Attempt, job: string): void {
    if (a.job === job) return;
    if (a.job !== undefined) throw new Error(`attempt ${a.spec.attemptId} is job ${a.job}, not ${job}`);
    a.job = job;
    this.#byJob.set(job, a);
    const early = this.#early.get(job);
    this.#early.delete(job);
    if (early === undefined) return;
    for (const item of early.items) this.#dispatch(a, item);
    if (early.tail !== undefined) this.#dispatch(a, { snapshot: early.tail });
  }

  #arrive(job: string, item: Early): void {
    const a = this.#byJob.get(job);
    if (a !== undefined) {
      this.#dispatch(a, item);
      return;
    }
    if (this.#pending === 0) return;   // not ours (E5)
    let buf = this.#early.get(job);
    if (buf === undefined) this.#early.set(job, (buf = { items: [], tail: undefined, capped: false }));
    if (buf.items.length < EARLY_CAP) {
      buf.items.push(item);
      return;
    }
    if ('snapshot' in item) buf.tail = item.snapshot;
    if (!buf.capped) {
      buf.capped = true;
      log('warn', 'esa: too many events before the job was known; dropping events, keeping the newest snapshot', { job, cap: EARLY_CAP });
    }
  }

  /** The newest terminal snapshot buffered for a job, if any. */
  #earlyEnding(buf: EarlyBuffer): JobSnapshot | undefined {
    if (buf.tail !== undefined && TERMINAL.has(buf.tail.state)) return buf.tail;
    for (let i = buf.items.length - 1; i >= 0; i--) {
      const it = buf.items[i]!;
      if ('snapshot' in it && TERMINAL.has(it.snapshot.state)) return it.snapshot;
    }
    return undefined;
  }

  /** A router or auth error of a job that never became an attempt still tells the monitor (1a). */
  #reportEarly(job: string, s: JobSnapshot): JobError | undefined {
    const err = s.result?.error ?? (s.state === 'failed' ? { class: 'harness' as const, message: s.error ?? 'failed' } : undefined);
    if (err !== undefined && (err.class === 'router' || err.class === 'auth')) {
      log('warn', 'esa: a job failed before it was known', { job, class: err.class, message: err.message });
      this.#report(err);
    }
    return err;
  }

  /** No delegate is pending: unclaimed buffers are not ours, but their endpoint failures still count. */
  #dropEarly(): void {
    for (const [job, buf] of this.#early) {
      const s = this.#earlyEnding(buf);
      if (s !== undefined) this.#reportEarly(job, s);
    }
    this.#early.clear();
  }

  /** The delegate threw: nothing live, and the error carries the job's failure class when its ending was seen. */
  #launchFailed(a: Attempt, err: unknown): EsaLaunchError {
    const wasEnded = a.ended;
    a.ended = true;
    if (a.job !== undefined && this.#byJob.get(a.job) === a) this.#byJob.delete(a.job);
    this.#recEnd(a);
    let job = a.job;
    let cls = a.endError?.class;
    if (job === undefined) {
      // The job never bound: if exactly one buffered job has ended, it is this launch's.
      const ended = [...this.#early].filter(([, b]) => this.#earlyEnding(b) !== undefined);
      if (ended.length === 1) {
        const [id, buf] = ended[0]!;
        this.#early.delete(id);
        job = id;
        cls = this.#reportEarly(id, this.#earlyEnding(buf)!)?.class;
      }
    } else if (!wasEnded) {
      log('warn', 'esa: delegate threw after the job was known', { attempt: a.spec.attemptId, job });
    }
    const message = err instanceof Error ? err.message : String(err);
    return new EsaLaunchError(message, { cause: err, ...(cls !== undefined ? { class: cls } : {}), ...(job !== undefined ? { job } : {}) });
  }

  /** Runs inside ESA's emit: nothing may throw back into it. */
  #dispatch(a: Attempt, item: Early): void {
    try {
      if ('event' in item) this.#event(a, item.event);
      else this.#snapshot(a, item.snapshot);
    } catch (err) {
      log('error', 'esa: handling a job event failed', { attempt: a.spec.attemptId, job: a.job, err });
    }
  }

  // -------------------------------------------------------------------------------------
  // A stale attempt.

  /** The attempts row is still running: the job still is that attempt. */
  #current(a: Attempt): boolean {
    return this.#d.store.attempts.get(a.spec.attemptId)?.state === 'running';
  }

  /** The attempt is over for fleetd: the handle ends; a job still running is stopped. */
  #retire(a: Attempt, why: string, stop: boolean): void {
    if (a.ended) return;
    a.ended = true;
    if (a.job !== undefined && this.#byJob.get(a.job) === a) this.#byJob.delete(a.job);
    this.#recEnd(a);
    this.#clearResultWait(a);
    this.#rowEnded(a.spec.attemptId);   // the row has ended
    log('warn', `esa: ${why}`, { attempt: a.spec.attemptId, task: a.spec.task.id, job: a.job });
    if (stop && a.job !== undefined && !a.stopped) {
      const job = a.job;
      this.#d.esa.stop(job, { handoff: 'file' })
        .catch((err: unknown) => log('error', 'esa: stopping a stale job failed', { job, err }));
    }
  }

  // -------------------------------------------------------------------------------------
  // The policy hook (X1).

  #ref(a: Attempt): AttemptRef {
    const s = a.spec;
    return {
      task: s.task.id,
      attempt: s.attemptId,
      ...(a.job !== undefined ? { handoffFile: path.join(esaJobDir(this.#d.paths.esaState, a.job), 'handoff.md') } : {}),
      ctx: {
        backend: 'esa',
        type: s.type,
        readOnly: s.type.read_only,
        task: { id: s.task.id, worktree: s.worktree, exchangeDir: s.exchangeDir, artifactDir: s.artifactDir, namedPaths: s.namedPaths ?? [],
          ...(s.task.out_artifacts.length > 0 ? { outArtifacts: s.task.out_artifacts } : {}) },
        diagnosticsPrefixes: s.type.diagnostics === true ? [...DIAGNOSTICS] : [],
        executableConfig: this.#d.config().policy.executable_config,
        stopping: a.trip !== undefined,
        realpath: defaultRealpath,
        home: this.#home,
      },
    };
  }

  async #onToolCall(a: Attempt, job: JobSnapshot, call: PolicyCall, signal: AbortSignal): Promise<PolicyVerdict> {
    try {
      // The hook's snapshot names the job: bind before delegate returns, so the call's own events are routed (G180).
      if (a.job === undefined && !a.ended) this.#bind(a, job.id);
      // G323: decided only after every earlier event was fed to the detector (a pending tree hash included).
      if (a.queued > 0 && !(await this.#waitFeeds(a, signal))) {
        a.denied.set(call.call_id, true);
        this.#denyRow(a, call, 'esa.withdrawn', WITHDRAWN);
        return { deny: true, reason: WITHDRAWN };
      }
      if (a.ended || !this.#current(a)) {
        this.#denyRow(a, call, 'esa.stale', STALE);
        this.#retire(a, 'a call from a job whose attempt has ended; stopping it', true);
        return { deny: true, reason: STALE };
      }
      let input: Record<string, unknown> = isRecord(call.input) ? call.input : {};
      if (call.tool === 'ask_parent') {
        const conv = askParentToGroups(call.input);
        if (!conv.ok) {
          a.denied.set(call.call_id, true);
          this.#denyRow(a, call, 'esa.citations', conv.reason);
          return { deny: true, reason: conv.reason };
        }
        input = { ...input, citations: conv.groups };
      }
      if (call.tool === 'fleet_verdict') input = verdictInput(input);   // the gate reads notes as the engine will
      const r = await this.#d.gate.check(this.#ref(a), { tool: call.tool, input }, { signal, callId: call.call_id });
      a.denied.set(call.call_id, !r.allow);
      if (!r.allow) return { deny: true, reason: r.reason };
      if (PINNED_CALLS.has(call.tool)) a.pinned.set(call.call_id, { tool: call.tool, groups: r.pinned ?? [] });
      if (a.trip !== undefined) this.#keepTripNote(a, call.tool, input, r.pinned ?? []);
      return 'allow';
    } catch (err) {
      log('error', 'esa: the policy hook failed; denying', { attempt: a.spec.attemptId, tool: call.tool, err });
      a.denied.set(call.call_id, true);
      this.#denyRow(a, call, 'esa.internal', INTERNAL);
      return { deny: true, reason: INTERNAL };
    }
  }

  /** A deny the gate did not record: its tool_calls row with its rule (10a), unless the call has an open one (no result yet). Never throws. */
  #denyRow(a: Attempt, call: PolicyCall, rule: RuleId, reason: string): void {
    try {
      const attempts = this.#d.store.attempts;
      if (attempts.hasToolCall(a.spec.attemptId, call.call_id, { open: true })) return;
      attempts.recordToolCall({
        attempt: a.spec.attemptId, tool: call.tool, input: call.input ?? null, verdict: 'deny', rule, reason, call_id: call.call_id,
      });
    } catch (err) {
      log('error', 'esa: recording a denied call failed', { attempt: a.spec.attemptId, tool: call.tool, err });
    }
  }

  /** The pinned groups of the call that made this ending or question; [] when none was pinned (G181). */
  #pinnedFor(a: Attempt, tool: string): CitationGroup[] {
    const made = a.made.get(tool);
    let p = made === undefined ? undefined : a.pinned.get(made);
    if (p === undefined) {
      for (const x of a.pinned.values()) if (x.tool === tool) p = x;   // the last allowed, if no result was seen
    }
    return p?.groups ?? [];
  }

  /** A question used its call's groups: forget every ask_parent so far. */
  #forgetAsks(a: Attempt): void {
    for (const [id, x] of a.pinned) if (x.tool === 'ask_parent') a.pinned.delete(id);
    a.made.delete('ask_parent');
  }

  // -------------------------------------------------------------------------------------
  // Events (X2) and snapshots.

  #emit(e: WorkerEvent): void {
    try {
      this.#d.emit(e);
    } catch (err) {
      log('error', 'esa: a worker event listener threw', { type: e.type, attempt: e.attemptId, err });
    }
  }

  #toEngine(a: Attempt, ev: EngineEvent): void {
    // A refused result fails the attempt (harness) rather than leaving it running (backends/ending.ts).
    if (ev.kind === 'handoff' && (ev.outcome === 'done' || ev.outcome === 'returned')) keepOutputs(this.#d.store.artifacts, a.spec.task.id, a.spec.artifactDir);
    deliverResult(this.#d.engine, ev, (stage, err) => log('error', stage === 'event' ? 'esa: engine event failed'
      : 'esa: failing the attempt after a refused result failed too', { ev, attempt: a.spec.attemptId, err }));
  }

  #report(e: JobError): void {
    try {
      this.#d.monitor.reportJobError(e);
    } catch (err) {
      log('error', 'esa: reportJobError threw', { err });
    }
  }

  #event(a: Attempt, ev: JobEvent): void {
    if (a.ended) return;
    this.#rec.record(a.spec.attemptId, ev);   // the sessions row, tool_calls results, the ledger, spills (5b)
    const base = { attemptId: a.spec.attemptId, session: ev.session, at: Date.parse(ev.at) };
    const out = (e: WorkerEvent, o: { activeMs?: number; hash?: boolean } = {}): void => {
      this.#emit(e);
      this.#feed(a, e, o);
    };
    switch (ev.type) {
      case 'session_start':
        out({ ...base, type: 'session', phase: 'start', conversationId: ev.conversation_id });
        break;
      case 'session_end':
        out({ ...base, type: 'session', phase: 'end', how: ev.how });
        break;
      case 'tool_call':
        out({ ...base, type: 'call', tool: ev.tool, callId: ev.call_id, input: ev.input });
        break;
      case 'tool_result': {
        const denied = a.denied.get(ev.call_id) === true;
        a.denied.delete(ev.call_id);
        if (!ev.is_error && a.pinned.has(ev.call_id)) a.made.set(ev.tool, ev.call_id);
        this.#progress(a);
        // A stale attempt's in-flight result must not start a new error streak for an ended attempt; while stopping,
        // the denies stopping makes are not a streak either (L4).
        if (a.trip === undefined && this.#current(a)) {
          this.#d.gate.recordResult(this.#ref(a), { tool: ev.tool, isError: ev.is_error, denied });
        }
        const activeMs = this.#activeMs(a.spec.attemptId);
        out({
          ...base, type: 'result', tool: ev.tool, callId: ev.call_id, isError: ev.is_error,
          ...(ev.duration_ms !== undefined ? { durationMs: ev.duration_ms } : {}),
        }, { activeMs, hash: !denied && TREE_TOOLS.has(ev.tool) });
        this.#checkBudget(a, activeMs);
        break;
      }
      case 'text':
      case 'thinking':
        if (ev.type === 'text') this.#progress(a);
        out({ ...base, type: ev.type, delta: ev.delta });
        break;
      case 'model_request': {
        const activeMs = this.#activeMs(a.spec.attemptId);
        out({
          ...base, type: 'request', purpose: ev.purpose, ms: ev.duration_ms,
          ...(ev.usage !== undefined ? { usage: ev.usage } : {}),
          ...(ev.conversation_id !== undefined ? { conversationId: ev.conversation_id } : {}),
        }, { activeMs });
        this.#checkBudget(a, activeMs);
        break;
      }
      case 'hold':
        out({ ...base, type: 'hold' });
        break;
      case 'held':
        a.held = true;
        out({ ...base, type: 'held' });
        break;
      case 'hold_released':
        a.held = false;
        out({ ...base, type: 'released' });
        break;
      case 'policy_parked':
        a.parkedCalls.add(ev.call_id);
        out({ ...base, type: 'parked', callId: ev.call_id });
        break;
      case 'policy_verdict':
      case 'policy_withdrawn':
        if (a.parkedCalls.delete(ev.call_id)) out({ ...base, type: 'unparked', callId: ev.call_id });
        break;
      case 'spilled':
        out({ ...base, type: 'spilled', path: ev.path, lines: ev.lines });
        break;
      default:
        // policy_check, summarized, spill_overflow (5b); lease (the pool is its source, 8b).
        break;
    }
  }

  // -------------------------------------------------------------------------------------
  // Loop detection (7b) and active time (7c).

  /** The attempt's active time from its ledger rows (G325); 0 if the store cannot be read (logged). */
  #activeMs(attempt: number): number {
    try {
      return this.#ledger.activeMs(attempt);
    } catch (err) {
      log('error', 'esa: reading the attempt\'s active time failed', { attempt, err });
      return 0;
    }
  }

  /**
   * Feed the detector, in event order. A result that may have changed the tree waits for its hash (taken now, so it
   * is the tree right after the result); while one waits, later events queue behind it (G323).
   */
  #feed(a: Attempt, e: WorkerEvent, o: { activeMs?: number; hash?: boolean }): void {
    if (a.trip !== undefined) return;
    const obs: FeedObs = o.activeMs !== undefined ? { activeMs: o.activeMs } : {};
    this.#enqueue(a, o.hash === true ? this.#hash(a) : undefined, (hash) => {
      if (hash !== undefined) obs.treeHash = hash;
      this.#observe(a, e, obs);
    });
  }

  /** The pipeline root's tree hash, taken now; it rejects past TREE_HASH_TIMEOUT_MS. */
  #hash(a: Attempt): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<never>((_res, rej) => {
      timer = setTimeout(() => rej(new Error(`the tree hash took over ${TREE_HASH_TIMEOUT_MS} ms`)), TREE_HASH_TIMEOUT_MS);
      timer.unref?.();
    });
    let p: Promise<string>;
    try {
      p = this.#d.treeHash(a.spec.task.root);
    } catch (err) {
      p = Promise.reject(err);
    }
    return Promise.race([p, cap]).finally(() => clearTimeout(timer));
  }

  /**
   * Run `step` in event order: at once when nothing waits and no hash is pending, else queued behind the feeds
   * already waiting, with the hash (undefined when it failed or timed out: no observation, L6).
   */
  #enqueue(a: Attempt, hash: Promise<string> | undefined, step: (hash: string | undefined) => void): void {
    if (hash === undefined && a.queued === 0) {
      step(undefined);
      return;
    }
    a.queued += 1;
    a.feeding = a.feeding.then(async () => {
      try {
        let h: string | undefined;
        if (hash !== undefined) {
          try {
            h = await hash;
          } catch (err) {
            log('warn', 'esa: the tree hash failed; no observation of the tree', { attempt: a.spec.attemptId, root: a.spec.task.root, err });
          }
        }
        step(h);
      } finally {
        a.queued -= 1;
      }
    }).catch((err: unknown) => log('error', 'esa: feeding the loop detector failed', { attempt: a.spec.attemptId, err }));
  }

  /** Wait for the feed queue; false when the call's signal aborted first. */
  async #waitFeeds(a: Attempt, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<false>((res) => {
      onAbort = () => res(false);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([a.feeding.then(() => true as const), aborted]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  /** One launch's detector: its backstop counts from the attempt's active time at launch (P3). */
  #detector(spec: LaunchSpec): LoopDetector {
    return new LoopDetector(this.#d.config().loops, {
      artifactDir: spec.artifactDir, worktree: spec.worktree, activeMs: this.#activeMs(spec.attemptId),
    });
  }

  /** The attempts row has ended: its in-memory count goes (C1's router endings). */
  #rowEnded(attempt: number): void {
    this.#routerEndings.delete(attempt);
  }

  /** A fleet_handoff or fleet_escalate made while stopping: its summary (or reason) and pinned citations. */
  #keepTripNote(a: Attempt, tool: string, args: unknown, pinned: CitationGroup[]): void {
    if (tool !== 'fleet_handoff' && tool !== 'fleet_escalate') return;
    const x = isRecord(args) ? args : {};
    const text = tool === 'fleet_handoff' ? x.summary : x.reason;
    a.tripNote = { summary: typeof text === 'string' ? text : '', citations: pinned };
  }

  #observe(a: Attempt, e: WorkerEvent, obs: FeedObs): void {
    if (a.trip !== undefined) return;
    let t: LoopTrigger | null;
    try {
      t = a.loops.feed(e, obs);
    } catch (err) {
      log('error', 'esa: the loop detector failed', { attempt: a.spec.attemptId, type: e.type, err });
      return;
    }
    if (t !== null) this.#trip(a, 'loop', t);
  }

  /** 7c: past the budget (strictly), the attempt fails active-time (A4). */
  #checkBudget(a: Attempt, activeMs: number): void {
    if (a.trip !== undefined) return;
    let budget: number;
    try {
      budget = activeBudgetMs(a.spec.task, a.spec.type, this.#d.config().policy);
    } catch (err) {
      log('error', 'esa: reading the active-time budget failed', { attempt: a.spec.attemptId, err });
      return;
    }
    if (activeMs > budget) this.#trip(a, 'active-time', { activeMs, budget });
  }

  /**
   * A trip: the attempt is stopping (only fleet_handoff and the job's own handoff.md), the job is stopped once with
   * handoff 'model', and when the stop returns the engine gets the one attempt failure, with the stop's handoff.
   */
  #trip(a: Attempt, failure: 'loop' | 'active-time', why: unknown): void {
    if (a.trip !== undefined || a.job === undefined || !this.#current(a)) return;
    a.trip = failure;
    const task = a.spec.task.id;
    log('warn', `esa: ${failure === 'loop' ? 'a loop' : 'past the active-time budget'}; stopping the job for its handoff`,
      { attempt: a.spec.attemptId, task, job: a.job, why });
    const fail = (handoff: string | undefined): void => {
      if (!this.#current(a)) return;   // the row ended meanwhile (a cancel): nothing to fail
      this.#rowEnded(a.spec.attemptId);   // the failure ends the row
      const note = handoff ?? a.tripNote;
      this.#toEngine(a, note === undefined ? { kind: 'attempt-failed', task, failure } : { kind: 'attempt-failed', task, failure, handoff: note });
    };
    a.handle.stop({ handoff: 'model' }).then(
      (r) => fail(r.handoff),
      (err: unknown) => {
        log('error', 'esa: stopping a tripped job failed; the attempt fails with no handoff', { attempt: a.spec.attemptId, job: a.job, err });
        fail(undefined);
      },
    ).catch((err: unknown) => log('error', 'esa: failing a tripped attempt failed', { attempt: a.spec.attemptId, err }));
  }

  #snapshot(a: Attempt, s: JobSnapshot): void {
    if (a.ended) return;
    if (!this.#current(a)) {
      const terminal = TERMINAL.has(s.state);
      this.#retire(a, `a ${s.state} snapshot of a job whose attempt has ended; dropped`, !terminal);
      return;
    }
    if (TERMINAL.has(s.state)) {
      if (s.result === undefined && (s.state === 'stopped' || s.state === 'cancelled')) {
        this.#awaitResult(a, s);   // G202: ESA's end() sets the result after this snapshot
        return;
      }
      this.#end(a, s);
      return;
    }
    if (s.state === 'waiting_input' && s.question !== undefined) {
      const q = s.question;
      if (q.from === 'harness') {   // R15, G39: fleetd answers it; no park, no engine question
        this.#answerHarness(a, q);
        return;
      }
      a.questionParked = true;
      if (a.asked.has(q.id)) return;
      a.asked.add(q.id);
      const citations = this.#pinnedFor(a, 'ask_parent');
      this.#forgetAsks(a);
      this.#toEngine(a, { kind: 'question', task: a.spec.task.id, question: q.text, citations });
      return;
    }
    // The answer delivered: the park ends at the next running snapshot (ESA goes `paused` first; §0).
    if (s.state === 'running') a.questionParked = false;
  }

  #end(a: Attempt, s: JobSnapshot): void {
    a.ended = true;
    this.#clearResultWait(a);
    if (a.job !== undefined && this.#byJob.get(a.job) === a) this.#byJob.delete(a.job);
    this.#recEnd(a);
    const r = s.result ?? this.#noResult(a, s);
    a.endError = r.error;
    if (a.trip !== undefined) {
      // 7b L4: stopping; the stop's return is the attempt's outcome, not this ending. An endpoint failure still
      // tells the monitor; a result tool's note is kept for the failure (when the stop returns no handoff).
      if (r.ended_by === 'error' && r.error !== undefined && (r.error.class === 'router' || r.error.class === 'auth')) this.#report(r.error);
      const tool = 'result_tool' in r ? r.result_tool : undefined;
      if (tool !== undefined && 'result' in r) this.#keepTripNote(a, tool, r.result, this.#pinnedFor(a, tool));
      log('info', 'esa: a job ended while its trip stops it; the ending is not the outcome', { attempt: a.spec.attemptId, job: s.id, ended_by: r.ended_by });
      return;
    }
    const task = a.spec.task.id;
    const handoff = this.#handoffOf(a, r.handoff);
    if (r.ended_by === 'error' && (r.error?.class === 'router' || r.error?.class === 'auth')) {
      const ev = this.#outage(a, r.error, handoff);
      if (ev.kind !== 'outage') this.#rowEnded(a.spec.attemptId);
      this.#toEngine(a, ev);
      return;
    }
    // G2: the cancel that answered a harness question is the attempt failure, not fleetd's own act.
    if (r.ended_by === 'cancel' && a.harness.cancelled) {
      this.#rowEnded(a.spec.attemptId);
      this.#toEngine(a, failedHarness(task, handoff));
      return;
    }
    const tool = 'result_tool' in r ? r.result_tool : undefined;
    const used: JobResult = handoff === r.handoff || handoff === undefined ? r : { ...r, handoff };
    // Always the pinned groups for a result (never undefined, so endingToEvent never falls back to the raw arguments).
    const ev = endingToEvent(task, used, tool === undefined ? undefined : this.#pinnedFor(a, tool),
      tool === 'fleet_answer' ? this.#answerOf(a) : undefined);
    if (ev !== null) {
      this.#rowEnded(a.spec.attemptId);   // a handoff, an escalation or an attempt failure ends the row
      this.#toEngine(a, ev);
    }
  }

  /** D-P19(7): the question the task answers and its stored rung, never guessed; why not, when it is not a model rung. */
  #answerOf(a: Attempt): AnswerOf {
    const trigger = a.spec.task.trigger as Record<string, unknown> | null | undefined;
    const q = isRecord(trigger) ? trigger.question : undefined;
    if (typeof q !== 'number') return 'its task answers no question';
    const rung = this.#d.store.questions.get(q)?.rung;
    return rung === 'judge' || rung === 'fable' ? { question: q, by: rung } : `question ${q}'s rung is ${rung ?? 'unknown'}, not a model rung`;
  }

  /**
   * The job's first sign of work (a tool_result or text): a replacement's carried handoff has been handed on, so the
   * row's copy is cleared and a later restart builds from this job's transcripts (R1).
   */
  #progress(a: Attempt): void {
    if (a.progressed) return;
    a.progressed = true;
    if (a.spec.replacement && this.#current(a)) this.#clearHandoff(a.spec.attemptId, a.spec.handoff);
  }

  /** A replacement that made no progress hands on the note it carried, not ESA's fallback over an idle session. */
  #handoffOf(a: Attempt, handoff: string | undefined): string | undefined {
    return a.spec.replacement && !a.progressed && a.spec.handoff !== undefined ? a.spec.handoff : handoff;
  }

  /**
   * A router or auth ending (N5, O1, C1): the monitor told (canLaunch read first: the report can take it down); an
   * outage with the handoff on the running row, or at the cap of router endings while it could launch, an attempt
   * failure.
   */
  #outage(a: Attempt, err: JobError, handoff: string | undefined): EngineEvent {
    const id = a.spec.attemptId;
    let up = false;
    if (err.class === 'router') {
      try {
        up = this.#d.monitor.canLaunch();
      } catch (e) {
        log('error', 'esa: canLaunch threw', { err: e });
      }
    }
    this.#report(err);
    if (up) {
      const n = (this.#routerEndings.get(id) ?? 0) + 1;
      if (n >= ROUTER_ENDINGS_CAP) {
        this.#rowEnded(id);
        log('warn', 'esa: repeated router endings while the router is up; the attempt fails', { attempt: id, endings: n });
        return failedHarness(a.spec.task.id, handoff);
      }
      this.#routerEndings.set(id, n);
    }
    if (handoff !== undefined) this.#setHandoff(id, handoff);
    return { kind: 'outage', task: a.spec.task.id };
  }

  #setHandoff(attempt: number, handoff: string): void {
    try {
      this.#d.store.attempts.setHandoff(attempt, handoff);
    } catch (err) {
      log('error', 'esa: writing the attempt\'s handoff failed', { attempt, err });
    }
  }

  /** Only while the row still holds the handoff this launch carried: an ending replayed at bind may have written a newer one. */
  #clearHandoff(attempt: number, carried: string | undefined): void {
    try {
      const cur = this.#d.store.attempts.get(attempt)?.handoff;
      if (cur === null || cur === undefined || cur !== carried) return;
      this.#d.store.attempts.setHandoff(attempt, null);
    } catch (err) {
      log('error', 'esa: clearing the attempt\'s handoff failed', { attempt, err });
    }
  }

  /** G202: wait for the snapshot carrying the result; past RESULT_WAIT_MS end by this one's state. */
  #awaitResult(a: Attempt, s: JobSnapshot): void {
    if (a.resultWait !== undefined) return;
    const t = setTimeout(() => {
      a.resultWait = undefined;
      if (a.ended) return;
      log('warn', 'esa: no result followed a terminal snapshot; ending by its state', { attempt: a.spec.attemptId, job: s.id, state: s.state });
      try {
        if (this.#current(a)) this.#end(a, s);
        else this.#retire(a, `a ${s.state} job whose attempt has ended`, false);
      } catch (err) {
        log('error', 'esa: ending a job by its state failed', { attempt: a.spec.attemptId, job: s.id, err });
      }
    }, RESULT_WAIT_MS);
    t.unref?.();
    a.resultWait = t;
  }

  #clearResultWait(a: Attempt): void {
    if (a.resultWait === undefined) return;
    clearTimeout(a.resultWait);
    a.resultWait = undefined;
  }

  /**
   * G1 (G203): answer the harness question 'cancel', outside ESA's emit, at each of its snapshots until ESA says it
   * was answered (before askHarness sets its waiter a reply comes back 'queued'). One reply in flight at a time; a
   * snapshot meanwhile sends one more if that reply was not the answer.
   */
  #answerHarness(a: Attempt, q: PendingQuestion): void {
    const h = a.harness;
    h.cancelled = true;
    if (h.answered.has(q.id)) return;
    if (h.inFlight) {
      h.again = true;
      return;
    }
    const job = a.job;
    if (job === undefined) return;
    h.inFlight = true;
    h.again = false;
    const send = async (): Promise<void> => {
      let answered = false;
      try {
        const r = await this.#d.esa.reply(job, HARNESS_ANSWER);
        answered = r.status === 'answered';
      } catch (err) {
        log('warn', 'esa: answering a harness question failed', { attempt: a.spec.attemptId, job, question: q.id, err });
      }
      h.inFlight = false;
      if (answered) {
        h.answered.add(q.id);
        return;
      }
      if (h.again && !a.ended) this.#answerHarness(a, q);
    };
    setImmediate(() => { void send(); });
  }

  /** The launch is over: the recorder ends the attempt, or only this launch's job while another launch of it lives. */
  #recEnd(a: Attempt): void {
    try { a.cleanup?.(); } catch (e) { log('warn', 'esa: the Gradle scratch could not be removed', { task: a.spec.task.id, error: String(e) }); }
    if (!this.#recording.delete(a)) return;
    const now = this.#d.clock.now();
    for (const x of this.#recording) {
      if (x.spec.attemptId !== a.spec.attemptId) continue;
      if (a.job !== undefined) this.#rec.endJob(a.spec.attemptId, a.job, now);
      return;
    }
    this.#rec.end(a.spec.attemptId, now);
  }

  /**
   * A terminal snapshot that carries no result, ended by its state: a done or failed one (ESA sets the result
   * first for those), or a stopped or cancelled one whose result never followed (G202, RESULT_WAIT_MS).
   */
  #noResult(a: Attempt, s: JobSnapshot): JobResult {
    log('warn', 'esa: a terminal snapshot with no result', { attempt: a.spec.attemptId, job: s.id, state: s.state });
    const base = { job: s.id, kind: s.kind, sessions: s.session };
    if (s.state === 'cancelled') return { ...base, ended_by: 'cancel' };
    if (s.state === 'stopped') return { ...base, ended_by: 'stop' };
    return { ...base, ended_by: 'error', error: { class: 'harness', message: s.error ?? `the job is ${s.state} with no result` } };
  }
}
