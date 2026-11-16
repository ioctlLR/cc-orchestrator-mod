// An ESA job's ending as the engine event it means (STEP-2-PLAN §2.2 "Ending map", §3 1c; DESIGN §2a X6, R3,
// R11; §4 Escalation; §5 Endpoint outage), and the event recorder (below). endingToEvent is pure; its table is
// pinned in test/esa/backend-endings.test.ts (N1):
//
//   result + fleet_handoff   → handoff  { outcome, summary, citations, review? }  (the call's arguments)
//   result + fleet_escalate  → escalate { reason, citations, to? }
//   result + fleet_verdict   → verdict  (the call's arguments, notes_kind folded into notes: verdictInput; D-P19(2))
//   result + fleet_answer    → answer   { question, answer, by } with the caller's stored rung; none → attempt-failed
//                              'harness' (D-P19(7))
//   no_result, session_cap   → attempt-failed with that failure and the ending's handoff
//   error, class harness     → attempt-failed 'harness' with the ending's handoff
//   error, class router|auth → outage (no attempt used; the backend tells the monitor)
//   stop, cancel             → null (fleetd's own acts already moved the task)
//
// With `pinned` (the gate's pinned groups from the check that allowed the result call, G181) a handoff's or an
// escalation's citations are those, not the raw arguments. A handoff's next_steps has no place in the engine's
// event (G95). Left open by the plan and decided here: a result naming a tool fleetd did not offer, and an
// `error` with no class, are attempt failures of class harness (they use an attempt, as a dying process does).
//
// EventRecorder (5b; STEP-2-PLAN §3 5b; DESIGN §2a X11, X12, R7, R14; §5; §8; G52, G184, G210–G218): every
// JobEvent of a live attempt into the store. The rules (S sessions, T tool_calls, L the ledger, A1 spills) are
// pinned in the header of test/esa/events.test.ts. In short:
//   session_start → a sessions row per (job, ESA session), the attempt's manifests with no session attached to it;
//   session_end ends it. tool_result fills the gate's tool_calls row of (attempt, call_id), or writes one with
//   verdict 'engine' when nothing wrote one (pi refused the call before the hook); a second result of a call
//   writes nothing. Ledger spans: request, tool (with duration_ms), hold, park, lease-wait; summarized and
//   spill-overflow as instants. spilled → an artifacts row (kind 'spill') for a regular file directly in the
//   artifact dir of at most ARTIFACT_MAX_BYTES; a larger one (a worker can truncate a spill to any size) is never
//   read: it is a spill-too-large instant with detail { path, bytes, cap } instead.
//   A lease wait (L5): an attempt with no open hold or park (of any of its jobs) waits while its model waits (from
//   `waiting`, or from begin, a release or a park's end while the model waits) until granted, released or lost, or
//   until a hold or park of it opens, so a wait never overlaps them. lease() is the pool's (ESA emits none per job).
//   Holds and parks are kept per job: endJob(attempt, job) closes one job's spans and sessions (a launch that ends
//   while a replacement of the same attempt lives); end() closes every open row (closed_by 'end') and session, and
//   after it nothing is recorded until a new begin(). A call with no result is forgotten at its session's end.
// State is in memory per live attempt (a restart's open rows are 8b's, G59). Nothing throws out of record, lease,
// begin or end: a store failure is logged and that event is lost. Decided here: a span closed by a time before its
// start (two clocks) ends at its start; a second begin() of a live attempt keeps its state (a replacement while the
// first job lives, L8); a wait opened by the pool has no session; an 'engine' row starts at its tool_call's time.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JobEvent, JobResult, LeaseEvent } from 'external-subagents/core';
import type { CitationGroup, Decision, Outcome, TaskId } from '../domain.ts';
import { ARTIFACT_MAX_BYTES } from '../ports/artifacts.ts';
import { LedgerRepo, type LedgerKind } from '../store/ledger.ts';
import { ManifestRepo } from '../store/manifests.ts';
import type { Store } from '../store/store.ts';
import type { EngineEvent, VerdictNotes } from '../templates/engine.ts';
import { verdictInput } from './result-tools.ts';
import { log } from '../util/log.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function failed(task: TaskId, failure: 'no_result' | 'session_cap' | 'harness', handoff: string | undefined): EngineEvent {
  return handoff === undefined ? { kind: 'attempt-failed', task, failure } : { kind: 'attempt-failed', task, failure, handoff };
}

/** A fleet_answer's question and its stored model rung, or why there is none (D-P19(7)). */
export type AnswerOf = { question: number; by: 'judge' | 'fable' } | string;

export function endingToEvent(task: TaskId, r: JobResult, pinned?: CitationGroup[], answer?: AnswerOf): EngineEvent | null {
  switch (r.ended_by) {
    case 'result': {
      const tool = 'result_tool' in r ? r.result_tool : undefined;
      const args = 'result' in r && isRecord(r.result) ? r.result : {};
      const citations = pinned ?? (Array.isArray(args.citations) ? (args.citations as CitationGroup[]) : []);
      if (tool === 'fleet_handoff') {
        const ev: Extract<EngineEvent, { kind: 'handoff' }> = {
          kind: 'handoff', task, outcome: args.outcome as Outcome, summary: String(args.summary ?? ''), citations,
        };
        if (args.review === 'accept' || args.review === 'changes') ev.review = args.review;
        return ev;
      }
      if (tool === 'fleet_escalate') {
        return { kind: 'escalate', task, reason: String(args.reason ?? ''), citations, ...(args.to === 'fable' || args.to === 'user' ? { to: args.to } : {}) };
      }
      if (tool === 'fleet_verdict') {
        const x = verdictInput(args);
        return {
          kind: 'verdict', task, decision: x.decision as Decision, notes: (x.notes ?? '') as VerdictNotes, citations,
          ...(typeof x.target === 'string' ? { target: x.target } : {}),
          ...(Array.isArray(x.revised) ? { revised: x.revised as CitationGroup[] } : {}),
          ...(typeof x.carry_snapshot === 'boolean' ? { carry_snapshot: x.carry_snapshot } : {}),
          ...(typeof x.rollback_to === 'string' ? { rollback_to: x.rollback_to } : {}),
          ...(typeof x.user_only === 'boolean' ? { user_only: x.user_only } : {}),
          ...(Array.isArray(x.defects) ? { defects: x.defects as string[] } : {}),
        };
      }
      if (tool === 'fleet_answer') {
        // D-P19(7): who answered is the question's stored rung, resolved by the caller; none fails the attempt (harness).
        if (typeof answer !== 'object') {
          log('error', `esa: a fleet_answer fleetd cannot take: ${answer ?? 'no question was resolved'}`, { task });
          return failed(task, 'harness', `fleetd could not take this fleet_answer: ${answer ?? 'no question was resolved'}`);
        }
        return { kind: 'answer', question: answer.question, answer: args.answer, by: answer.by };
      }
      log('warn', 'esa: a result from a tool fleetd did not offer; an attempt failure', { task, tool });
      return failed(task, 'harness', r.handoff);
    }
    case 'no_result':
    case 'session_cap':
      return failed(task, r.ended_by, r.handoff);
    case 'error':
      if (r.error?.class === 'router' || r.error?.class === 'auth') return { kind: 'outage', task };
      return failed(task, 'harness', r.handoff);
    case 'stop':
    case 'cancel':
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The event recorder.

export interface RecordCtx { attemptId: number; task: TaskId; model: string; artifactDir: string }

/** What lease() reads of a LeaseEvent; the pool's granted, released and lost carry nothing else. */
export type LeaseFact = { type: LeaseEvent['type']; position?: number };

interface Span { id: number; started: number }

interface Live {
  ctx: RecordCtx;
  /** sessionKey(job, session) → its sessions row. */
  sessions: Map<string, { id: number; ended: boolean; job: string }>;
  /** call_id → the tool_call, until its result or its session's end (an 'engine' row's input). */
  calls: Map<string, { input: unknown; at: number; job: string; session: string }>;
  /** job → its open hold. */
  holds: Map<string, Span & { heldAt: boolean }>;
  /** sessionKey(job, call_id) → its open park. */
  parks: Map<string, Span & { job: string }>;
  wait: Span | null;
}

const sessionKey = (job: string, x: number | string): string => `${job}\0${x}`;

export class EventRecorder {
  readonly #store: Store;
  readonly #ledger: LedgerRepo;
  readonly #manifests: ManifestRepo;
  readonly #live = new Map<number, Live>();
  /** Models whose lease is being waited for, with the latest queue position. */
  readonly #waiting = new Map<string, { position?: number }>();

  constructor(d: { store: Store }) {
    this.#store = d.store;
    this.#ledger = new LedgerRepo(d.store);
    this.#manifests = new ManifestRepo(d.store);
  }

  /** The attempt is live; a wait opens at once if its model is being waited for. A live attempt keeps its state. */
  begin(ctx: RecordCtx, at: number): void {
    this.#safely('begin', ctx.attemptId, () => {
      if (this.#live.has(ctx.attemptId)) return;
      const l: Live = { ctx: { ...ctx }, sessions: new Map(), calls: new Map(), holds: new Map(), parks: new Map(), wait: null };
      this.#live.set(ctx.attemptId, l);
      this.#maybeWait(l, at);
    });
  }

  record(attemptId: number, ev: JobEvent): void {
    this.#safely('record', attemptId, () => {
      const l = this.#live.get(attemptId);
      if (l === undefined) return;
      const at = Date.parse(ev.at);
      if (!Number.isFinite(at)) {
        log('warn', 'recorder: an event with no valid time; dropped', { attempt: attemptId, type: ev.type, at: ev.at });
        return;
      }
      this.#event(l, ev, at);
    });
  }

  lease(model: string, ev: LeaseFact, at: number): void {
    this.#safely('lease', undefined, () => {
      if (!Number.isFinite(at)) return;
      switch (ev.type) {
        case 'waiting':
          this.#waiting.set(model, ev.position === undefined ? {} : { position: ev.position });
          for (const l of this.#live.values()) if (l.ctx.model === model) this.#maybeWait(l, at);
          break;
        case 'granted':
        case 'released':
        case 'lost':
          this.#waiting.delete(model);
          for (const l of this.#live.values()) if (l.ctx.model === model) this.#closeWait(l, at, ev.type);
          break;
        default:
          break;   // wanted: the scheduler's (8b)
      }
    });
  }

  /** One job of a live attempt is over (another lives on): its hold, parks, sessions and pending calls end. */
  endJob(attemptId: number, job: string, at: number): void {
    const l = this.#live.get(attemptId);
    if (l === undefined) return;
    this.#endWhere(l, at, (j) => j === job);
    this.#safely('endJob', attemptId, () => this.#maybeWait(l, at));
  }

  /** Over for fleetd: every open row closed (closed_by 'end'), every open session ended. */
  end(attemptId: number, at: number): void {
    const l = this.#live.get(attemptId);
    if (l === undefined) return;
    this.#live.delete(attemptId);
    this.#endWhere(l, at, () => true);
    if (l.wait !== null) {
      const w = l.wait;
      l.wait = null;
      this.#safely('end', attemptId, () => this.#close(w, at, { closed_by: 'end' }));
    }
  }

  // -------------------------------------------------------------------------------------

  #endWhere(l: Live, at: number, mine: (job: string) => boolean): void {
    const attempt = l.ctx.attemptId;
    const close = (s: Span): void => this.#safely('end', attempt, () => this.#close(s, at, { closed_by: 'end' }));
    for (const [job, h] of l.holds) if (mine(job)) { l.holds.delete(job); close(h); }
    for (const [key, p] of l.parks) if (mine(p.job)) { l.parks.delete(key); close(p); }
    for (const [id, c] of l.calls) if (mine(c.job)) l.calls.delete(id);
    for (const s of l.sessions.values()) {
      if (s.ended || !mine(s.job)) continue;
      s.ended = true;
      this.#safely('end', attempt, () => this.#store.attempts.endSession(s.id, at));
    }
  }

  #safely(what: string, attempt: number | undefined, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log('error', `recorder: ${what} failed`, { attempt, err });
    }
  }

  #session(l: Live, ev: JobEvent): number | null {
    return l.sessions.get(sessionKey(ev.job, ev.session))?.id ?? null;
  }

  #open(l: Live, ev: JobEvent | null, kind: LedgerKind, at: number, o: { call_id?: string; detail?: Record<string, unknown> } = {}): Span {
    const id = this.#ledger.add({
      attempt: l.ctx.attemptId, session: ev === null ? null : this.#session(l, ev), kind, started_at: at, ended_at: null,
      call_id: o.call_id ?? null, detail: o.detail ?? {},
    });
    return { id, started: at };
  }

  #instant(l: Live, ev: JobEvent, kind: LedgerKind, start: number, end: number, o: { call_id?: string; detail?: Record<string, unknown> }): void {
    this.#ledger.add({
      attempt: l.ctx.attemptId, session: this.#session(l, ev), kind, started_at: start, ended_at: end,
      call_id: o.call_id ?? null, detail: o.detail ?? {},
    });
  }

  #close(s: Span, at: number, patch: Record<string, unknown> = {}): void {
    this.#ledger.close(s.id, Math.max(at, s.started), patch);
  }

  /** An eligible attempt (no open hold, park or wait) on a model being waited for starts waiting. */
  #maybeWait(l: Live, at: number): void {
    const w = this.#waiting.get(l.ctx.model);
    if (w === undefined || l.wait !== null || l.holds.size > 0 || l.parks.size > 0) return;
    l.wait = this.#open(l, null, 'lease-wait', at, { detail: { model: l.ctx.model, ...(w.position !== undefined ? { position: w.position } : {}) } });
  }

  #closeWait(l: Live, at: number, by: string): void {
    if (l.wait === null) return;
    const w = l.wait;
    l.wait = null;
    this.#close(w, at, { closed_by: by });
  }

  #event(l: Live, ev: JobEvent, at: number): void {
    const attempt = l.ctx.attemptId;
    switch (ev.type) {
      case 'session_start': {
        const key = sessionKey(ev.job, ev.session);
        if (l.sessions.has(key)) return;
        const id = this.#store.attempts.addSession(attempt, { esa_job: ev.job, conversation_id: ev.conversation_id });
        l.sessions.set(key, { id, ended: false, job: ev.job });
        this.#manifests.attachSession(attempt, id);
        return;
      }
      case 'session_end': {
        const key = sessionKey(ev.job, ev.session);
        for (const [id, c] of l.calls) if (c.session === key) l.calls.delete(id);
        const s = l.sessions.get(key);
        if (s === undefined || s.ended) return;
        s.ended = true;
        this.#store.attempts.endSession(s.id, at);
        return;
      }
      case 'tool_call':
        l.calls.set(ev.call_id, { input: ev.input, at, job: ev.job, session: sessionKey(ev.job, ev.session) });
        return;
      case 'tool_result': {
        const call = l.calls.get(ev.call_id);
        l.calls.delete(ev.call_id);
        const session = this.#session(l, ev);
        const fill = { result: ev.result, is_error: ev.is_error, ended_at: at, session };
        if (this.#store.attempts.fillToolResult(attempt, ev.call_id, fill) === 0) {
          if (this.#store.attempts.hasToolCall(attempt, ev.call_id)) {
            log('warn', 'recorder: a second result of a call; ignored', { attempt, call_id: ev.call_id });
            return;
          }
          // T2: pi refused the call before the hook (a spill overflow, an unknown tool): nothing wrote a row.
          this.#store.attempts.recordToolCall({
            attempt, ...(session !== null ? { session } : {}), tool: ev.tool, input: call?.input ?? null, verdict: 'engine',
            result: ev.result, is_error: ev.is_error, call_id: ev.call_id, started_at: call?.at ?? at, ended_at: at,
          });
        }
        const d = ev.duration_ms;
        if (typeof d === 'number' && Number.isFinite(d) && d >= 0) {
          this.#instant(l, ev, 'tool', at - d, at, { call_id: ev.call_id, detail: { tool: ev.tool } });
        }
        return;
      }
      case 'model_request': {
        const start = Date.parse(ev.started_at);
        const d = ev.duration_ms;
        if (!Number.isFinite(start) || typeof d !== 'number' || !Number.isFinite(d) || d < 0) return;
        this.#instant(l, ev, 'request', start, start + d, {
          detail: { purpose: ev.purpose, status: ev.status, ...(ev.conversation_id !== undefined ? { conversation_id: ev.conversation_id } : {}) },
        });
        return;
      }
      case 'hold':
        if (l.holds.has(ev.job)) return;
        this.#closeWait(l, at, 'hold');
        l.holds.set(ev.job, { ...this.#open(l, ev, 'hold', at, { detail: { keep_lease: ev.keep_lease } }), heldAt: false });
        return;
      case 'held': {
        const h = l.holds.get(ev.job);
        if (h === undefined || h.heldAt) return;
        h.heldAt = true;
        this.#ledger.patch(h.id, { held_at: at });
        return;
      }
      case 'hold_released': {
        const h = l.holds.get(ev.job);
        if (h === undefined) return;
        l.holds.delete(ev.job);
        this.#close(h, at);
        this.#maybeWait(l, at);
        return;
      }
      case 'policy_parked': {
        const key = sessionKey(ev.job, ev.call_id);
        if (l.parks.has(key)) return;
        this.#closeWait(l, at, 'park');
        l.parks.set(key, { ...this.#open(l, ev, 'park', at, { call_id: ev.call_id, detail: { tool: ev.tool } }), job: ev.job });
        return;
      }
      case 'policy_verdict':
        this.#unpark(l, sessionKey(ev.job, ev.call_id), at, { outcome: ev.allow ? 'allow' : 'deny', ...(ev.reason !== undefined ? { reason: ev.reason } : {}) });
        return;
      case 'policy_withdrawn':
        this.#unpark(l, sessionKey(ev.job, ev.call_id), at, { outcome: 'withdrawn', why: ev.why });
        return;
      case 'summarized':
        this.#instant(l, ev, 'summarized', at, at, { detail: { passes: ev.passes, input_tokens: ev.input_tokens, path: ev.path } });
        return;
      case 'spill_overflow':
        this.#instant(l, ev, 'spill-overflow', at, at, { detail: { path: ev.path } });
        return;
      case 'spilled':
        this.#spilled(l, ev, ev.path, at);
        return;
      default:
        return;   // text, thinking, policy_check, lease: nothing in the store (R14: no text of the summarizer either)
    }
  }

  #unpark(l: Live, key: string, at: number, patch: Record<string, unknown>): void {
    const p = l.parks.get(key);
    if (p === undefined) return;
    l.parks.delete(key);
    this.#close(p, at, patch);
    this.#maybeWait(l, at);
  }

  /**
   * A1: an artifacts row for a regular file directly in the artifact dir; a symlink, a FIFO, a missing file: none.
   * Past ARTIFACT_MAX_BYTES (at the fstat, or while reading: it grew) nothing more is read, and the spill is a
   * spill-too-large instant { path, bytes, cap } (bytes: the size seen) instead of an artifacts row (not ESA's
   * spill_overflow, which is its own kind).
   */
  #spilled(l: Live, ev: JobEvent, file: string, at: number): void {
    const skip = (why: string): void => log('warn', `recorder: a spill not recorded: ${why}`, { attempt: l.ctx.attemptId, path: file });
    const tooBig = (bytes: number): void => {
      skip(`larger than ${ARTIFACT_MAX_BYTES} bytes`);
      this.#instant(l, ev, 'spill-too-large', at, at, { detail: { path: file, bytes, cap: ARTIFACT_MAX_BYTES } });
    };
    const dir = path.resolve(l.ctx.artifactDir);
    const p = path.resolve(file);
    if (path.dirname(p) !== dir) return skip('not directly in the artifact dir');
    try {
      if (fs.realpathSync(path.dirname(p)) !== fs.realpathSync(dir)) return skip('its directory resolves elsewhere');
    } catch {
      return skip('its directory is missing');
    }
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st === undefined) return skip('missing');
    if (!st.isFile()) return skip('not a regular file');
    if (st.size > ARTIFACT_MAX_BYTES) return tooBig(st.size);
    const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let bytes = 0;
    const hash = crypto.createHash('sha256');
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) return skip('replaced while it was read');
      if (fst.size > ARTIFACT_MAX_BYTES) return tooBig(fst.size);
      const buf = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        bytes += n;
        if (bytes > ARTIFACT_MAX_BYTES) return tooBig(bytes);
        hash.update(buf.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
    this.#store.artifacts.put({ task: l.ctx.task, name: path.basename(p), path: p, kind: 'spill', bytes, sha256: hash.digest('hex') });
  }
}
