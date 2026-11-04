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
import type { Clock } from '../util/clock.ts';
import type { LogLevel } from '../util/log.ts';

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

export class ControlHost {
  constructor(o: ControlHostOptions) {
    void o;
  }

  /** Writes `initialize` (the first frame) and resolves from its response; rejects on an error response or after
   *  INITIALIZE_TIMEOUT_MS. */
  initialize(): Promise<InitializeResult> {
    throw new Error('not implemented');
  }

  /** A control frame from the child: `control_request` (hook_callback → onHook; another callback id, after close(),
   *  a duplicate pending request_id, over the cap or malformed → deny without onHook; any other subtype → an error
   *  response and a log line), `control_response` (initialize, interrupt), `control_cancel_request` (logged only).
   *  Never throws, whatever the frame's depth (G464). An onHook failure is a deny with a fixed fleet reason. */
  onControl(frame: ControlFrame): void {
    void frame;
    throw new Error('not implemented');
  }

  /** The current turn's `result` arrived (4h calls this on each `result` fact). */
  turnEnded(): void {
    throw new Error('not implemented');
  }

  /** Writes a user turn (G450: every turn carries a priority). `next` is paced: no sooner than `delay()` after the
   *  previous turn's result, in call order. `now` is never paced and goes ahead of a waiting `next`. Both are held
   *  by hold(). Throws before `initialize()` has resolved, after it rejected, and after close(). */
  turn(text: string, priority: Priority): void {
    void text; void priority;
    throw new Error('not implemented');
  }

  /** Sends `{ subtype: 'interrupt' }`; resolves on its success response, rejects on an error response. Not held. */
  interrupt(): Promise<void> {
    throw new Error('not implemented');
  }

  /** G447: defers every hook answer and turn until `release()`, which writes them in order. */
  hold(): void {
    throw new Error('not implemented');
  }

  release(): void {
    throw new Error('not implemented');
  }

  /** Callbacks not yet answered, in arrival order. */
  pending(): HookCall[] {
    throw new Error('not implemented');
  }

  /** Aborts every pending onHook signal and empties pending(); rejects a pending initialize() or interrupt(); drops
   *  every queued or held answer and turn, so nothing but denies is written after it; later callbacks are denied
   *  and turn() throws. Does not end stdin (4h does, G435). */
  close(): void {
    throw new Error('not implemented');
  }
}
