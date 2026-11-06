// AttemptRepo: attempts, sessions, tool_calls (STEP-1-PLAN.md §2.3; DESIGN §0 attempt,
// §6 Replacement, G29). The rules it implements are pinned in the header of
// test/store/attempts.test.ts. tool_calls.rule (schema v7, 10a) is the policy rule id, or NULL.
// tool_calls.call_id (schema v6, 5b, G211) is the engine's call id: the gate
// writes it with the row, and the event recorder fills that row's result columns by (attempt, call_id).

import type { Store } from './store.ts';
import { fromBool, fromJson, orNull, toBool, toJson, type Raw, row, rows } from './json.ts';
import type { AccountName, Outcome, TaskId } from '../domain.ts';
import { LedgerRepo } from './ledger.ts';
import { activeMsOf } from '../watch/active-time.ts';

export type AttemptState = 'running' | 'done' | 'failed' | 'cancelled';

export interface AttemptRow {
  id: number; task: TaskId; n: number; state: AttemptState; endpoint: string; model: string; account: AccountName;
  agent_type_def: unknown; template_def: unknown; outcome: Outcome | null; ended_by: string | null;
  error_class: string | null; failure: unknown; handoff: unknown; nudges: number; policy_violations: unknown;
  /** What failed it, when fleetd did (a launch that threw); null otherwise. */
  error: string | null;
  active_ms: number | null; started_at: number; ended_at: number | null;
}

export interface NewAttempt {
  task: TaskId; endpoint: string; model: string; account: AccountName; agent_type_def: unknown; template_def: unknown;
}

export interface AttemptEnd {
  state: 'done' | 'failed' | 'cancelled'; outcome?: Outcome; ended_by?: string; error_class?: string;
  failure?: unknown; handoff?: unknown; active_ms?: number;
}

export interface SessionRow {
  id: number; attempt: number; seq: number; esa_job: string | null; engine_session_id: string | null;
  conversation_id: string | null; started_at: number; ended_at: number | null;
}

export interface NewSession { esa_job?: string; engine_session_id?: string; conversation_id?: string }

export interface ToolCallRow {
  id: number; attempt: number; session: number | null; seq: number; tool: string; input: unknown; verdict: string;
  reason: string | null; result: unknown; is_error: boolean; started_at: number; ended_at: number | null;
  call_id: string | null; rule: string | null;
}

/** started_at defaults to the clock; ended_at to NULL. */
export interface NewToolCall {
  attempt: number; session?: number; tool: string; input: unknown; verdict: string; reason?: string; rule?: string;
  result?: unknown; is_error?: boolean; call_id?: string; started_at?: number; ended_at?: number;
}

/** A tool_result's columns, written onto the row of its call. session undefined or null keeps the row's. */
export interface ToolResultFill { result: unknown; is_error: boolean; ended_at: number; session?: number | null }

function toAttempt(r: Raw): AttemptRow {
  return {
    id: r.id as number,
    task: r.task as number,
    n: r.n as number,
    state: r.state as AttemptState,
    endpoint: r.endpoint as string,
    model: r.model as string,
    account: r.account as AccountName,
    agent_type_def: fromJson(r.agent_type_def),
    template_def: fromJson(r.template_def),
    outcome: orNull(r.outcome),
    ended_by: orNull(r.ended_by),
    error_class: orNull(r.error_class),
    failure: fromJson(r.failure),
    handoff: fromJson(r.handoff),
    nudges: Number(r.nudges ?? 0),
    policy_violations: fromJson(r.policy_violations),
    error: orNull(r.error),
    active_ms: orNull(r.active_ms),
    started_at: r.started_at as number,
    ended_at: orNull(r.ended_at),
  };
}

function toSession(r: Raw): SessionRow {
  return {
    id: r.id as number,
    attempt: r.attempt as number,
    seq: r.seq as number,
    esa_job: orNull<string>(r.esa_job),
    engine_session_id: orNull(r.engine_session_id),
    conversation_id: orNull(r.conversation_id),
    started_at: r.started_at as number,
    ended_at: orNull(r.ended_at),
  };
}

function toToolCall(r: Raw): ToolCallRow {
  return {
    id: r.id as number,
    attempt: r.attempt as number,
    session: orNull<number>(r.session),
    seq: r.seq as number,
    tool: r.tool as string,
    input: fromJson(r.input),
    verdict: r.verdict as string,
    reason: orNull(r.reason),
    result: fromJson(r.result),
    is_error: fromBool(r.is_error),
    started_at: r.started_at as number,
    ended_at: orNull(r.ended_at),
    call_id: orNull(r.call_id),
    rule: orNull(r.rule),
  };
}

export class AttemptRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** n = 1 + the task's highest n; state 'running'; nudges 0; started_at now. Throws while another attempt of the task is running. Returns the attempt id. */
  start(a: NewAttempt): number {
    return this.store.tx(() => {
      const running = row(this.store.db, "SELECT id FROM attempts WHERE task = ? AND state = 'running'", a.task);
      if (running) throw new Error(`start: task ${a.task} already has a running attempt ${running.id}`);
      const top = row(this.store.db, 'SELECT MAX(n) AS n FROM attempts WHERE task = ?', a.task);
      const n = Number(top?.n ?? 0) + 1;
      const at = this.store.clock.now();
      const r = this.store.db.prepare(
        `INSERT INTO attempts (task, n, state, endpoint, model, account, agent_type_def, template_def,
           outcome, ended_by, error_class, failure, handoff, nudges, policy_violations, active_ms,
           started_at, ended_at)
         VALUES (?, ?, 'running', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, ?, NULL)`,
      ).run(
        a.task, n, a.endpoint, a.model, a.account, toJson(a.agent_type_def), toJson(a.template_def), at,
      );
      return Number(r.lastInsertRowid);
    });
  }

  get(id: number): AttemptRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM attempts WHERE id = ?', id);
    return r ? toAttempt(r) : undefined;
  }

  /** The task's attempts ordered by n. */
  byTask(task: TaskId): AttemptRow[] {
    return rows(this.store.db, 'SELECT * FROM attempts WHERE task = ? ORDER BY n', task).map(toAttempt);
  }

  /**
   * Record the result, ended_at = now. Throws unless the attempt is running (it ends once). active_ms, unless given,
   * is the attempt's active time from its ledger rows (7c A5, G325; #activeAtEnd), whatever path ends the row.
   */
  /** Records what failed an attempt (capped at 4 KiB of text); fleet_result shows it. */
  setError(id: number, error: string): void {
    this.store.db.prepare('UPDATE attempts SET error = ? WHERE id = ?').run(error.slice(0, 4096), id);
  }

  end(id: number, r: AttemptEnd): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT state FROM attempts WHERE id = ?', id);
      if (!cur) throw new Error(`end: unknown attempt ${id}`);
      if (cur.state !== 'running') throw new Error(`end: attempt ${id} is ${cur.state}, not running`);
      this.store.db.prepare(
        'UPDATE attempts SET state = ?, outcome = ?, ended_by = ?, error_class = ?, failure = ?, handoff = ?, active_ms = ?, ended_at = ? WHERE id = ?',
      ).run(
        r.state, r.outcome ?? null, r.ended_by ?? null, r.error_class ?? null,
        toJson(r.failure), toJson(r.handoff), r.active_ms ?? this.#activeAtEnd(id, this.store.clock.now()), this.store.clock.now(), id,
      );
    });
    new LedgerRepo(this.store).forgetActive(id);   // the row's running union is no longer needed (G360)
  }

  /**
   * The row's active time at its end (7c A5, G325): the union of its ledger's request and tool spans, recomputed from
   * the rows; a span still open counts up to the end.
   */
  #activeAtEnd(id: number, at: number): number {
    const spans = new LedgerRepo(this.store).forAttempt(id, ['request', 'tool'])
      .map((r) => (r.ended_at === null ? { ...r, ended_at: Math.max(at, r.started_at) } : r));
    return activeMsOf(spans);
  }

  /**
   * The handoff on the row, whatever its state (5a: a stop's handoff lands on a row the engine may have ended
   * already; an outage's on a running row; a replacement launch clears it with null).
   */
  setHandoff(id: number, handoff: unknown): void {
    this.store.db.prepare('UPDATE attempts SET handoff = ? WHERE id = ?').run(toJson(handoff), id);
  }

  /** Attempts of the task in state 'failed' only (parks, replacement sessions, cancels and done do not count). */
  failedCount(task: TaskId): number {
    const r = row(this.store.db, "SELECT COUNT(*) AS c FROM attempts WHERE task = ? AND state = 'failed'", task);
    return Number(r?.c ?? 0);
  }

  /** seq = 1 + the attempt's highest seq; started_at now. Returns the session id. */
  addSession(attempt: number, s: NewSession): number {
    return this.store.tx(() => {
      const top = row(this.store.db, 'SELECT MAX(seq) AS seq FROM sessions WHERE attempt = ?', attempt);
      const seq = Number(top?.seq ?? 0) + 1;
      const r = this.store.db.prepare(
        'INSERT INTO sessions (attempt, seq, esa_job, engine_session_id, conversation_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      ).run(
        attempt, seq, s.esa_job ?? null, s.engine_session_id ?? null, s.conversation_id ?? null,
        this.store.clock.now(),
      );
      return Number(r.lastInsertRowid);
    });
  }

  /** ended_at = `at` (default now); throws on an unknown session and on one already ended (a session ends once). */
  endSession(id: number, at?: number): void {
    const r = this.store.db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL')
      .run(at ?? this.store.clock.now(), id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT id FROM sessions WHERE id = ?', id);
      if (!cur) throw new Error(`endSession: unknown session ${id}`);
      throw new Error(`endSession: session ${id} already ended`);
    }
  }

  /** 4h: the engine's session id on a session row once the engine names it (a Claude session's `init` frame). */
  setEngineSession(id: number, engineSessionId: string): void {
    this.store.db.prepare('UPDATE sessions SET engine_session_id = ? WHERE id = ?').run(engineSessionId, id);
  }

  /** 4h (G435): one more nudge turn written for the attempt. */
  addNudge(id: number): void {
    this.store.db.prepare('UPDATE attempts SET nudges = COALESCE(nudges, 0) + 1 WHERE id = ?').run(id);
  }

  /** The attempt's sessions ordered by seq. */
  sessions(attempt: number): SessionRow[] {
    return rows(this.store.db, 'SELECT * FROM sessions WHERE attempt = ? ORDER BY seq', attempt).map(toSession);
  }

  /** seq = 1 + the attempt's highest tool_calls seq; started_at now. Returns the row id. */
  recordToolCall(c: NewToolCall): number {
    return this.store.tx(() => {
      const top = row(this.store.db, 'SELECT MAX(seq) AS seq FROM tool_calls WHERE attempt = ?', c.attempt);
      const seq = Number(top?.seq ?? 0) + 1;
      const r = this.store.db.prepare(
        'INSERT INTO tool_calls (attempt, session, seq, tool, input, verdict, reason, result, is_error, started_at, ended_at, call_id, rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        c.attempt, c.session ?? null, seq, c.tool, toJson(c.input), c.verdict, c.reason ?? null,
        toJson(c.result), toBool(c.is_error), c.started_at ?? this.store.clock.now(), c.ended_at ?? null, c.call_id ?? null, c.rule ?? null,
      );
      return Number(r.lastInsertRowid);
    });
  }

  /**
   * The tool_result of call `callId`: result, is_error, ended_at (and session, when given) on the attempt's latest
   * row of that call that has no result yet (ended_at NULL). Returns the rows updated: 0 when there is none.
   */
  fillToolResult(attempt: number, callId: string, f: ToolResultFill): number {
    const r = this.store.db.prepare(
      `UPDATE tool_calls SET result = ?, is_error = ?, ended_at = ?, session = COALESCE(?, session)
       WHERE id = (SELECT id FROM tool_calls WHERE attempt = ? AND call_id = ? AND ended_at IS NULL ORDER BY seq DESC LIMIT 1)`,
    ).run(toJson(f.result), toBool(f.is_error), f.ended_at, f.session ?? null, attempt, callId);
    return Number(r.changes);
  }

  /**
   * G466(2) (4h): call `callId` was denied by a stop. The attempt's latest row of that call, whatever the gate wrote
   * there (an allow waiting on pacing, `gate.aborted`), becomes verdict 'deny', rule 'claude.stop', `reason`; with no
   * row one is inserted (tool, input and session as given). Afterwards the attempt holds exactly one row of the call: the
   * caller calls it again when the gate's own row lands after the stop's (a check that settled late), and the
   * rows past the first are removed. Idempotent.
   */
  markStopped(attempt: number, callId: string, f: { reason: string; tool: string; input: unknown; session?: number }): void {
    this.store.tx(() => {
      const ids = rows(this.store.db, 'SELECT id FROM tool_calls WHERE attempt = ? AND call_id = ? ORDER BY seq', attempt, callId)
        .map((r) => r.id as number);
      if (ids.length === 0) {
        this.recordToolCall({ attempt, ...(f.session !== undefined ? { session: f.session } : {}), tool: f.tool, input: f.input,
          verdict: 'deny', reason: f.reason, rule: 'claude.stop', call_id: callId });
        return;
      }
      const [keep, ...extra] = ids;
      for (const id of extra) this.store.db.prepare('DELETE FROM tool_calls WHERE id = ?').run(id);
      this.store.db.prepare("UPDATE tool_calls SET verdict = 'deny', rule = 'claude.stop', reason = ? WHERE id = ?").run(f.reason, keep!);
    });
  }

  /** Whether the attempt has a tool_calls row of call `callId` (with `open`, one with no result yet: ended_at NULL). */
  hasToolCall(attempt: number, callId: string, o: { open?: boolean } = {}): boolean {
    const open = o.open === true ? ' AND ended_at IS NULL' : '';
    return row(this.store.db, `SELECT 1 AS x FROM tool_calls WHERE attempt = ? AND call_id = ?${open} LIMIT 1`, attempt, callId) !== undefined;
  }

  /** The attempt's tool calls ordered by seq; input/result parsed, is_error a boolean (false when not given). */
  toolCalls(attempt: number): ToolCallRow[] {
    return rows(this.store.db, 'SELECT * FROM tool_calls WHERE attempt = ? ORDER BY seq', attempt).map(toToolCall);
  }

  /** The attempt's latest `n` tool calls, oldest first (8c's result); parsed as toolCalls. */
  toolCallsLatest(attempt: number, n: number): ToolCallRow[] {
    return rows(this.store.db, 'SELECT * FROM tool_calls WHERE attempt = ? ORDER BY seq DESC LIMIT ?', attempt, n)
      .map(toToolCall).reverse();
  }
}
