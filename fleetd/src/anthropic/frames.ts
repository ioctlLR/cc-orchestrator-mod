// Sub-item 4b's types (STEP-2-PLAN §2.8 4b; §3 Item 4 → 4b): the stream-json frames `claude -p` writes on stdout,
// as measured on Claude Code 2.1.318 (SPIKE.md §14, fixtures under test/fixtures/anthropic/), and the facts the
// stream reader (src/anthropic/stream.ts) turns them into. Types only: nothing here runs
// (the constants MAX_LINE_LENGTH and MALFORMED_KEEP are in stream.ts).
//
// Two kinds of frame shape are typed here:
// - MEASURED: seen in the spike's stream.jsonl files (control_*, system/init, system/api_retry,
//   system/thinking_tokens, assistant, user, rate_limit_event, result).
// - UNMEASURED: `stream_event` (the partial frames that `--include-partial-messages` adds). The spike driver ran
//   with partials off, so no fixture has one. The shape here is the Anthropic Messages API's streaming events
//   wrapped in `{ type: 'stream_event', event }`, as the Agent SDK documents it; test/fixtures/anthropic/h-partial.jsonl
//   is hand-written to it. 4l's live run confirms it.
//
// Every field the reader does not read is left out or optional: a frame carries many more (see the fixtures).
// The reader must tolerate extra fields and missing optional ones.

import type { WorkerEvent } from '../backends/types.ts';
import type { Clock } from '../util/clock.ts';

// ---------------------------------------------------------------------------------------------------------------
// Raw frames (one JSON object per stdout line)
// ---------------------------------------------------------------------------------------------------------------

/** `usage` on an `assistant` frame's message, on `message_start.message`, and (partly) on `message_delta`. */
export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  /** Total cache writes; split below. With no `cache_creation`, the reader counts all of it as 5 m writes. */
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

export interface TextBlock { type: 'text'; text: string }
/** Measured: `thinking` is "" on 2.1.318's assistant frames (the display is `updates`); a signature follows. */
export interface ThinkingBlock { type: 'thinking'; thinking: string; signature?: string }
export interface ToolUseBlock { type: 'tool_use'; id: string; name: string; input: unknown }
export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  /** Measured: a string (Bash, MCP) or an array of blocks. The reader reads it only for the engine's own
   *  input-validation refusal (the `refusal` fact). */
  content?: unknown;
  /** Measured: absent on MCP tool results (as6-next); absent means false. */
  is_error?: boolean;
}
export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock | { type: string };

/** `{ type: 'control_request' | 'control_response' | 'control_cancel_request', … }`: 4e's frames, passed through. */
export interface ControlFrame {
  type: 'control_request' | 'control_response' | 'control_cancel_request';
  request_id?: string;
  request?: { subtype: string; [k: string]: unknown };
  response?: { subtype: string; request_id?: string; response?: unknown; error?: string; [k: string]: unknown };
  [k: string]: unknown;
}

export interface SystemInitFrame {
  type: 'system'; subtype: 'init';
  session_id: string; tools: string[]; model: string;
  cwd?: string; permissionMode?: string; apiKeySource?: string; claude_code_version?: string; uuid?: string;
}

/** Measured in as7-outage: `{ attempt, max_retries: 10, retry_delay_ms, error_status: null, error: "unknown" }`. */
export interface SystemApiRetryFrame {
  type: 'system'; subtype: 'api_retry';
  attempt: number; max_retries: number; retry_delay_ms: number;
  error_status: number | null; error: string;
  session_id?: string; uuid?: string;
}

/** Measured: progress counts while thinking. The reader ignores it. */
export interface SystemThinkingTokensFrame {
  type: 'system'; subtype: 'thinking_tokens'; estimated_tokens: number; estimated_tokens_delta: number;
}

export interface AssistantMessage {
  id: string;
  /** "<synthetic>" for the engine's own error message (as7-outage), never a real model. */
  model: string;
  role: 'assistant';
  /** Measured: one content block per frame; a message with several blocks repeats its id over several frames. */
  content: ContentBlock[];
  usage?: RawUsage;
  stop_reason?: string | null;
}

export interface AssistantFrame {
  type: 'assistant';
  message: AssistantMessage;
  parent_tool_use_id?: string | null;
  session_id?: string;
  uuid?: string;
  /** On the <synthetic> message: "server_error" (as7-outage). */
  error?: string;
  is_api_error_message?: boolean;
  /** On the <synthetic> message: "connection_failed" (as7-outage). */
  api_error?: string;
}

export interface UserFrame {
  type: 'user';
  /** Measured: `content` is an array of tool_result blocks, or of text blocks (x-interrupt's
   *  "[Request interrupted by user for tool use]"), or a string. */
  message: { role: 'user'; content: string | ContentBlock[] };
  parent_tool_use_id?: string | null;
  session_id?: string;
  uuid?: string;
}

/** Measured (A-S2): every turn has one. `rejected` was not provoked; its shape is the documented one. */
export interface RateLimitFrame {
  type: 'rate_limit_event';
  rate_limit_info: {
    status: 'allowed' | 'allowed_warning' | 'rejected';
    /** Unix seconds. */
    resetsAt?: number;
    rateLimitType?: string;
    overageStatus?: string;
    overageResetsAt?: number;
    isUsingOverage?: boolean;
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
  };
  session_id?: string;
  uuid?: string;
}

/** One entry of `result.modelUsage` / `result.model_usage_since_last_result`, keyed by model id. */
export interface RawModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreationEphemeral5mInputTokens?: number;
  cacheCreationEphemeral1hInputTokens?: number;
  costUSD?: number;
}

export interface ResultFrame {
  type: 'result';
  /** NOT the outcome: as7-outage has `subtype: "success"` with `is_error: true`. */
  subtype: string;
  /** The outcome (A-S7). */
  is_error: boolean;
  num_turns?: number;
  /** The final text; absent on x-interrupt's `error_during_execution`, "" on x-priority-now's first turn. */
  result?: string;
  /** x-interrupt: `["[ede_diagnostic] result_type=user …"]`. */
  errors?: string[];
  /** Measured: CUMULATIVE over the session (x-priority-now's second result counts both turns). */
  total_cost_usd?: number;
  /** Measured: CUMULATIVE over the session. */
  modelUsage?: Record<string, RawModelUsage>;
  /** Measured: this turn only. `{}` on as7-outage. */
  model_usage_since_last_result?: Record<string, RawModelUsage>;
  usage?: RawUsage;
  api_error?: string;
  api_error_status?: number | null;
  terminal_reason?: string;
  session_id?: string;
  uuid?: string;
  duration_ms?: number;
  duration_api_ms?: number;
}

// UNMEASURED (see the header): the partial frames.
export type StreamEventPayload =
  | { type: 'message_start'; message: { id: string; model: string; role?: 'assistant'; usage?: RawUsage; content?: ContentBlock[] } }
  | { type: 'content_block_start'; index: number; content_block: ContentBlock }
  | { type: 'content_block_delta'; index: number; delta:
      | { type: 'text_delta'; text: string }
      | { type: 'thinking_delta'; thinking: string }
      | { type: 'signature_delta'; signature: string }
      | { type: 'input_json_delta'; partial_json: string } }
  | { type: 'content_block_stop'; index: number }
  /** `usage` here is cumulative for the message: its `output_tokens` is the final count. */
  | { type: 'message_delta'; delta: { stop_reason?: string | null; stop_sequence?: string | null }; usage?: RawUsage }
  | { type: 'message_stop' };

export interface StreamEventFrame {
  type: 'stream_event';
  event: StreamEventPayload;
  parent_tool_use_id?: string | null;
  session_id?: string;
  uuid?: string;
}

export type Frame =
  | ControlFrame | SystemInitFrame | SystemApiRetryFrame | SystemThinkingTokensFrame
  | AssistantFrame | UserFrame | RateLimitFrame | ResultFrame | StreamEventFrame;

// ---------------------------------------------------------------------------------------------------------------
// Facts (what the reader returns; §2.8 4b, with the additions marked "added")
// ---------------------------------------------------------------------------------------------------------------

/** One message's usage (G437). `messageId` is the API message id; for a result's per-model usage, the result's uuid. */
export interface Usage {
  input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number;
  model: string; messageId: string;
}

export interface RateLimit {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  /** Unix seconds. */
  resetsAt?: number;
  /** From `unifiedWindows`; `{}` when absent. */
  windows: Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
}

export type StreamFact =
  | { kind: 'init'; sessionId: string; tools: string[]; model: string }
  /** call, result, text, thinking, request (with usage). */
  | { kind: 'event'; event: WorkerEvent }
  /** Once per message id (G437). */
  | { kind: 'usage'; usage: Usage }
  | { kind: 'rate'; rate: RateLimit }
  /** `errorStatus` added (the frame's `error_status`); `error` redacted. */
  | { kind: 'retry'; attempt: number; maxRetries: number; delayMs: number; error: string; errorStatus: number | null }
  | {
      kind: 'result';
      isError: boolean;
      subtype: string;
      /** The frame's `result` when it is a string ("" kept). */
      text?: string;
      /** The text of this turn's <synthetic> assistant message (its text blocks joined by "\n"), redacted. */
      errorText?: string;
      numTurns: number;
      /** This turn's usage per model, from `model_usage_since_last_result` (else `modelUsage`); messageId = the
       *  result's uuid (or ""). Not metered by 4g (the `usage` facts are); for Haiku and reconciliation. */
      usage?: Usage[];
      /** This turn's cost: the sum of `model_usage_since_last_result[*].costUSD`, else `total_cost_usd`. */
      costUsd?: number;
      /** added (4h, G464): true when `costUsd` is the session's cumulative `total_cost_usd` (no
       *  `model_usage_since_last_result`), so 4h takes the difference from the previous turn's. */
      costCumulative?: true;
      /** added: this turn's cost per model, same source as `usage`. */
      costByModel?: Record<string, number>;
      /** added: the frame's `errors`, each redacted. */
      errors?: string[];
      /** added: the frame's `api_error`, else the <synthetic> frame's `api_error` (G436's outage reading). */
      apiError?: string;
      /** added: the <synthetic> frame's `error` ("server_error"). */
      syntheticError?: string;
      /** added: the frame's `terminal_reason`. */
      terminalReason?: string;
    }
  /** added: control_request / control_response / control_cancel_request, unchanged, for 4e's ControlHost. */
  | { kind: 'control'; frame: ControlFrame }
  /** Not JSON, JSON that is not an object with a string `type`, or a line over `maxLineLength`. Logged, never
   *  fatal. `line` is redacted, then cut (stream.ts's MALFORMED_KEEP). */
  | { kind: 'malformed'; line: string }
  /** added (4h review): an `is_error` tool_result whose content carries the engine's own
   *  `<tool_use_error>InputValidationError` (measured on 2.1.318: the engine refuses a call whose input fails the tool's
   *  schema before any PreToolUse hook). Comes just before that result's `event`. */
  | { kind: 'refusal'; callId: string; reason: 'input-validation' }
  /** added (3l L2): the engine's own `<tool_use_error>Error: No such tool available: <tool>.` for a tool name not on
   *  the line (measured on 2.1.318: Opus called an unknown tool; the debug log says `Unknown tool`, no hook fires, and
   *  neither the call nor its result reaches the transcript). `tool` is the name the text gives. */
  | { kind: 'refusal'; callId: string; reason: 'unknown-tool'; tool: string };

export interface StreamReaderOptions {
  attemptId: number;
  session: number;
  clock: Clock;
  /** added (G453): the strings to cut from malformed lines and error texts (redact.ts's `secretForms(token)`). */
  secrets?: readonly string[];
  /** added (G458): a line longer than this (characters) is `malformed`. Default stream.ts's MAX_LINE_LENGTH. */
  maxLineLength?: number;
}
