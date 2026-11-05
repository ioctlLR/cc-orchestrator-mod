// Sub-item 4b: the stream reader. It turns `claude -p`'s stream-json stdout (src/anthropic/frames.ts) into
// StreamFacts: WorkerEvents for the gate, ledger and loop detector, usage for 4g, rate limits, retries, control
// frames for 4e, and the turn's outcome (from `result.is_error`, never `subtype`). Pure: no I/O, time only from the
// clock it is given. The full contract, rule by rule, is the header of test/anthropic/stream.test.ts.

import { StringDecoder } from 'node:string_decoder';
import type { WorkerEvent } from '../backends/types.ts';
import type { Clock } from '../util/clock.ts';
import type {
  AssistantFrame, ContentBlock, ControlFrame, RateLimitFrame, RawModelUsage, RawUsage, ResultFrame,
  StreamEventFrame, StreamFact, StreamReaderOptions, SystemApiRetryFrame, SystemInitFrame, ToolResultBlock,
  ToolUseBlock, Usage, UserFrame,
} from './frames.ts';
import { redact, redactValue } from './redact.ts';

export type { StreamFact, StreamReaderOptions, Usage, RateLimit } from './frames.ts';

/** G458: 4 MiB; a longer line is `malformed`. */
export const MAX_LINE_LENGTH = 4 * 1024 * 1024;
/** How much of a malformed line is kept (after redaction). */
export const MALFORMED_KEEP = 4096;

const SYNTHETIC = '<synthetic>';
const SK_ANT = 'sk-ant-';
const SK_ANT_TAIL = /sk-ant-[A-Za-z0-9_-]*$/;
/** FIFO cap on the per-id sets (calls, partial ids, emitted usage ids). */
export const ID_CAP = 2000;
const RATE_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);
/**
 * A `\u00XX` escape of a printable ASCII character, 0x20–0x7e (decoded in malformed lines before redaction).
 * Control characters stay escaped, so a hostile line cannot put a newline or a terminal escape into a log.
 */
const ASCII_ESCAPE = /\\u00(2[0-9a-fA-F]|[3-6][0-9a-fA-F]|7[0-9a-eA-E])/g;
const decodeAsciiEscapes = (t: string): string => t.replace(ASCII_ESCAPE, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));

/** Evict the oldest entries (insertion order) of a Set or Map past ID_CAP. */
function capped<K>(c: Set<K> | Map<K, unknown>): void {
  while (c.size > ID_CAP) {
    const oldest = c.keys().next();
    if (oldest.done) return;
    c.delete(oldest.value);
  }
}

/** The engine's own refusal of a call whose input fails the tool's schema (measured on 2.1.318; no hook fires). */
const INPUT_VALIDATION = '<tool_use_error>InputValidationError';
/** How much of a tool_result's text is searched for it. */
const REFUSAL_SCAN = 4096;

/** The engine's own refusal of a tool name not on the line (measured on 2.1.318, 3l L2; no hook fires). */
const UNKNOWN_TOOL = '<tool_use_error>Error: No such tool available: ';

/** The engine's own refusal a tool_result's content starts its text with, if any. The input-validation marker may sit
 * in a string or the first text block; the unknown-tool one only in a plain string naming the call's own tool, as the
 * engine writes it, so no other call's output can pass for it (3l L2 review). */
function refusalOf(content: unknown, callTool: string | undefined):
  { reason: 'input-validation' } | { reason: 'unknown-tool'; tool: string } | undefined {
  const first = typeof content === 'string' ? content
    : Array.isArray(content) ? content.find((b): b is { type: 'text'; text: string } =>
      isObj(b) && b.type === 'text' && typeof b.text === 'string')?.text : undefined;
  if (typeof first !== 'string') return undefined;
  const head = first.slice(0, REFUSAL_SCAN).trimStart();
  if (head.startsWith(INPUT_VALIDATION)) return { reason: 'input-validation' };
  // Measured on 2.1.318: `<tool_use_error>Error: No such tool available: fleet_verdict</tool_use_error>`; the binary
  // also holds a hinted form, `…available: <tool>. <hint>`.
  const named = `${UNKNOWN_TOOL}${callTool ?? ''}`;
  if (typeof content === 'string' && callTool !== undefined && callTool !== ''
    && (head.startsWith(`${named}</tool_use_error>`) || head.startsWith(`${named}. `))) {
    return { reason: 'unknown-tool', tool: callTool };
  }
  return undefined;
}

/** The last-resort fact when even building a malformed fact failed: carries no input text. */
const UNREADABLE: StreamFact = Object.freeze({ kind: 'malformed', line: '' }) as StreamFact;

type ResultFact = Extract<StreamFact, { kind: 'result' }>;
type Rec = Record<string, unknown>;

/** A message whose usage is not yet emitted: non-partial (from assistant frames) or partial and still open. */
interface Pending {
  partial: boolean;
  model: string;
  raw: RawUsage;
  /** Partial only: when message_start's line was pushed. */
  startAt: number;
}

const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function toUsage(raw: RawUsage | undefined, model: string, messageId: string): Usage {
  const r = raw ?? {};
  const cc = isObj(r.cache_creation) ? r.cache_creation : undefined;
  return {
    input: num(r.input_tokens),
    output: num(r.output_tokens),
    cacheRead: num(r.cache_read_input_tokens),
    cacheWrite5m: cc ? num(cc.ephemeral_5m_input_tokens) : num(r.cache_creation_input_tokens),
    cacheWrite1h: cc ? num(cc.ephemeral_1h_input_tokens) : 0,
    model,
    messageId,
  };
}

function modelUsage(m: RawModelUsage, model: string, messageId: string): Usage {
  const split = m.cacheCreationEphemeral5mInputTokens !== undefined || m.cacheCreationEphemeral1hInputTokens !== undefined;
  return {
    input: num(m.inputTokens),
    output: num(m.outputTokens),
    cacheRead: num(m.cacheReadInputTokens),
    cacheWrite5m: split ? num(m.cacheCreationEphemeral5mInputTokens) : num(m.cacheCreationInputTokens),
    cacheWrite1h: split ? num(m.cacheCreationEphemeral1hInputTokens) : 0,
    model,
    messageId,
  };
}

export class StreamReader {
  readonly #attemptId: number;
  readonly #session: number;
  readonly #clock: Clock;
  readonly #secrets: readonly string[];
  readonly #maxLine: number;
  /** How many characters of an oversized line are redacted before the cut (max + the longest secret). */
  readonly #headLen: number;
  readonly #decoder = new StringDecoder('utf8');

  #buf = '';
  /** Inside an oversized line already reported: drop up to the next "\n". */
  #discarding = false;
  #now = 0;

  #conversationId: string | undefined;
  /** callId → the call's tool and time (F2, F3). */
  readonly #calls = new Map<string, { tool: string; at: number }>();
  /** Ids whose usage was emitted (F5: once per id). */
  readonly #usageDone = new Set<string>();
  /** Ids seen in a message_start (partial mode for that id). */
  readonly #partialIds = new Set<string>();
  /** Pending usage, in first-seen order of the ids. */
  readonly #pending = new Map<string, Pending>();
  /** The open partial message (between message_start and message_stop). */
  #open: string | undefined;
  /** This turn's <synthetic> message. */
  #synText: string[] | undefined;
  #synError: string | undefined;
  #synApiError: string | undefined;

  constructor(o: StreamReaderOptions) {
    this.#attemptId = o.attemptId;
    this.#session = o.session;
    this.#clock = o.clock;
    this.#secrets = [...(o.secrets ?? [])].filter((s) => s !== '');
    this.#maxLine = o.maxLineLength ?? MAX_LINE_LENGTH;
    this.#headLen = this.#maxLine + this.#secrets.reduce((m, s) => Math.max(m, s.length), 0);
  }

  /** Feed bytes as they arrive; returns the facts of every line completed by this chunk, in order. */
  push(chunk: Buffer | string): StreamFact[] {
    this.#now = this.#clock.now();
    const out: StreamFact[] = [];
    try {
      const text = typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
      this.#take(text, out);
    } catch {
      // #take guards each line; this is a last resort, so push() never throws.
      out.push(UNREADABLE);
    }
    return out;
  }

  /** The stream ended: parse a last unterminated line, flush pending usage; returns those facts. */
  end(): StreamFact[] {
    this.#now = this.#clock.now();
    const out: StreamFact[] = [];
    try {
      this.#take(this.#decoder.end(), out);
      if (!this.#discarding && this.#buf !== '') {
        const line = this.#buf;
        this.#buf = '';
        this.#line(line, out);
      }
    } catch {
      out.push(UNREADABLE);
    }
    this.#buf = '';
    this.#discarding = false;
    const flushed: StreamFact[] = [];
    try { this.#flushPending(flushed); } catch { flushed.length = 0; out.push(UNREADABLE); }
    for (const f of flushed) out.push(this.#safe(f, ''));
    return out;
  }

  /** Test-only: the sizes of the per-id state (to show it stays bounded). */
  get stateSizes(): { calls: number; partialIds: number; usageDone: number; pending: number } {
    return { calls: this.#calls.size, partialIds: this.#partialIds.size, usageDone: this.#usageDone.size, pending: this.#pending.size };
  }

  /** One fact redacted; if redaction throws, the line's malformed fact takes its place (never the other facts). */
  #safe(f: StreamFact, line: string): StreamFact {
    try { return redactValue(f, this.#secrets); } catch { return this.#malformedSafe(line); }
  }

  #malformedSafe(line: string): StreamFact {
    try { return this.#malformed(line); } catch { return UNREADABLE; }
  }

  // ── line splitting ────────────────────────────────────────────────────────────────────────────────────────────

  #take(text: string, out: StreamFact[]): void {
    let rest = text;
    while (rest !== '') {
      const nl = rest.indexOf('\n');
      if (this.#discarding) {
        if (nl < 0) return;
        this.#discarding = false;
        rest = rest.slice(nl + 1);
        continue;
      }
      if (nl < 0) {
        this.#buf += rest;
        if (this.#buf.length > this.#headLen) {
          // Over the limit with no end in sight: report it now and drop the rest as it arrives.
          out.push(this.#oversizeSafe(this.#buf));
          this.#buf = '';
          this.#discarding = true;
        }
        return;
      }
      const line = this.#buf + rest.slice(0, nl);
      this.#buf = '';
      rest = rest.slice(nl + 1);
      this.#line(line, out);
    }
  }

  /** One line: its facts, each redacted on its own; a line whose handling throws becomes one malformed fact. */
  #line(raw: string, out: StreamFact[]): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.length > this.#maxLine) { out.push(this.#oversizeSafe(line)); return; }
    if (line.trim() === '') return;
    const facts: StreamFact[] = [];
    try {
      let v: unknown;
      try { v = JSON.parse(line); } catch { out.push(this.#malformedSafe(line)); return; }
      if (!isObj(v) || typeof v.type !== 'string') { out.push(this.#malformedSafe(line)); return; }
      this.#frame(v, facts);
    } catch {
      out.push(this.#malformedSafe(line));
      return;
    }
    for (const f of facts) out.push(this.#safe(f, line));
  }

  #oversizeSafe(line: string): StreamFact {
    try { return this.#oversize(line); } catch { return UNREADABLE; }
  }

  // ── malformed lines (F12, F13) ─────────────────────────────────────────────────────────────────────────────────

  #malformed(line: string): StreamFact {
    return { kind: 'malformed', line: this.#cut(redact(decodeAsciiEscapes(line), this.#secrets), MALFORMED_KEEP, false) };
  }

  #oversize(line: string): StreamFact {
    const head = redact(decodeAsciiEscapes(line.slice(0, this.#headLen)), this.#secrets);
    return { kind: 'malformed', line: this.#cut(head, Math.min(this.#maxLine, MALFORMED_KEEP), true) };
  }

  /** Cut to `keep` characters; when text was removed (or `forced`), drop the longest trailing secret fragment. */
  #cut(text: string, keep: number, forced: boolean): string {
    if (text.length <= keep && !forced) return text;
    const kept = text.slice(0, keep);
    let drop = 0;
    for (const s of [...this.#secrets, SK_ANT]) {
      for (let n = Math.min(s.length, kept.length); n > drop; n--) {
        if (kept.endsWith(s.slice(0, n))) { drop = n; break; }
      }
    }
    const m = SK_ANT_TAIL.exec(kept);
    if (m && m[0].length > drop) drop = m[0].length;
    return kept.slice(0, kept.length - drop);
  }

  // ── frames ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #ev(e: Rec): StreamFact {
    return { kind: 'event', event: { attemptId: this.#attemptId, session: this.#session, at: this.#now, ...e } as WorkerEvent };
  }

  #frame(f: Rec, out: StreamFact[]): void {
    switch (f.type) {
      case 'control_request':
      case 'control_response':
      case 'control_cancel_request':
        out.push({ kind: 'control', frame: f as unknown as ControlFrame });
        return;
      case 'system':
        if (f.subtype === 'init') this.#init(f as unknown as SystemInitFrame, out);
        else if (f.subtype === 'api_retry') this.#retry(f as unknown as SystemApiRetryFrame, out);
        return;
      case 'assistant': this.#assistant(f as unknown as AssistantFrame, out); return;
      case 'user': this.#user(f as unknown as UserFrame, out); return;
      case 'stream_event': this.#streamEvent(f as unknown as StreamEventFrame, out); return;
      case 'rate_limit_event': this.#rate(f as unknown as RateLimitFrame, out); return;
      case 'result': this.#result(f as unknown as ResultFrame, out); return;
      default: return; // F11
    }
  }

  #init(f: SystemInitFrame, out: StreamFact[]): void {
    const sessionId = str(f.session_id) ?? '';
    this.#conversationId = sessionId;
    out.push({
      kind: 'init', sessionId,
      tools: Array.isArray(f.tools) ? f.tools.filter((t): t is string => typeof t === 'string') : [],
      model: str(f.model) ?? '',
    });
  }

  #retry(f: SystemApiRetryFrame, out: StreamFact[]): void {
    out.push({
      kind: 'retry', attempt: num(f.attempt), maxRetries: num(f.max_retries), delayMs: num(f.retry_delay_ms),
      error: redact(str(f.error) ?? '', this.#secrets),
      errorStatus: typeof f.error_status === 'number' ? f.error_status : null,
    });
  }

  #assistant(f: AssistantFrame, out: StreamFact[]): void {
    const m = f.message;
    if (!isObj(m)) return;
    const content: ContentBlock[] = Array.isArray(m.content) ? m.content.filter(isObj) as ContentBlock[] : [];
    if (m.model === SYNTHETIC) {
      this.#synText ??= [];
      for (const b of content) if (b.type === 'text' && typeof (b as { text?: unknown }).text === 'string') this.#synText.push((b as { text: string }).text);
      if (typeof f.error === 'string') this.#synError = f.error;
      if (typeof f.api_error === 'string') this.#synApiError = f.api_error;
      return;
    }
    const id = str(m.id) ?? '';
    const partial = this.#partialIds.has(id);
    for (const b of content) {
      if (b.type === 'tool_use') {
        const t = b as ToolUseBlock;
        if (typeof t.id !== 'string' || this.#calls.has(t.id)) continue;
        const tool = str(t.name) ?? '';
        this.#calls.set(t.id, { tool, at: this.#now });
        capped(this.#calls);
        out.push(this.#ev({ type: 'call', callId: t.id, tool, input: t.input }));
      } else if (!partial && b.type === 'text') {
        const s = str((b as { text?: unknown }).text);
        if (s) out.push(this.#ev({ type: 'text', delta: s }));
      } else if (!partial && b.type === 'thinking') {
        const s = str((b as { thinking?: unknown }).thinking);
        if (s) out.push(this.#ev({ type: 'thinking', delta: s }));
      }
    }
    if (partial || this.#usageDone.has(id)) return;
    const prev = this.#pending.get(id);
    const raw = isObj(m.usage) ? m.usage : prev?.raw ?? {};
    if (prev) { prev.raw = raw; prev.model = str(m.model) ?? prev.model; }
    else this.#pending.set(id, { partial: false, model: str(m.model) ?? '', raw, startAt: this.#now });
  }

  #user(f: UserFrame, out: StreamFact[]): void {
    const c = isObj(f.message) ? f.message.content : undefined;
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (!isObj(b) || b.type !== 'tool_result') continue;
      const r = b as unknown as ToolResultBlock;
      const callId = str(r.tool_use_id) ?? '';
      const call = this.#calls.get(callId);
      const e: Rec = { type: 'result', callId, tool: call?.tool ?? '', isError: r.is_error === true };
      if (call) e.durationMs = this.#now - call.at;
      const refusal = r.is_error === true ? refusalOf(r.content, call?.tool) : undefined;
      if (refusal !== undefined) out.push({ kind: 'refusal', callId, ...refusal });
      out.push(this.#ev(e));
    }
  }

  #streamEvent(f: StreamEventFrame, out: StreamFact[]): void {
    const e = f.event as unknown;
    if (!isObj(e)) return;
    switch (e.type) {
      case 'message_start': {
        const m = isObj(e.message) ? e.message : {};
        const id = str(m.id) ?? '';
        const model = str(m.model) ?? '';
        this.#open = id;
        this.#partialIds.add(id);
        capped(this.#partialIds);
        if (model === SYNTHETIC || this.#usageDone.has(id)) return;
        this.#pending.delete(id);
        this.#pending.set(id, { partial: true, model, raw: isObj(m.usage) ? { ...m.usage } : {}, startAt: this.#now });
        return;
      }
      case 'content_block_delta': {
        if (this.#open === undefined || !this.#pending.has(this.#open)) return; // no open message, or <synthetic>
        const d = isObj(e.delta) ? e.delta : {};
        if (d.type === 'text_delta') { const s = str(d.text); if (s) out.push(this.#ev({ type: 'text', delta: s })); }
        else if (d.type === 'thinking_delta') { const s = str(d.thinking); if (s) out.push(this.#ev({ type: 'thinking', delta: s })); }
        return;
      }
      case 'message_delta': {
        const p = this.#open !== undefined ? this.#pending.get(this.#open) : undefined;
        if (p && isObj(e.usage)) p.raw = { ...p.raw, ...e.usage };
        return;
      }
      case 'message_stop': {
        const id = this.#open;
        this.#open = undefined;
        if (id === undefined) return;
        const p = this.#pending.get(id);
        if (!p || !p.partial) return;
        this.#pending.delete(id);
        this.#usageDone.add(id);
        capped(this.#usageDone);
        const usage = toUsage(p.raw, p.model, id);
        out.push({ kind: 'usage', usage });
        const req: Rec = { type: 'request', purpose: 'worker', ms: this.#now - p.startAt, usage };
        if (this.#conversationId !== undefined) req.conversationId = this.#conversationId;
        out.push(this.#ev(req));
        return;
      }
      default: return;
    }
  }

  #rate(f: RateLimitFrame, out: StreamFact[]): void {
    const i = isObj(f.rate_limit_info) ? f.rate_limit_info : undefined;
    if (!i || typeof i.status !== 'string' || !RATE_STATUSES.has(i.status)) return;
    const rate: Rec = { status: i.status, windows: isObj(i.unifiedWindows) ? i.unifiedWindows : {} };
    if (typeof i.resetsAt === 'number') rate.resetsAt = i.resetsAt;
    out.push({ kind: 'rate', rate: rate as unknown as Extract<StreamFact, { kind: 'rate' }>['rate'] });
  }

  /** F5: every pending message's usage, in first-seen order (an open partial one gets no request event). */
  #flushPending(out: StreamFact[]): void {
    for (const [id, p] of this.#pending) {
      this.#usageDone.add(id);
      capped(this.#usageDone);
      out.push({ kind: 'usage', usage: toUsage(p.raw, p.model, id) });
    }
    this.#pending.clear();
    this.#open = undefined;
  }

  #result(f: ResultFrame, out: StreamFact[]): void {
    this.#flushPending(out);
    const r: ResultFact = {
      kind: 'result',
      isError: typeof f.is_error === 'boolean' ? f.is_error : true, // fail closed; never from subtype
      subtype: str(f.subtype) ?? '',
      numTurns: num(f.num_turns),
    };
    if (typeof f.result === 'string') r.text = f.result;
    if (this.#synText !== undefined) r.errorText = redact(this.#synText.join('\n'), this.#secrets);
    if (this.#synError !== undefined) r.syntheticError = this.#synError;
    const apiError = str(f.api_error) ?? this.#synApiError;
    if (apiError !== undefined) r.apiError = apiError;
    if (Array.isArray(f.errors)) r.errors = f.errors.filter((e): e is string => typeof e === 'string').map((e) => redact(e, this.#secrets));
    if (typeof f.terminal_reason === 'string') r.terminalReason = f.terminal_reason;

    const since = isObj(f.model_usage_since_last_result) ? f.model_usage_since_last_result : undefined;
    const src = since ?? (isObj(f.modelUsage) ? f.modelUsage : undefined);
    if (src) {
      const uuid = str(f.uuid) ?? '';
      const usage: Usage[] = [];
      const byModel = new Map<string, number>(); // a Map, so a "__proto__" model key is kept
      for (const [model, m] of Object.entries(src)) {
        if (!isObj(m)) continue;
        usage.push(modelUsage(m, model, uuid));
        if (typeof m.costUSD === 'number') byModel.set(model, m.costUSD);
      }
      r.usage = usage;
      r.costByModel = Object.fromEntries(byModel);
      if (since) r.costUsd = [...byModel.values()].reduce((a, b) => a + b, 0);
    }
    if (!since && typeof f.total_cost_usd === 'number') { r.costUsd = f.total_cost_usd; r.costCumulative = true; }
    out.push(r);

    this.#synText = undefined;
    this.#synError = undefined;
    this.#synApiError = undefined;
    // A result ends the turn: its message ids are done with (pending was flushed above).
    this.#usageDone.clear();
    this.#partialIds.clear();
  }
}
