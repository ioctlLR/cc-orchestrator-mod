// Sub-item 4e: the control-protocol host for one `claude -p` process (STEP-2-PLAN §2.8 4e; §3 Item 4 → 4e).
// It writes the process's stdin (initialize, hook answers, user turns, interrupt) and reads the control frames 4b's
// StreamReader hands over as `{ kind: 'control' }` facts. The contract, rule by rule, is the header of
// test/anthropic/control.test.ts. Stub: the implementer fills it in.
//
// Seams changed from §2.8's sketch (gaps listed in the test header):
// - no `timers` option: `Clock` already carries setTimeout/clearTimeout (no `Timers` type exists in src/);
// - `onControl` takes a `ControlFrame` (4b's control fact), not `unknown`; a frame of the wrong shape is logged;
// - `turnEnded()` added: 4h calls it on each `result` fact, so turns can be paced from the previous turn's result;
// - `secrets` and `log` added: every log line and every error the host returns is redacted with `secrets`;
// - `maxPending` added (G458's cap on unanswered callbacks, default MAX_PENDING).

import type { Writable } from 'node:stream';
import type { ControlFrame } from './frames.ts';
import { redact } from './redact.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log as defaultLog, type LogLevel } from '../util/log.ts';

/** The one callback id fleetd registers (DESIGN §11a). */
export const HOOK_CALLBACK_ID = 'fleet-pre';
/** The declared hook timeout in seconds, the engine's maximum (DESIGN §13). */
export const HOOK_TIMEOUT_S = 2147483;
/** `initialize()` rejects when no response arrives within this (STEP-2-PLAN 4e). */
export const INITIALIZE_TIMEOUT_MS = 30_000;
/** G458: the most characters of an unknown frame kept in a log line (after redaction). */
export const LOG_KEEP = 2048;
/** G458: the most unanswered callbacks (parked, waiting on their delay, or held); a further one is denied at once
 *  without onHook, rule `claude.internal`. */
export const MAX_PENDING = 64;
/** G464: a hook_callback whose tool_input nests deeper than this is malformed (one deny, rule `claude.internal`, no
 *  onHook); JSON.stringify overflows near 4000 levels, and no tool input legitimately nests this deep. Proposed. */
export const MAX_INPUT_DEPTH = 256;

/** A `hook_callback` as the host hands it to the gate: the raw tool name (`mcp__fleet__…` mapped by 4d at the
 *  gate) and the raw input. `requestId` is the frame's `request_id`; `toolUseId` is `request.input.tool_use_id`.
 *  A callback with no input, a tool_input that is not a plain object (or nests past MAX_INPUT_DEPTH), no tool_name
 *  or no tool_use_id is malformed: one deny for its request_id, a log line, no onHook. */
export interface HookCall { requestId: string; toolUseId: string; tool: string; input: Record<string, unknown> }
export type HookAnswer = { allow: true } | { allow: false; reason: string };

export interface InitializeResult { hooksApplied: boolean; tokenSource?: string; apiProvider?: string }

export type ControlLog = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export interface ControlHostOptions {
  /** The child's stdin: one JSON frame per line. */
  stdin: Writable;
  /** The gate's check for one call. May stay pending however long (a park); `signal` aborts on `close()`. */
  onHook(c: HookCall, signal: AbortSignal): Promise<HookAnswer>;
  /** 4g's pacing in ms, sampled when a verdict arrives and when `turn()` is called. */
  delay(): number;
  clock: Clock;
  /** The token's forms (redact.ts's `secretForms`), cut from every log line and returned error. */
  secrets?: readonly string[];
  /** Default: util/log.ts's `log`. */
  log?: ControlLog;
  /** Default MAX_PENDING. */
  maxPending?: number;
}

export type Priority = 'now' | 'next';

/** The fixed reasons fleetd writes for denies it makes itself; none echoes anything from the frame. */
const REASON_INTERNAL = 'fleet: internal error checking this call; denied (claude.internal)';
const REASON_UNKNOWN = 'fleet: hook callback not known to fleetd; denied (claude.unknown-callback)';
const REASON_MALFORMED = 'fleet: malformed hook callback; denied (claude.internal)';
const REASON_DUPLICATE = 'fleet: duplicate hook callback request id; denied (claude.internal)';
const REASON_CAP = 'fleet: too many unanswered hook callbacks; denied (claude.internal)';
const UNSUPPORTED_ERROR = 'fleetd does not handle this control request';
/** The most characters of a request id kept in a log line. */
const ID_KEEP = 128;

const REASON_STOP = 'fleet: the agent is being stopped; denied (claude.stop)';

type Rule = 'claude.internal' | 'claude.unknown-callback' | 'claude.stop';

interface PendingCall {
  call: HookCall;
  ac: AbortController;
  /** The delay timer, while the verdict waits on it. */
  timer?: TimerHandle;
  /** A second callback reused this request_id: whatever the verdict, this call is answered deny (fail closed). */
  forceDeny?: boolean;
}

type Due = { kind: 'answer'; requestId: string; answer: HookAnswer } | { kind: 'turn'; frame: Record<string, unknown> };

interface QueuedTurn { frame: Record<string, unknown>; deadline: number }

interface Waiter { resolve(v: unknown): void; reject(e: Error): void }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isObj(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Whether `v` nests deeper than `max` levels (the value itself is level 1). Iterative, so any depth is safe. */
function deeperThan(v: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[v, 1]];
  for (let job = stack.pop(); job !== undefined; job = stack.pop()) {
    const [x, d] = job;
    if (typeof x !== 'object' || x === null) continue;
    if (d > max) return true;
    for (const c of Array.isArray(x) ? x : Object.values(x)) {
      if (typeof c === 'object' && c !== null) stack.push([c, d + 1]);
    }
  }
  return false;
}

export class ControlHost {
  readonly #stdin: Writable;
  readonly #onHook: ControlHostOptions['onHook'];
  readonly #delay: () => number;
  readonly #clock: Clock;
  readonly #secrets: readonly string[];
  readonly #log: ControlLog;
  readonly #maxPending: number;

  #seq = 0;
  #initState: 'none' | 'pending' | 'ready' | 'failed' = 'none';
  #init?: { id: string; timer: TimerHandle; resolve(r: InitializeResult): void; reject(e: Error): void };
  readonly #interrupts = new Map<string, Waiter>();
  readonly #pending = new Map<string, PendingCall>();
  #closed = false;
  #held = false;
  #heldQueue: Due[] = [];
  #nextQueue: QueuedTurn[] = [];
  #nextTimer?: TimerHandle;
  #resultSinceLastTurn = false;
  #lastResultAt = 0;
  #badDelayLogged = false;

  constructor(o: ControlHostOptions) {
    this.#stdin = o.stdin;
    this.#onHook = o.onHook;
    this.#delay = o.delay;
    this.#clock = o.clock;
    this.#secrets = o.secrets ?? [];
    this.#log = o.log ?? defaultLog;
    this.#maxPending = o.maxPending ?? MAX_PENDING;
  }

  /** Writes `initialize` (the first frame) and resolves from its response; rejects on an error response or after
   *  INITIALIZE_TIMEOUT_MS. */
  initialize(): Promise<InitializeResult> {
    if (this.#closed) return Promise.reject(new Error('control host: initialize() after close()'));
    if (this.#initState !== 'none') return Promise.reject(new Error('control host: initialize() called twice'));
    this.#initState = 'pending';
    const id = this.#newId('init');
    return new Promise<InitializeResult>((resolve, reject) => {
      const timer = this.#clock.setTimeout(() => {
        this.#failInit(`control host: no initialize response in ${INITIALIZE_TIMEOUT_MS} ms`);
      }, INITIALIZE_TIMEOUT_MS);
      this.#init = { id, timer, resolve, reject };
      this.#write({ type: 'control_request', request_id: id, request: { subtype: 'initialize',
        hooks: { PreToolUse: [{ matcher: '*', hookCallbackIds: [HOOK_CALLBACK_ID], timeout: HOOK_TIMEOUT_S }] } } });
    });
  }

  /** A control frame from the child: `control_request` (hook_callback → onHook; another callback id, after close(),
   *  a duplicate pending request_id, over the cap or malformed → deny without onHook; any other subtype → an error
   *  response and a log line), `control_response` (initialize, interrupt), `control_cancel_request` (logged only).
   *  Never throws, whatever the frame's depth (G464). An onHook failure is a deny with a fixed fleet reason. */
  onControl(frame: ControlFrame): void {
    try {
      if (!isObj(frame)) { this.#logFrame('warn', 'control frame of the wrong shape', frame); return; }
      if (frame.type === 'control_request') this.#onRequest(frame);
      else if (frame.type === 'control_response') this.#onResponse(frame);
      else if (frame.type === 'control_cancel_request') this.#logFrame('info', 'control_cancel_request ignored', frame);
      else this.#logFrame('warn', 'control frame of an unknown type', frame);
    } catch (e) {
      this.#safeLog('error', 'control frame handling failed', { rule: 'claude.internal', error: this.#errText(e) });
    }
  }

  /** The current turn's `result` arrived (4h calls this on each `result` fact). */
  turnEnded(): void {
    if (this.#closed) return;
    this.#resultSinceLastTurn = true;
    this.#lastResultAt = this.#clock.now();
  }

  /** Writes a user turn (G450: every turn carries a priority). `next` is paced: no sooner than `delay()` after the
   *  previous turn's result, in call order. `now` is never paced and goes ahead of a waiting `next`. Both are held
   *  by hold(). Throws before `initialize()` has resolved, after it rejected, and after close(). */
  turn(text: string, priority: Priority): void {
    if (this.#closed) throw new Error('control host: turn() after close()');
    if (this.#initState !== 'ready') throw new Error('control host: turn() before initialize() resolved');
    if (priority !== 'now' && priority !== 'next') throw new TypeError('control host: a turn needs priority "now" or "next" (G450)');
    if (typeof text !== 'string') throw new TypeError('control host: a turn needs text');
    const frame = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', priority };
    const paced = this.#resultSinceLastTurn;
    this.#resultSinceLastTurn = false;
    if (priority === 'now') { this.#deliver({ kind: 'turn', frame }); return; }
    const now = this.#clock.now();
    const deadline = paced ? this.#lastResultAt + this.#sampleDelay() : now;
    if (this.#nextQueue.length === 0 && deadline <= now) { this.#deliver({ kind: 'turn', frame }); return; }
    this.#nextQueue.push({ frame, deadline });
    if (this.#nextQueue.length === 1) this.#armNext();
  }

  /** Sends `{ subtype: 'interrupt' }`; resolves on its success response, rejects on an error response. Not held. */
  interrupt(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('control host: interrupt() after close()'));
    if (this.#initState === 'none') return Promise.reject(new Error('control host: interrupt() before initialize()'));
    const id = this.#newId('interrupt');
    return new Promise<void>((resolve, reject) => {
      this.#interrupts.set(id, { resolve: () => resolve(), reject });
      this.#write({ type: 'control_request', request_id: id, request: { subtype: 'interrupt' } });
    });
  }

  /** G447: defers every hook answer and turn until `release()`, which writes them in order. */
  hold(): void {
    if (this.#closed) return;
    this.#held = true;
  }

  release(): void {
    if (this.#closed || !this.#held) return;
    this.#held = false;
    const due = this.#heldQueue;
    this.#heldQueue = [];
    for (const d of due) this.#writeDue(d);
  }

  /** G444's stop: denies every pending call at once (parked, waiting on its delay, or held), bypassing delay and
   *  hold like fleetd's other fixed denies, with `reason` redacted; aborts their onHook signals and empties
   *  pending(). Logged with rule `claude.stop`. The host stays open: later callbacks go to onHook as before.
   *  G466(3) (4h's amendment): a call for which `keep(call)` is true is left pending, untouched (a model stop keeps
   *  the fleet_handoff and fleet_escalate it asks for); a `keep` that throws keeps nothing (fail closed: denied). */
  denyPending(reason: string, keep?: (call: HookCall) => boolean): void {
    if (this.#closed) return;
    const text = typeof reason === 'string' && reason !== '' ? this.#cut(redact(reason, this.#secrets)) : REASON_STOP;
    const calls: PendingCall[] = [];
    for (const [id, p] of this.#pending) {
      let kept = false;
      if (keep !== undefined && !p.forceDeny) {
        try { kept = keep(p.call) === true; } catch { kept = false; }
      }
      if (kept) continue;
      calls.push(p);
      this.#pending.delete(id);   // held answers for this id become no-ops in #writeDue; a late verdict is dropped
    }
    for (const p of calls) {
      if (p.timer !== undefined) { this.#clock.clearTimeout(p.timer); p.timer = undefined; }
      try { p.ac.abort(); } catch { /* an abort listener threw; nothing to do */ }
      this.#writeAnswer(p.call.requestId, { allow: false, reason: text });
    }
    this.#safeLog('warn', 'pending hook callbacks denied for a stop', { rule: 'claude.stop', count: calls.length });
  }

  /** Callbacks not yet answered, in arrival order. */
  pending(): HookCall[] {
    return [...this.#pending.values()].map((p) => p.call);
  }

  /** Aborts every pending onHook signal and empties pending(); rejects a pending initialize() or interrupt(); drops
   *  every queued or held answer and turn, so nothing but denies is written after it; later callbacks are denied
   *  and turn() throws. Does not end stdin (4h does, G435). */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const calls = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of calls) {
      if (p.timer !== undefined) this.#clock.clearTimeout(p.timer);
      try { p.ac.abort(); } catch { /* an abort listener threw; nothing to do */ }
    }
    this.#heldQueue = [];
    this.#nextQueue = [];
    if (this.#nextTimer !== undefined) { this.#clock.clearTimeout(this.#nextTimer); this.#nextTimer = undefined; }
    if (this.#initState === 'pending') this.#failInit('control host: closed before initialize() was answered');
    const ints = [...this.#interrupts.values()];
    this.#interrupts.clear();
    for (const w of ints) w.reject(new Error('control host: closed before interrupt() was answered'));
  }

  // --- requests from the engine ---------------------------------------------------------------------------------

  #onRequest(frame: ControlFrame): void {
    const id = frame.request_id;
    const req = frame.request as unknown;
    if (typeof id !== 'string' || id === '') { this.#logFrame('warn', 'control_request with no request_id', frame); return; }
    if (!isObj(req) || req.subtype !== 'hook_callback') {
      if (this.#closed) { this.#logFrame('warn', 'unsupported control_request after close; not answered', frame); return; }
      this.#logFrame('warn', 'unsupported control_request; answered error', frame);
      this.#write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: UNSUPPORTED_ERROR } });
      return;
    }
    if (this.#closed || req.callback_id !== HOOK_CALLBACK_ID) {
      this.#logFrame('warn', this.#closed ? 'hook_callback after close; denied' : 'hook_callback for another callback id; denied',
        frame, 'claude.unknown-callback');
      this.#writeAnswer(id, { allow: false, reason: REASON_UNKNOWN });
      return;
    }
    const existing = this.#pending.get(id);
    if (existing !== undefined) {
      existing.forceDeny = true;   // fail closed: the original's verdict is a deny too
      this.#logFrame('warn', 'hook_callback reusing a pending request_id; both denied', frame, 'claude.internal');
      this.#writeAnswer(id, { allow: false, reason: REASON_DUPLICATE });
      return;
    }
    const call = this.#parseCall(id, req.input);
    if (call === undefined) {
      this.#logFrame('warn', 'malformed hook_callback; denied', frame, 'claude.internal');
      this.#writeAnswer(id, { allow: false, reason: REASON_MALFORMED });
      return;
    }
    if (this.#pending.size >= this.#maxPending) {
      this.#safeLog('warn', 'too many unanswered hook callbacks; denied', { rule: 'claude.internal', requestId: this.#idText(id),
        pending: this.#pending.size });
      this.#writeAnswer(id, { allow: false, reason: REASON_CAP });
      return;
    }
    const p: PendingCall = { call, ac: new AbortController() };
    this.#pending.set(id, p);
    let verdict: Promise<HookAnswer>;
    try {
      verdict = Promise.resolve(this.#onHook(call, p.ac.signal));
    } catch (e) {
      verdict = Promise.reject(e instanceof Error ? e : new Error('onHook threw'));
    }
    verdict.then(
      (a) => { this.#onVerdict(p, a); },
      (e: unknown) => {
        this.#safeLog('error', 'onHook failed; denied', { rule: 'claude.internal', requestId: this.#idText(id), error: this.#errText(e) });
        this.#onVerdict(p, { allow: false, reason: REASON_INTERNAL });
      },
    ).catch((e: unknown) => {
      this.#safeLog('error', 'hook answer failed', { rule: 'claude.internal', error: this.#errText(e) });
    });
  }

  /** The HookCall for a well-formed callback input, else undefined. */
  #parseCall(requestId: string, input: unknown): HookCall | undefined {
    if (!isObj(input)) return undefined;
    const { tool_name: tool, tool_use_id: toolUseId, tool_input: toolInput } = input;
    if (typeof tool !== 'string' || tool === '' || typeof toolUseId !== 'string' || toolUseId === '') return undefined;
    if (!isPlainObject(toolInput) || deeperThan(toolInput, MAX_INPUT_DEPTH)) return undefined;
    return { requestId, toolUseId, tool, input: toolInput };
  }

  #onVerdict(p: PendingCall, a: unknown): void {
    const id = p.call.requestId;
    if (this.#closed || this.#pending.get(id) !== p) return;   // closed meanwhile: dropped, never written
    let answer: HookAnswer;
    if (isObj(a) && a.allow === true) answer = { allow: true };
    else if (isObj(a) && a.allow === false && typeof a.reason === 'string' && a.reason !== '') {
      answer = { allow: false, reason: redact(a.reason, this.#secrets) };
    } else {
      this.#safeLog('error', 'onHook returned no valid answer; denied', { rule: 'claude.internal', requestId: this.#idText(id) });
      answer = { allow: false, reason: REASON_INTERNAL };
    }
    const ms = this.#sampleDelay();
    if (ms <= 0) { this.#deliver({ kind: 'answer', requestId: id, answer }); return; }
    p.timer = this.#clock.setTimeout(() => {
      p.timer = undefined;
      if (this.#closed || this.#pending.get(id) !== p) return;
      this.#deliver({ kind: 'answer', requestId: id, answer });
    }, ms);
  }

  // --- responses to fleetd's requests --------------------------------------------------------------------------

  #onResponse(frame: ControlFrame): void {
    const r = frame.response as unknown;
    const id = isObj(r) ? r.request_id : undefined;
    if (!isObj(r) || typeof id !== 'string') { this.#logFrame('warn', 'control_response with no request_id', frame); return; }
    const isError = r.subtype === 'error';
    if (this.#init !== undefined && id === this.#init.id) {
      if (isError) { this.#failInit(`control host: initialize refused: ${this.#errText(r.error)}`); return; }
      const body = isObj(r.response) ? r.response : {};
      const account = isObj(body.account) ? body.account : {};
      const out: InitializeResult = { hooksApplied: body.hooks_applied === true };
      if (typeof account.tokenSource === 'string') out.tokenSource = account.tokenSource;
      if (typeof account.apiProvider === 'string') out.apiProvider = account.apiProvider;
      const init = this.#init;
      this.#init = undefined;
      this.#clock.clearTimeout(init.timer);
      this.#initState = 'ready';
      init.resolve(out);
      return;
    }
    const w = this.#interrupts.get(id);
    if (w !== undefined) {
      this.#interrupts.delete(id);
      if (isError) w.reject(new Error(`control host: interrupt refused: ${this.#errText(r.error)}`));
      else w.resolve(undefined);
      return;
    }
    this.#logFrame('warn', 'control_response for no request fleetd sent', frame);
  }

  #failInit(msg: string): void {
    const init = this.#init;
    this.#init = undefined;
    this.#initState = 'failed';
    if (init === undefined) return;
    this.#clock.clearTimeout(init.timer);
    const text = this.#cut(redact(msg, this.#secrets));
    this.#safeLog('error', 'initialize failed', { error: text });
    init.reject(new Error(text));
  }

  // --- pacing, hold, writing -----------------------------------------------------------------------------------

  #armNext(): void {
    const head = this.#nextQueue[0];
    if (head === undefined) return;
    this.#nextTimer = this.#clock.setTimeout(() => {
      this.#nextTimer = undefined;
      if (this.#closed) return;
      const now = this.#clock.now();
      // the head is due; those behind it go too once their own deadline has passed (call order kept)
      for (let t = this.#nextQueue[0]; t !== undefined && t.deadline <= now; t = this.#nextQueue[0]) {
        this.#nextQueue.shift();
        this.#deliver({ kind: 'turn', frame: t.frame });
      }
      this.#armNext();
    }, Math.max(0, head.deadline - this.#clock.now()));
  }

  /** Something became due: written now, or queued behind hold(). */
  #deliver(d: Due): void {
    if (this.#closed) return;
    if (this.#held) { this.#heldQueue.push(d); return; }
    this.#writeDue(d);
  }

  #writeDue(d: Due): void {
    if (this.#closed) return;
    if (d.kind === 'turn') { this.#write(d.frame); return; }
    const p = this.#pending.get(d.requestId);
    if (p === undefined) return;
    this.#pending.delete(d.requestId);
    this.#writeAnswer(d.requestId, p.forceDeny ? { allow: false, reason: REASON_DUPLICATE } : d.answer);
  }

  #writeAnswer(requestId: string, a: HookAnswer): void {
    if (this.#closed && a.allow) return;   // after close() nothing but denies
    const out: Record<string, unknown> = { hookEventName: 'PreToolUse', permissionDecision: a.allow ? 'allow' : 'deny' };
    if (!a.allow) out.permissionDecisionReason = a.reason;
    this.#write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
      response: { hookSpecificOutput: out } } });
  }

  #write(frame: Record<string, unknown>): void {
    try {
      if (!this.#stdin.writable) { this.#safeLog('warn', 'stdin not writable; frame dropped', {}); return; }
      this.#stdin.write(`${JSON.stringify(frame)}\n`);
    } catch (e) {
      this.#safeLog('error', 'stdin write failed', { rule: 'claude.internal', error: this.#errText(e) });
    }
  }

  #sampleDelay(): number {
    try {
      const n: unknown = this.#delay();
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n;
      if (!this.#badDelayLogged) {
        this.#badDelayLogged = true;
        this.#safeLog('error', 'delay() returned no usable number; no delay (logged once)', { rule: 'claude.internal',
          value: typeof n === 'number' ? String(n) : typeof n });
      }
      return 0;
    } catch (e) {
      this.#safeLog('error', 'delay() threw; no delay', { rule: 'claude.internal', error: this.#errText(e) });
      return 0;
    }
  }

  #newId(kind: string): string {
    this.#seq += 1;
    return `fleetd-${kind}-${this.#seq}`;
  }

  // --- logging: redacted, cut, never deep, never throws ---------------------------------------------------------

  #cut(s: string): string {
    return s.length > LOG_KEEP ? s.slice(0, LOG_KEEP) : s;
  }

  #idText(id: unknown): string {
    const s = typeof id === 'string' ? id : String(typeof id);
    return redact(s, this.#secrets).slice(0, ID_KEEP);
  }

  #errText(e: unknown): string {
    let s: string;
    try {
      s = e instanceof Error ? e.message : typeof e === 'string' ? e : (e === undefined ? 'no error text' : this.#frameText(e));
    } catch {
      s = 'unprintable error';
    }
    return this.#cut(redact(String(s), this.#secrets));
  }

  /** A frame as log text: JSON, redacted, then cut to LOG_KEEP; a frame nested past the bound is not stringified. */
  #frameText(v: unknown): string {
    if (deeperThan(v, MAX_INPUT_DEPTH)) return `[frame nested deeper than ${MAX_INPUT_DEPTH} levels]`;
    let s: string;
    try {
      s = JSON.stringify(v) ?? String(v);
    } catch {
      s = '[unserializable frame]';
    }
    return this.#cut(redact(s, this.#secrets));
  }

  #logFrame(level: LogLevel, msg: string, frame: unknown, rule?: Rule): void {
    let fields: Record<string, unknown>;
    try {
      const f = isObj(frame) ? frame : {};
      const req = isObj(f.request) ? f.request : {};
      fields = {
        ...(rule ? { rule } : {}),
        ...(typeof f.request_id === 'string' ? { requestId: this.#idText(f.request_id) } : {}),
        ...(typeof req.subtype === 'string' ? { subtype: this.#idText(req.subtype) } : {}),
        frame: this.#frameText(frame),
      };
    } catch {
      fields = { ...(rule ? { rule } : {}), frame: '[unprintable frame]' };
    }
    this.#safeLog(level, msg, fields);
  }

  #safeLog(level: LogLevel, msg: string, fields: Record<string, unknown>): void {
    try { this.#log(level, msg, fields); } catch { /* a logger must never break the host */ }
  }
}
