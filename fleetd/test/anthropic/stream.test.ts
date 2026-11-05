// Sub-item 4b: the stream reader (src/anthropic/stream.ts). STEP-2-PLAN §2.8 4b, §3 Item 4 → 4b; G436, G437, G446,
// G453, G458; DESIGN §13 (2.1.318); SPIKE.md §14 items 1, 2, 7, 9. Types: src/anthropic/frames.ts (read it first).
//
// ── What the reader is ───────────────────────────────────────────────────────────────────────────────────────────
// `new StreamReader({ attemptId, session, clock, secrets?, maxLineLength? })`. `push(chunk)` takes stdout bytes (Buffer
// or string, split anywhere, UTF-8 split across Buffers included) and returns the facts of every line that chunk
// completed, in line order. `end()` finishes: a last line with no "\n" is parsed (or is `malformed`), pending usage
// is flushed, and those facts are returned. Lines end in "\n"; a trailing "\r" is dropped; blank lines give nothing.
// Every WorkerEvent carries the options' attemptId and session and `at = clock.now()` at the push that completed
// its line (never a frame's `timestamp`). A field the table calls absent or optional is OMITTED (no key), never set to
// undefined.
//
// F0  REDACTION (G453; the orchestrator's ruling): every fact leaving push() or end() is redactValue(fact, secrets)
//       (src/anthropic/redact.ts): every string in it, keys included, control frames and tool inputs included (cutting
//       a token from a hook input is safe for the gate). With no secrets the `sk-ant-` shape is still cut.
//
// ── Frame → fact table (the contract; each rule is tested below under its id) ───────────────────────────────────────
// F1  system/init                 → { kind:'init', sessionId: session_id, tools, model }. Every init (a second one
//                                   follows each later turn: x-interrupt, x-priority-now).
// F2  assistant tool_use block    → event { type:'call', callId: block.id, tool: block.name (raw, `mcp__…` kept),
//                                   input: block.input }. Once per tool_use id, however often the block repeats.
// F3  user tool_result block      → event { type:'result', callId: tool_use_id, tool: the name from F2's call for that
//                                   id ('' if none was seen), isError: is_error === true (absent → false),
//                                   durationMs: at(result) − at(call) when the call was seen }.
//                                   A user frame with only text blocks or string content → nothing.
// F4  text / thinking             → event { type:'text' | 'thinking', delta }.
//       partial mode (a stream_event message_start was seen for that message id): one event per content_block_delta
//         text_delta (delta.text) / thinking_delta (delta.thinking); the assistant frames of that id add no text.
//         signature_delta and input_json_delta → nothing.
//       non-partial (no message_start for that id: every real fixture): each text / thinking block of an assistant
//         frame → one event with the whole block text.
//       Never an event for an empty string. Never one for the <synthetic> message (model "<synthetic>").
// F5  usage (G437)                → { kind:'usage', usage: Usage } exactly once per message id, never for <synthetic>.
//       Usage = { input: input_tokens, output: output_tokens, cacheRead: cache_read_input_tokens,
//                 cacheWrite5m: cache_creation.ephemeral_5m_input_tokens, cacheWrite1h: …ephemeral_1h_input_tokens,
//                 model: message.model, messageId: message.id }; a missing number is 0; with no `cache_creation`
//                 object, cacheWrite5m = cache_creation_input_tokens and cacheWrite1h = 0.
//       partial mode: message_start.message.usage, with message_delta.usage's fields laid over it (its output_tokens
//         is the final count); emitted at message_stop. Assistant frames' usage is ignored for that id (it is stale:
//         as4's assistant frames say output 2–16 where the result says 407).
//       non-partial: the usage of that id's LAST assistant frame; emitted (in first-seen order of the ids) when the
//         turn's `result` frame arrives, before the result fact, or at end().
//       partial, message_stop never came (an interrupt, a kill): a message still open at `result` or end() emits its
//         usage then (message_start's usage with any message_delta laid over it), in the same first-seen order as the
//         non-partial ones, and gets NO request event.
// F6  stream_event message_start…message_stop (G446) → after F5's usage fact, event { type:'request', purpose:'worker',
//       ms: at(message_stop) − at(message_start), usage: that same Usage, conversationId: the last init's sessionId }.
//       Non-partial streams have no request events.
// F7  rate_limit_event            → { kind:'rate', rate: { status, resetsAt (Unix s), windows: unifiedWindows ?? {} } }.
// F8  system/api_retry            → { kind:'retry', attempt, maxRetries: max_retries, delayMs: retry_delay_ms,
//                                   error: redacted error, errorStatus: error_status }.
// F9  result                      → { kind:'result', … } (fields in frames.ts):
//       isError  = (is_error === true) when is_error is a boolean; anything else (absent, a string) → true (fail
//                  closed). NEVER from subtype: as7-outage is subtype "success" with is_error true.
//       subtype kept; text = result when it is a string ("" kept), else absent; numTurns = num_turns ?? 0;
//       errorText = this turn's <synthetic> assistant message text (text blocks joined "\n"), redacted; else absent;
//       syntheticError = that frame's `error`; apiError = result.api_error ?? the synthetic frame's api_error;
//       errors = result.errors (each redacted) when present; terminalReason = terminal_reason;
//       usage = one Usage per model of model_usage_since_last_result (else modelUsage), messageId = result uuid ?? '';
//       costUsd = Σ model_usage_since_last_result[*].costUSD when that field is present (0 for {}), else
//       total_cost_usd (which is cumulative over the session: never sum it); costByModel the same per model.
//       A result ends the turn: synthetic state and pending usage are per turn.
// F10 control_request / control_response / control_cancel_request → { kind:'control', frame } (the parsed object).
// F11 any other JSON object with a string `type` (system/thinking_tokens, keep_alive, unknown) → nothing.
// F12 a line that is not JSON, or JSON that is not an object with a string `type` → { kind:'malformed', line } with
//       line = redact(text, secrets) cut to MALFORMED_KEEP chars (stream.ts). Never fatal: later lines parse.
//       CUT RULE (F12 and F13, the orchestrator's ruling): when a cut removed text, any trailing text of the kept part
//       that is a non-empty prefix of a secret, a non-empty prefix of "sk-ant-", or matches /sk-ant-[A-Za-z0-9_-]*$/
//       is dropped too (the longest such suffix), so no part of a secret survives a cut.
// F13 a line longer than maxLineLength (default MAX_LINE_LENGTH, 4 MiB) → one malformed fact. Its line: the first
//       maxLineLength + (longest secret's length) characters, redacted, then cut to min(maxLineLength, MALFORMED_KEEP)
//       (so a secret straddling the cut is still cut whole), then F12's cut rule. The rest of that line is discarded
//       as it arrives.
//
// Fixtures (test/fixtures/anthropic/): as1-haiku, as4-sandbox, as6-next, as7-outage, x-interrupt, x-priority-now are
// redacted real runs (no partials). h-partial (partial mode, the Messages API streaming shape) and h-rate-rejected
// (the documented `rejected` shape) are hand-written: neither was observed.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeClock } from '../helpers/clock.ts';
import { MALFORMED_KEEP, StreamReader } from '../../src/anthropic/stream.ts';
import type { StreamFact, Usage } from '../../src/anthropic/frames.ts';
import type { WorkerEvent } from '../../src/backends/types.ts';

const FIX = join(import.meta.dirname, '../fixtures/anthropic');
const START = 1_000_000;
const STEP = 10;
const ATTEMPT = 7;
const SESSION = 2;
const TOKEN = 'sk-ant-oat01-FAKE-test-token';

/** The time at which line i of a fixture is pushed by `feed` (the clock advances STEP before each line). */
const T = (i: number): number => START + STEP * (i + 1);

function fixtureLines(name: string): string[] {
  return readFileSync(join(FIX, `${name}.jsonl`), 'utf8').split('\n').filter((l) => l.trim() !== '');
}

type Tagged = StreamFact & { idx: number };

/** Push each line (with its "\n") after advancing the clock STEP ms; tag each fact with its line index as `idx` (-1: end()). */
function feed(lines: string[], o: { secrets?: string[]; maxLineLength?: number } = {}): Tagged[] {
  const clock = new FakeClock(START);
  const r = new StreamReader({ attemptId: ATTEMPT, session: SESSION, clock, ...o });
  const out: Tagged[] = [];
  lines.forEach((l, i) => {
    clock.advance(STEP);
    for (const f of r.push(l + '\n')) out.push({ ...f, idx: i });
  });
  for (const f of r.end()) out.push({ ...f, idx: -1 });
  return out;
}
const run = (name: string): Tagged[] => feed(fixtureLines(name));
const frames = (...objs: unknown[]): string[] => objs.map((o) => JSON.stringify(o));

function ofKind<K extends StreamFact['kind']>(fs: Tagged[], kind: K): (Extract<StreamFact, { kind: K }> & { idx: number })[] {
  return fs.filter((f) => f.kind === kind) as (Extract<StreamFact, { kind: K }> & { idx: number })[];
}
type Ev<T extends WorkerEvent['type']> = WorkerEvent & { type: T };
function events<T extends WorkerEvent['type']>(fs: Tagged[], type: T): (Ev<T> & { idx: number })[] {
  return ofKind(fs, 'event').filter((f) => f.event.type === type).map((f) => ({ ...(f.event as Ev<T>), idx: f.idx }));
}

const U = (messageId: string, input: number, output: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number,
  model = 'claude-haiku-5-5'): Usage => ({ input, output, cacheRead, cacheWrite5m, cacheWrite1h, model, messageId });

const REAL = ['as1-haiku', 'as4-sandbox', 'as6-next', 'as7-outage', 'x-interrupt', 'x-priority-now'];
const ALL = [...REAL, 'h-partial', 'h-rate-rejected'];

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('F1 init', () => {
  const table: [string, { sessionId: string; tools: string[]; model: string }[]][] = [
    ['as1-haiku', [{ sessionId: '3e30445a-570b-4a04-8c53-a7e078630740', tools: [], model: 'claude-haiku-5-5' }]],
    ['as4-sandbox', [{ sessionId: 'd4f7a5ae-4782-4542-ac31-9973129415c8', tools: ['Bash'], model: 'claude-haiku-5-5' }]],
    ['as6-next', [{ sessionId: '7b0b8638-8052-4770-9a8e-4d7e926dde3a', tools: ['mcp__asprobe__probe_git'], model: 'claude-haiku-5-5' }]],
    ['x-interrupt', [
      { sessionId: '0fbcd743-55e2-4cad-b843-676bc42d8d66', tools: ['Bash'], model: 'claude-haiku-5-5' },
      { sessionId: '0fbcd743-55e2-4cad-b843-676bc42d8d66', tools: ['Bash'], model: 'claude-haiku-5-5' }]],
    ['h-partial', [{ sessionId: 'hhhhhhhh-0000-4000-8000-000000000001', tools: ['Read', 'mcp__fleet__fleet_handoff'], model: 'claude-haiku-5-5' }]],
  ];
  for (const [name, want] of table) {
    it(`${name}: one init fact per system/init frame`, () => {
      assert.deepEqual(ofKind(run(name), 'init').map(({ sessionId, tools, model }) => ({ sessionId, tools, model })), want);
    });
  }
});

describe('F2 calls', () => {
  const table: [string, { callId: string; tool: string; idx: number }[]][] = [
    ['as1-haiku', []],
    ['as4-sandbox', [{ callId: 'toolu_01AGdqxAX6PHJKncDSGnpLz1', tool: 'Bash', idx: 2 }]],
    ['as6-next', [
      { callId: 'toolu_014YizYz2fuxueBM3oZTJbie', tool: 'mcp__asprobe__probe_git', idx: 5 },
      { callId: 'toolu_011aKD4y81bnnPvSe73MNCCz', tool: 'mcp__asprobe__probe_git', idx: 9 }]],
    ['x-interrupt', [{ callId: 'toolu_017Uh1aRyGffdqyuYBsU3XFo', tool: 'Bash', idx: 2 }]],
    ['x-priority-now', [{ callId: 'toolu_01R31nA5erZLHAs3P2V7Vi2M', tool: 'Bash', idx: 2 }]],
    ['h-partial', [{ callId: 'toolu_H1', tool: 'Read', idx: 18 }]], // from the assistant frame, not content_block_start
  ];
  for (const [name, want] of table) {
    it(`${name}: a call per tool_use, raw tool name, at its frame`, () => {
      assert.deepEqual(events(run(name), 'call').map(({ callId, tool, idx }) => ({ callId, tool, idx })), want);
    });
  }

  it('the call carries the full input and the reader\'s stamps', () => {
    const [c] = events(run('h-partial'), 'call');
    assert.deepEqual(c!.input, { file_path: '/w/README' });
    assert.equal(c!.attemptId, ATTEMPT);
    assert.equal(c!.session, SESSION);
    assert.equal(c!.at, T(18));
    const [b] = events(run('as4-sandbox'), 'call');
    assert.match((b!.input as { command: string }).command, /^env \| sort \| cut -c1-60/);
  });

  it('a tool_use repeated in a later frame is one call', () => {
    const a = { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_X', name: 'Read', input: { file_path: 'a' } }] } };
    assert.equal(events(feed(frames(a, a)), 'call').length, 1);
  });
});

describe('F3 tool results', () => {
  const table: [string, { callId: string; tool: string; isError: boolean; idx: number }[]][] = [
    ['as4-sandbox', [{ callId: 'toolu_01AGdqxAX6PHJKncDSGnpLz1', tool: 'Bash', isError: false, idx: 5 }]],
    // MCP results carry no is_error at all: absent means false.
    ['as6-next', [
      { callId: 'toolu_014YizYz2fuxueBM3oZTJbie', tool: 'mcp__asprobe__probe_git', isError: false, idx: 8 },
      { callId: 'toolu_011aKD4y81bnnPvSe73MNCCz', tool: 'mcp__asprobe__probe_git', isError: false, idx: 11 }]],
    // The interrupted tool: is_error true; the "[Request interrupted…]" user text frame after it gives nothing.
    ['x-interrupt', [{ callId: 'toolu_017Uh1aRyGffdqyuYBsU3XFo', tool: 'Bash', isError: true, idx: 6 }]],
    ['x-priority-now', [{ callId: 'toolu_01R31nA5erZLHAs3P2V7Vi2M', tool: 'Bash', isError: false, idx: 5 }]],
    ['h-partial', [{ callId: 'toolu_H1', tool: 'Read', isError: false, idx: 23 }]],
  ];
  for (const [name, want] of table) {
    it(`${name}: a result per tool_result, tool name from its call`, () => {
      assert.deepEqual(events(run(name), 'result').map(({ callId, tool, isError, idx }) => ({ callId, tool, isError, idx })), want);
    });
  }

  it('durationMs is clock time from the call to its result', () => {
    const [r] = events(run('h-partial'), 'result');
    assert.equal(r!.durationMs, T(23) - T(18));
    assert.equal(r!.at, T(23));
  });

  it('a tool_result for an id never called has tool "" and no durationMs', () => {
    const u = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_nobody', content: 'x', is_error: true }] } };
    const [r] = events(feed(frames(u)), 'result');
    assert.equal(r!.tool, '');
    assert.equal(r!.isError, true);
    assert.ok(!('durationMs' in r!), 'durationMs omitted, not undefined');
  });

  it('user frames with text blocks or string content give nothing', () => {
    const a = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
    const b = { type: 'user', message: { role: 'user', content: 'plain' } };
    assert.deepEqual(feed(frames(a, b)), []);
  });
});

describe('F4 text and thinking', () => {
  const as4Text = JSON.parse(fixtureLines('as4-sandbox')[9]!).message.content[0].text as string;
  const as6Text = JSON.parse(fixtureLines('as6-next')[13]!).message.content[0].text as string;
  // Non-partial: whole blocks. The real thinking blocks are "" on 2.1.318, so no thinking events at all.
  const table: [string, string[], string[]][] = [
    ['as1-haiku', ['ok'], []],
    ['as4-sandbox', [as4Text], []],
    ['as6-next', [as6Text], []],
    ['as7-outage', [], []], // the <synthetic> message is not model text
    ['x-interrupt', ['AFTER'], []],
    ['x-priority-now', ['SECOND'], []],
    // Partial: the deltas, never the assistant frames' repeats ("Reading it.", "Let me look.", the late "Done.").
    ['h-partial', ['Read', 'ing it.', 'Done.'], ['Let me ', 'look.']],
  ];
  for (const [name, text, thinking] of table) {
    it(`${name}: text ${JSON.stringify(text).slice(0, 40)} thinking ${JSON.stringify(thinking)}`, () => {
      const fs = run(name);
      assert.deepEqual(events(fs, 'text').map((e) => e.delta), text);
      assert.deepEqual(events(fs, 'thinking').map((e) => e.delta), thinking);
    });
  }

  it('partial deltas are stamped at their own line', () => {
    assert.deepEqual(events(run('h-partial'), 'text').map((e) => e.at), [T(10), T(11), T(26)]);
  });

  it('a non-partial thinking block with text gives one thinking event', () => {
    const a = { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] } };
    assert.deepEqual(events(feed(frames(a)), 'thinking').map((e) => e.delta), ['hmm']);
  });
});

describe('F5 usage, once per message id', () => {
  const table: [string, Usage[]][] = [
    ['as1-haiku', [U('msg_011CghwrgNkbnCDe9W5LEQ8L', 376, 4, 0, 0, 0)]],
    ['as4-sandbox', [U('msg_011Cghx5yDtV3bgeEVQprV9s', 2, 16, 1215, 0, 501), U('msg_011Cghx674R4gP9NXiSb5Ap4', 2, 2, 1716, 0, 1199)]],
    ['as6-next', [U('msg_011Cgi3Sk3YU4X1KqX9jzwqC', 2, 4, 0, 0, 993), U('msg_011Cgi3SuejsrCDXj4S4Dh6C', 2, 32, 993, 0, 313),
      U('msg_011Cgi3T1bvJgrb696TgYY24', 2, 4, 1306, 0, 285)]],
    ['as7-outage', []], // <synthetic>: no usage
    ['x-interrupt', [U('msg_011CghxVw2bXJCCAWTj2Gciq', 2, 16, 1215, 0, 463), U('msg_011CghxWAQzXfYN8YEHyqE5e', 4, 3, 1678, 0, 308)]],
    ['x-priority-now', [U('msg_011CghxVvy8HB1BthGJ2nsRG', 2, 16, 1215, 0, 463), U('msg_011CghxWbSQ9wjo6gHXLdXoq', 4, 5, 1678, 0, 114)]],
    // Partial: message_start's usage with message_delta's output_tokens (57, 9) over it; the stale assistant
    // frames (output 5, 2) are ignored.
    ['h-partial', [U('msg_H1', 3, 57, 1200, 200, 500), U('msg_H2', 2, 9, 1900, 0, 40)]],
  ];
  for (const [name, want] of table) {
    it(`${name}: ${want.length} usage fact(s)`, () => {
      assert.deepEqual(ofKind(run(name), 'usage').map((f) => f.usage), want);
    });
  }

  it('non-partial: flushed at the turn\'s result line, before the result fact', () => {
    for (const [name, resultLines] of [['as6-next', [14]], ['x-interrupt', [8, 12]], ['x-priority-now', [6, 10]]] as const) {
      const fs = run(name);
      const usageLines = ofKind(fs, 'usage').map((f) => f.idx);
      assert.deepEqual(usageLines, name === 'as6-next' ? [14, 14, 14] : [...resultLines], name);
      for (const rl of resultLines) {
        const atLine = fs.filter((f) => f.idx === rl).map((f) => f.kind);
        assert.equal(atLine[atLine.length - 1], 'result', `${name}: result is the last fact of line ${rl}`);
      }
    }
  });

  it('partial: emitted at message_stop', () => {
    assert.deepEqual(ofKind(run('h-partial'), 'usage').map((f) => f.idx), [20, 29]);
  });

  it('non-partial with no result: flushed by end()', () => {
    const a = { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'x' }],
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } };
    const u = ofKind(feed(frames(a)), 'usage');
    assert.equal(u.length, 1);
    assert.equal(u[0]!.idx, -1);
    // No cache_creation split: all writes count as 5 m.
    assert.deepEqual(u[0]!.usage, U('m1', 1, 2, 3, 4, 0, 'claude-opus-5-5'));
  });

  it('missing numbers are 0', () => {
    const a = { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', role: 'assistant', content: [], usage: {} } };
    assert.deepEqual(ofKind(feed(frames(a)), 'usage').map((f) => f.usage), [U('m1', 0, 0, 0, 0, 0)]);
  });

  // Partial mode where message_stop never comes (an interrupt or a kill mid-message).
  const se = (event: unknown) => ({ type: 'stream_event', event });
  const start = se({ type: 'message_start', message: { id: 'mOpen', model: 'claude-haiku-5-5', role: 'assistant', content: [],
    usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 } } } });
  const delta = se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } });
  const mdelta = se({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 20 } });
  const result = { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 };

  it('partial, no message_stop: the open message\'s usage is emitted at the result, with no request event', () => {
    const fs = feed(frames(start, delta, mdelta, result));
    assert.deepEqual(ofKind(fs, 'usage').map((f) => ({ usage: f.usage, idx: f.idx })), [{ usage: U('mOpen', 3, 20, 10, 4, 5), idx: 3 }]);
    assert.deepEqual(fs.filter((f) => f.idx === 3).map((f) => f.kind), ['usage', 'result']);
    assert.equal(events(fs, 'request').length, 0);
    assert.deepEqual(events(fs, 'text').map((e) => e.delta), ['half']);
  });

  it('partial, no message_stop and no result: emitted by end() (message_start\'s usage alone)', () => {
    const fs = feed(frames(start, delta));
    assert.deepEqual(ofKind(fs, 'usage').map((f) => ({ usage: f.usage, idx: f.idx })), [{ usage: U('mOpen', 3, 1, 10, 4, 5), idx: -1 }]);
    assert.equal(events(fs, 'request').length, 0);
  });
});

describe('F6 request events (partial mode only)', () => {
  it('h-partial: one request per message_start…message_stop, after its usage fact', () => {
    const fs = run('h-partial');
    const reqs = events(fs, 'request');
    assert.deepEqual(reqs.map(({ purpose, ms, idx, conversationId }) => ({ purpose, ms, idx, conversationId })), [
      { purpose: 'worker', ms: T(20) - T(2), idx: 20, conversationId: 'hhhhhhhh-0000-4000-8000-000000000001' },
      { purpose: 'worker', ms: T(29) - T(24), idx: 29, conversationId: 'hhhhhhhh-0000-4000-8000-000000000001' },
    ]);
    assert.deepEqual(reqs.map((r) => r.usage), [U('msg_H1', 3, 57, 1200, 200, 500), U('msg_H2', 2, 9, 1900, 0, 40)]);
    const at20 = fs.filter((f) => f.idx === 20).map((f) => (f.kind === 'event' ? f.event.type : f.kind));
    assert.deepEqual(at20, ['usage', 'request']);
  });

  for (const name of REAL) {
    it(`${name}: no request events`, () => assert.equal(events(run(name), 'request').length, 0));
  }
});

describe('F7 rate limits', () => {
  const seven = (u: number) => ({ seven_day: { utilization: u, resetsAt: 1794168000, status: 'allowed' } });
  const table: [string, unknown[]][] = [
    ['as1-haiku', [{ status: 'allowed', resetsAt: 1794168000, windows: seven(0.02) }]],
    ['as6-next', [{ status: 'allowed', resetsAt: 1794168000, windows: seven(0.03) }]],
    ['as7-outage', []],
    ['h-partial', [{ status: 'allowed_warning', resetsAt: 1794168000,
      windows: { seven_day: { utilization: 0.81, resetsAt: 1794168000, status: 'allowed_warning' } } }]],
    // The documented shape (never observed): read the same way.
    ['h-rate-rejected', [{ status: 'rejected', resetsAt: 1794200400, windows: {
      five_hour: { utilization: 1, resetsAt: 1794200400, status: 'rejected' },
      seven_day: { utilization: 0.4, resetsAt: 1794600000, status: 'allowed' } } }]],
  ];
  for (const [name, want] of table) {
    it(`${name}: rate facts`, () => assert.deepEqual(ofKind(run(name), 'rate').map((f) => f.rate), want));
  }

  it('no unifiedWindows → windows {}', () => {
    const r = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } };
    const [f] = ofKind(feed(frames(r)), 'rate');
    assert.deepEqual(f!.rate, { status: 'allowed', windows: {} });
    assert.ok(!('resetsAt' in f!.rate), 'resetsAt omitted, not undefined');
  });
});

describe('F8 api retries', () => {
  it('as7-outage: ten retries with the measured backoff', () => {
    const rs = ofKind(run('as7-outage'), 'retry');
    assert.deepEqual(rs.map((r) => r.attempt), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(rs.map((r) => r.delayMs), [582, 1157, 2147, 4821, 9445, 18460, 36873, 36994, 36601, 37032]);
    for (const r of rs) {
      assert.equal(r.maxRetries, 10);
      assert.equal(r.error, 'unknown');
      assert.equal(r.errorStatus, null);
    }
  });

  it('the retry error is redacted', () => {
    const f = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 5, error_status: 401,
      error: `bad token ${TOKEN}` };
    const [r] = ofKind(feed(frames(f)), 'retry');
    assert.equal(r!.errorStatus, 401);
    assert.ok(!r!.error.includes(TOKEN));
  });
});

describe('F9 results: the outcome is is_error, never subtype', () => {
  type Want = Partial<Extract<StreamFact, { kind: 'result' }>>;
  const as7Text = "API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL) — the proxy refused the tunnel: check its credentials and that it allows this host";
  const table: [string, Want[]][] = [
    ['as1-haiku', [{ isError: false, subtype: 'success', text: 'ok', numTurns: 1, errorText: undefined, terminalReason: 'completed',
      usage: [U('5fa33045-2a68-4696-80b3-a44eca933b01', 376, 4, 0, 0, 0)], costUsd: 0.0000396, costByModel: { 'claude-haiku-5-5': 0.0000396 } }]],
    // A-S7: subtype "success" with is_error true is an outage, not a success. errorText from the <synthetic> message.
    ['as7-outage', [{ isError: true, subtype: 'success', text: as7Text, errorText: as7Text, syntheticError: 'server_error',
      apiError: 'connection_failed', terminalReason: 'api_error', numTurns: 1, usage: [], costUsd: 0, costByModel: {} }]],
    // §13 stdin bullet: the interrupted turn is error_during_execution, is_error, no text; the next turn is normal.
    ['x-interrupt', [
      { isError: true, subtype: 'error_during_execution', text: undefined, errorText: undefined, numTurns: 3,
        errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'], terminalReason: 'aborted_tools' },
      { isError: false, subtype: 'success', text: 'AFTER', errorText: undefined, errors: undefined, numTurns: 1,
        usage: [U('7f9aca70-6963-44f0-a59e-c22bdd107df8', 4, 28, 1678, 0, 308)] }]],
    // priority "now": the first turn ends with an empty result (kept as ""); costs are this turn's, not cumulative.
    ['x-priority-now', [
      { isError: false, subtype: 'success', text: '', numTurns: 2, costUsd: 0.00015095 },
      { isError: false, subtype: 'success', text: 'SECOND', numTurns: 1, costUsd: 0.00005648,
        usage: [U('4c376f15-b543-4c75-bffa-3c10c0f9836e', 4, 33, 1678, 0, 114)] }]],
    ['h-partial', [{ isError: false, subtype: 'success', text: 'Done.', numTurns: 2, costUsd: 0.0009,
      usage: [U('res-H', 5, 66, 3100, 200, 540)] }]],
    ['h-rate-rejected', [{ isError: true, subtype: 'success', text: 'API Error: 429 rate limited', terminalReason: 'api_error' }]],
  ];
  for (const [name, want] of table) {
    it(`${name}: ${want.length} result fact(s)`, () => {
      const got = ofKind(run(name), 'result');
      assert.equal(got.length, want.length);
      want.forEach((w, i) => {
        for (const [k, v] of Object.entries(w)) {
          const g = (got[i] as Record<string, unknown>)[k];
          if (typeof v === 'number') assert.ok(typeof g === 'number' && Math.abs(g - v) < 1e-12, `${name}[${i}].${k}: ${String(g)} ≠ ${v}`);
          else assert.deepEqual(g, v, `${name}[${i}].${k}`);
        }
      });
    });
  }

  const base = { type: 'result', num_turns: 1, result: 'r' };
  const outcome: [string, Record<string, unknown>, boolean][] = [
    ['success + is_error false', { subtype: 'success', is_error: false }, false],
    ['success + is_error true (outage)', { subtype: 'success', is_error: true }, true],
    ['error_max_turns + is_error true', { subtype: 'error_max_turns', is_error: true }, true],
    ['an error subtype with is_error false is still not an error', { subtype: 'error_during_execution', is_error: false }, false],
    ['is_error absent → fail closed', { subtype: 'success' }, true],
    ['is_error "false" (a string) → fail closed', { subtype: 'success', is_error: 'false' }, true],
  ];
  for (const [label, extra, isError] of outcome) {
    it(`outcome: ${label}`, () => {
      const [r] = ofKind(feed(frames({ ...base, ...extra })), 'result');
      assert.equal(r!.isError, isError);
      assert.equal(r!.subtype, extra.subtype);
    });
  }

  it('absent fields are omitted, not undefined', () => {
    const [i0] = ofKind(run('x-interrupt'), 'result');
    for (const k of ['text', 'errorText', 'syntheticError', 'apiError']) assert.ok(!(k in i0!), `x-interrupt[0] has ${k}`);
    const [a] = ofKind(run('as1-haiku'), 'result');
    for (const k of ['errorText', 'syntheticError', 'apiError', 'errors']) assert.ok(!(k in a!), `as1-haiku has ${k}`);
    const [bare] = ofKind(feed(frames({ type: 'result', subtype: 'success', is_error: false })), 'result');
    for (const k of ['text', 'usage', 'costUsd', 'costByModel', 'terminalReason']) assert.ok(!(k in bare!), `bare result has ${k}`);
    assert.equal(bare!.numTurns, 0);
  });

  it('errors are redacted, each', () => {
    const f = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`x ${TOKEN}`, 'plain'] };
    const [r] = ofKind(feed(frames(f), { secrets: [TOKEN] }), 'result');
    assert.deepEqual(r!.errors, ['x [REDACTED]', 'plain']);
  });

  it('no model_usage_since_last_result: cost from total_cost_usd, usage from modelUsage', () => {
    const f = { ...base, subtype: 'success', is_error: false, uuid: 'r1', total_cost_usd: 0.5,
      modelUsage: { 'claude-opus-5-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3,
        cacheCreationEphemeral5mInputTokens: 4, cacheCreationEphemeral1hInputTokens: 5, costUSD: 0.5 } } };
    const [r] = ofKind(feed(frames(f)), 'result');
    assert.equal(r!.costUsd, 0.5);
    assert.deepEqual(r!.usage, [U('r1', 1, 2, 3, 4, 5, 'claude-opus-5-5')]);
  });

  it('the <synthetic> text belongs to its turn only, and is redacted', () => {
    const syn = { type: 'assistant', error: 'server_error', message: { id: 's1', model: '<synthetic>', role: 'assistant',
      content: [{ type: 'text', text: `API Error: 401 ${TOKEN}` }, { type: 'text', text: 'second' }] } };
    const res = { ...base, subtype: 'success', is_error: true };
    const fs = feed(frames(syn, res, { ...res, is_error: false }), { secrets: [TOKEN] });
    const [r1, r2] = ofKind(fs, 'result');
    assert.ok(r1!.errorText!.startsWith('API Error: 401 '));
    assert.ok(r1!.errorText!.endsWith('\nsecond'));
    assert.ok(!r1!.errorText!.includes(TOKEN));
    assert.equal(r1!.syntheticError, 'server_error');
    assert.equal(r2!.errorText, undefined);
    assert.equal(ofKind(fs, 'usage').length, 0);
    assert.equal(events(fs, 'text').length, 0);
  });
});

describe('F10 control frames pass through', () => {
  const table: [string, string[]][] = [
    ['as1-haiku', ['control_response:init']],
    ['as4-sandbox', ['control_response:init', 'control_request:hook_callback']],
    ['as6-next', ['control_response:init', 'control_request:hook_callback', 'control_request:hook_callback']],
    ['x-interrupt', ['control_response:init', 'control_request:hook_callback', 'control_response:int-1']],
    ['h-partial', ['control_response:init', 'control_request:hook_callback']],
  ];
  for (const [name, want] of table) {
    it(`${name}: ${want.length} control fact(s)`, () => {
      const got = ofKind(run(name), 'control').map((f) =>
        f.frame.type === 'control_request' ? `control_request:${f.frame.request!.subtype}` : `${f.frame.type}:${f.frame.response!.request_id}`);
      assert.deepEqual(got, want);
    });
  }

  it('the frame is the parsed object, unchanged', () => {
    const lines = fixtureLines('as4-sandbox');
    const c = ofKind(run('as4-sandbox'), 'control').find((f) => f.frame.type === 'control_request');
    assert.deepEqual(c!.frame, JSON.parse(lines[3]!));
  });

  it('control_cancel_request too', () => {
    assert.equal(ofKind(feed(frames({ type: 'control_cancel_request', request_id: 'x' })), 'control').length, 1);
  });
});

describe('F11 other frames give nothing; F12 nothing real is malformed', () => {
  it('thinking_tokens, keep_alive and unknown types are ignored', () => {
    assert.deepEqual(feed(frames(
      { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50, estimated_tokens_delta: 50 },
      { type: 'system', subtype: 'something_new' },
      { type: 'keep_alive' },
      { type: 'brand_new_frame', x: 1 },
    )), []);
  });

  for (const name of ALL) {
    it(`${name}: no malformed facts`, () => assert.equal(ofKind(run(name), 'malformed').length, 0));
  }
});

describe('F12 malformed lines', () => {
  const table: [string, string, string][] = [
    ['not JSON', 'not json at all', 'not json at all'],
    ['a JSON number', '42', '42'],
    ['a JSON array', '[{"type":"result"}]', '[{"type":"result"}]'],
    ['an object with no type', '{"no":"type"}', '{"no":"type"}'],
    ['an object with a non-string type', '{"type":3}', '{"type":3}'],
    ['truncated JSON', '{"type":"assistant","mess', '{"type":"assistant","mess'],
  ];
  for (const [label, line, want] of table) {
    it(`${label} → malformed`, () => {
      const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
      assert.deepEqual(r.push(line + '\n'), [{ kind: 'malformed', line: want }]);
      assert.deepEqual(r.end(), []);
    });
  }

  it('the token is cut from a malformed line (by its shape even with no secrets, and by the given secrets)', () => {
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0), secrets: ['hunter2hunter2'] });
    const [a, b] = r.push(`oops ${TOKEN} here\nalso hunter2hunter2 there\n`);
    assert.equal(a!.kind, 'malformed');
    assert.ok(!(a as { line: string }).line.includes(TOKEN));
    assert.ok((a as { line: string }).line.startsWith('oops '));
    assert.ok(!(b as { line: string }).line.includes('hunter2hunter2'));
  });

  it('a malformed line is cut to MALFORMED_KEEP characters', () => {
    const [m] = ofKind(feed(['x'.repeat(MALFORMED_KEEP * 3)]), 'malformed');
    assert.equal(m!.line.length, MALFORMED_KEEP);
  });

  it('a token split across two pushes inside a malformed line is cut whole', () => {
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0), secrets: [TOKEN] });
    assert.deepEqual(r.push(`oops ${TOKEN.slice(0, 15)}`), []);
    assert.deepEqual(r.push(`${TOKEN.slice(15)} here\n`), [{ kind: 'malformed', line: 'oops [REDACTED] here' }]);
  });

  it('is never fatal: the frames after it are read', () => {
    const fs = feed(['garbage', ...fixtureLines('as1-haiku')]);
    assert.equal(ofKind(fs, 'malformed').length, 1);
    assert.equal(ofKind(fs, 'result').length, 1);
  });
});

describe('F13 oversized lines (G458)', () => {
  it('a line over maxLineLength is one malformed fact; the next line parses', () => {
    const big = 'x'.repeat(80) + TOKEN + 'y'.repeat(500);
    const ok = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', tools: [], model: 'm' });
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0), maxLineLength: 100 });
    // Sent in pieces, as a pipe would.
    const out = [...r.push(big.slice(0, 50)), ...r.push(big.slice(50, 300)), ...r.push(big.slice(300) + '\n' + ok + '\n'), ...r.end()];
    assert.deepEqual(out.map((f) => f.kind), ['malformed', 'init']);
    const line = (out[0] as { line: string }).line;
    assert.ok(line.length <= 100, `kept ${line.length}`);
    assert.ok(line.startsWith('x'.repeat(80)));
    // The kept head ends inside the token ("sk-ant-oat01-FAKE-te"): still cut.
    assert.ok(!line.includes('FAKE'), line);
  });

  it('the cut rule: a second occurrence partly inside the kept head leaves no prefix of the secret', () => {
    const secret = 'opaque-secret-value-0123456789ab'; // 32 characters
    assert.equal(secret.length, 32);
    const big = secret + 'x'.repeat(80) + secret + 'y'.repeat(100);
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0), maxLineLength: 100, secrets: [secret] });
    const out = [...r.push(big + '\n'), ...r.end()];
    // Redact-then-cut alone would give '[REDACTED]' + x×80 + 'opaque-sec'.
    assert.deepEqual(out, [{ kind: 'malformed', line: '[REDACTED]' + 'x'.repeat(80) }]);
  });

  // Fragments too short for the sk-ant- shape (so not redacted) that a cut leaves at the end are dropped.
  const frag: [string, string, string][] = [
    ['a prefix of "sk-ant-"', 'z'.repeat(MALFORMED_KEEP - 5) + 'sk-ant-oat', 'z'.repeat(MALFORMED_KEEP - 5)],    // kept tail "sk-an"
    ['"sk-ant-" and a short body', 'z'.repeat(MALFORMED_KEEP - 10) + 'sk-ant-oat01', 'z'.repeat(MALFORMED_KEEP - 10)], // kept tail "sk-ant-oat"
    ['no cut, no drop', 'z'.repeat(10) + 'sk-an', 'z'.repeat(10) + 'sk-an'],
  ];
  for (const [label, line, want] of frag) {
    it(`the cut rule: ${label}`, () => assert.equal(ofKind(feed([line]), 'malformed')[0]!.line, want));
  }

  it('a given secret straddling the cut is still cut whole', () => {
    const secret = 'opaque-secret-value-0123456789';
    const big = 'x'.repeat(90) + secret + 'y'.repeat(500);
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0), maxLineLength: 100, secrets: [secret] });
    const [m] = [...r.push(big + '\n'), ...r.end()];
    assert.equal(m!.kind, 'malformed');
    const line = (m as { line: string }).line;
    assert.ok(line.length <= 100);
    assert.ok(!line.includes('opaque-sec'), line);
  });
});

describe('F0 every fact is redacted', () => {
  const se = (event: unknown) => ({ type: 'stream_event', event });
  const hostile = frames(
    { type: 'system', subtype: 'init', session_id: 's', tools: ['Read'], model: 'claude-haiku-5-5' },
    { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', role: 'assistant', content: [{ type: 'text', text: `see ${TOKEN}` }] } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_T', name: 'Read', input: { a: { b: [`deep ${TOKEN}`] } } }] } },
    { type: 'control_request', request_id: 'cr', request: { subtype: 'hook_callback', callback_id: 'fleet-pre',
      input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `echo ${TOKEN}` }, tool_use_id: 'toolu_T' } } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_T', content: TOKEN }] } },
    se({ type: 'message_start', message: { id: 'm2', model: 'claude-haiku-5-5', role: 'assistant', content: [], usage: {} } }),
    se({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `think ${TOKEN}` } }),
    se({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `say ${TOKEN}` } }),
    se({ type: 'message_stop' }),
    { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 1, error_status: null, error: TOKEN },
    { type: 'result', subtype: 'success', is_error: true, num_turns: 2, result: `final ${TOKEN}`, errors: [`err ${TOKEN}`],
      api_error: `api ${TOKEN}` },
  );
  for (const [label, secrets] of [['with secrets [TOKEN]', [TOKEN]], ['with no secrets (the sk-ant- shape)', []]] as const) {
    it(label, () => {
      const fs = feed(hostile, { secrets: [...secrets] });
      const all = JSON.stringify(fs);
      assert.ok(!all.includes(TOKEN), all);
      assert.ok(!all.includes('FAKE-test'), all);
      // Every place the token was is still there, redacted.
      assert.deepEqual(events(fs, 'text').map((e) => e.delta), ['see [REDACTED]', 'say [REDACTED]']);
      assert.deepEqual(events(fs, 'thinking').map((e) => e.delta), ['think [REDACTED]']);
      assert.deepEqual(events(fs, 'call')[0]!.input, { a: { b: ['deep [REDACTED]'] } });
      const ctl = ofKind(fs, 'control')[0]!.frame as unknown as { request: { input: { tool_input: { command: string } } } };
      assert.equal(ctl.request.input.tool_input.command, 'echo [REDACTED]');
      const [r] = ofKind(fs, 'result');
      assert.equal(r!.text, 'final [REDACTED]');
      assert.deepEqual(r!.errors, ['err [REDACTED]']);
      assert.equal(r!.apiError, 'api [REDACTED]');
      assert.equal(ofKind(fs, 'retry')[0]!.error, '[REDACTED]');
    });
  }
});

describe('chunking', () => {
  for (const name of ['as6-next', 'h-partial', 'x-interrupt']) {
    it(`${name}: 7-byte chunks give the same facts as whole lines`, () => {
      const text = fixtureLines(name).join('\n') + '\n';
      const whole = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(5) });
      const want = [...whole.push(text), ...whole.end()];
      const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(5) });
      const buf = Buffer.from(text, 'utf8');
      const got: StreamFact[] = [];
      for (let i = 0; i < buf.length; i += 7) got.push(...r.push(buf.subarray(i, i + 7)));
      got.push(...r.end());
      assert.deepEqual(got, want);
      assert.ok(want.length > 0);
    });
  }

  it('a frame split across two pushes parses once, on the push that completes it', () => {
    const line = fixtureLines('as1-haiku')[1]!;
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
    assert.deepEqual(r.push(line.slice(0, 40)), []);
    const facts = r.push(line.slice(40) + '\n');
    assert.deepEqual(facts.map((f) => f.kind), ['init']);
    assert.deepEqual(r.end(), []);
  });

  it('a UTF-8 character split across Buffers is decoded whole', () => {
    const line = JSON.stringify({ type: 'assistant', message: { id: 'm', model: 'claude-haiku-5-5', role: 'assistant',
      content: [{ type: 'text', text: 'héllo — ✓' }] } }) + '\n';
    const buf = Buffer.from(line, 'utf8');
    const cut = buf.indexOf(Buffer.from('✓', 'utf8')) + 1; // inside the 3-byte ✓
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
    const facts = [...r.push(buf.subarray(0, cut)), ...r.push(buf.subarray(cut)), ...r.end()];
    const texts = facts.filter((f) => f.kind === 'event' && f.event.type === 'text').map((f) => (f as { event: { delta: string } }).event.delta);
    assert.deepEqual(texts, ['héllo — ✓']);
  });

  it('CRLF endings and blank lines', () => {
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
    const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', tools: [], model: 'm' });
    assert.deepEqual(r.push(`\n\r\n${init}\r\n\n`).map((f) => f.kind), ['init']);
  });

  it('end() parses a last line with no newline, or reports it malformed', () => {
    const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', tools: [], model: 'm' });
    const a = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
    assert.deepEqual(a.push(init), []);
    assert.deepEqual(a.end().map((f) => f.kind), ['init']);
    const b = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
    b.push('{"type":"res');
    assert.deepEqual(b.end(), [{ kind: 'malformed', line: '{"type":"res' }]);
  });
});

// ── Added after the 4b implementation review (robustness and bounded state) ─────────────────────────────────────────

describe('robustness: deep nesting never throws or loses other facts', () => {
  // Built as text: JSON.stringify itself overflows at this depth (JSON.parse does not).
  const deep = (depth: number): string => '{"d":'.repeat(depth) + JSON.stringify(TOKEN) + '}'.repeat(depth);
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', tools: [], model: 'm' });

  it('a depth-10,000 control_request and a depth-10,000 tool input, each followed by a normal line in one chunk', () => {
    const ctl = `{"type":"control_request","request_id":"deep","request":{"subtype":"hook_callback","input":${deep(10_000)}}}`;
    const call = `{"type":"assistant","message":{"id":"m1","model":"claude-haiku-5-5","role":"assistant",`
      + `"content":[{"type":"tool_use","id":"toolu_D","name":"Read","input":${deep(10_000)}}]}}`;
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0), secrets: [TOKEN] });
    const out = [...r.push(`${ctl}\n${init}\n${call}\n${init}\n`), ...r.end()];
    assert.deepEqual(out.map((f) => (f.kind === 'event' ? f.event.type : f.kind)), ['control', 'init', 'call', 'init', 'usage']);
    // The deep leaves are redacted (walked iteratively).
    let v = (out[0] as unknown as { frame: { request: { input: unknown } } }).frame.request.input;
    for (let i = 0; i < 10_000; i++) v = (v as { d: unknown }).d;
    assert.equal(v, '[REDACTED]');
    v = (out[2] as unknown as { event: { input: unknown } }).event.input;
    for (let i = 0; i < 10_000; i++) v = (v as { d: unknown }).d;
    assert.equal(v, '[REDACTED]');
  });

  it('a "__proto__" model key keeps its cost', () => {
    const line = '{"type":"result","subtype":"success","is_error":false,"model_usage_since_last_result":{"__proto__":{"costUSD":0.25}}}';
    const [res] = ofKind(feed([line]), 'result');
    assert.equal(res!.costUsd, 0.25);
    assert.ok(Object.prototype.hasOwnProperty.call(res!.costByModel, '__proto__'));
    assert.equal(Object.getOwnPropertyDescriptor(res!.costByModel, '__proto__')!.value, 0.25);
  });

  it('a rate_limit_event with an unknown status gives nothing', () => {
    assert.deepEqual(feed(frames({ type: 'rate_limit_event', rate_limit_info: { status: 'weird' } },
      { type: 'rate_limit_event', rate_limit_info: {} })), []);
  });

  it('a \\u-escaped token in a malformed line is decoded, then cut', () => {
    const esc = [...TOKEN].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    const [m] = ofKind(feed([`{"type":"x","bad": "${esc}`], { secrets: [TOKEN] }), 'malformed');
    assert.ok(!m!.line.includes(TOKEN), m!.line);
    assert.ok(!m!.line.includes(esc), m!.line);
    assert.ok(m!.line.includes('[REDACTED]'), m!.line);
  });

  it('only printable ASCII escapes are decoded: \\u000a and \\u001b stay escaped in a malformed line', () => {
    const [m] = ofKind(feed(['{"type":"x","bad": "a \\u000a b \\u001b[31m c \\u0041']), 'malformed');
    assert.ok(!m!.line.includes('\n') && !m!.line.includes('\u001b'), JSON.stringify(m!.line));
    assert.ok(m!.line.includes('\\u000a') && m!.line.includes('\\u001b'), m!.line);
    assert.ok(m!.line.includes(' A'), m!.line);
  });
});

describe('bounded state: per-id sets are capped and cleared per turn', () => {
  it('many calls and turns keep the sets bounded', () => {
    const r = new StreamReader({ attemptId: 1, session: 1, clock: new FakeClock(0) });
    const se = (event: unknown) => JSON.stringify({ type: 'stream_event', event });
    let maxCalls = 0;
    let maxPartial = 0;
    for (let turn = 0; turn < 3; turn++) {
      const lines: string[] = [];
      for (let i = 0; i < 2500; i++) {
        const id = `m${turn}-${i}`;
        lines.push(se({ type: 'message_start', message: { id, model: 'claude-haiku-5-5', content: [], usage: {} } }));
        lines.push(JSON.stringify({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', role: 'assistant',
          content: [{ type: 'tool_use', id: `toolu_${turn}_${i}`, name: 'Read', input: {} }] } }));
        lines.push(se({ type: 'message_stop' }));
      }
      r.push(lines.join('\n') + '\n');
      maxCalls = Math.max(maxCalls, r.stateSizes.calls);
      maxPartial = Math.max(maxPartial, r.stateSizes.partialIds);
      r.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }) + '\n');
      assert.equal(r.stateSizes.partialIds, 0);
      assert.equal(r.stateSizes.usageDone, 0);
      assert.equal(r.stateSizes.pending, 0);
    }
    assert.ok(maxCalls <= 2000, `calls ${maxCalls}`);
    assert.ok(maxPartial <= 2000, `partialIds ${maxPartial}`);
    // An evicted call's result: tool '' and no durationMs (F3).
    const [res] = r.push(JSON.stringify({ type: 'user', message: { role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_0_0', content: 'x' }] } }) + '\n');
    const ev = (res as { event: { tool: string } }).event;
    assert.equal(ev.tool, '');
    assert.ok(!('durationMs' in ev));
  });
});

// Appended with 4h's review (2026-11-04): the `costCumulative` marker (G464, so 4h charges the per-turn difference)
// and the `refusal` fact (the engine's own input-validation refusal, measured on 2.1.318: no PreToolUse fires).
describe('4h additions: costCumulative and refusal', () => {
  it('costCumulative is true only when costUsd is the cumulative total_cost_usd', () => {
    const since = { type: 'result', subtype: 'success', is_error: false, uuid: 'r1', total_cost_usd: 0.9,
      model_usage_since_last_result: { 'claude-opus-5-5': { inputTokens: 1, outputTokens: 1, costUSD: 0.25 } } };
    const none = { type: 'result', subtype: 'success', is_error: false, uuid: 'r2', total_cost_usd: 0.9 };
    const [a, b] = ofKind(feed(frames(since, none)), 'result');
    assert.equal(a!.costUsd, 0.25);
    assert.ok(!('costCumulative' in a!), 'per-turn cost: no marker');
    assert.equal(b!.costUsd, 0.9);
    assert.equal(b!.costCumulative, true);
    const [bare] = ofKind(feed(frames({ type: 'result', subtype: 'success', is_error: false })), 'result');
    assert.ok(!('costCumulative' in bare!), 'no cost: no marker');
  });

  const call = (id: string) => ({ type: 'assistant', message: { model: 'claude-opus-5-5', id: `m-${id}`, role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'Read', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } });
  const res = (id: string, content: unknown, isError: boolean) => ({ type: 'user', message: { role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
  const MARK = '<tool_use_error>InputValidationError: Read failed due to the following issue:\nThe required parameter `file_path` is missing</tool_use_error>';

  it('3l L2: the engine\'s unknown-tool refusal is a refusal fact naming the tool; not without is_error', () => {
    const UNKNOWN = '<tool_use_error>Error: No such tool available: unknown_tool</tool_use_error>';   // measured on 2.1.318
    const HINTED = '<tool_use_error>Error: No such tool available: unknown_tool. unknown_tool is not a tool you can call.</tool_use_error>';
    const LONGER = '<tool_use_error>Error: No such tool available: unknown_tool_x</tool_use_error>';
    const named = (id: string, name: string) => ({ ...call(id), message: { ...call(id).message, content: [{ type: 'tool_use', id, name, input: {} }] } });
    const fs = feed(frames(named('u1', 'unknown_tool'), res('u1', UNKNOWN, true), named('u2', 'unknown_tool'), res('u2', UNKNOWN, false),
      // review: text naming another tool than the call's (a Read whose output imitates it), a text block, no call seen
      call('u3'), res('u3', UNKNOWN, true), named('u4', 'unknown_tool'), res('u4', [{ type: 'text', text: UNKNOWN }], true),
      res('u5', UNKNOWN, true), named('u6', 'unknown_tool'), res('u6', HINTED, true), named('u7', 'unknown_tool'), res('u7', LONGER, true)));
    assert.deepEqual(ofKind(fs, 'refusal').map((f) => ({ callId: f.callId, reason: f.reason, tool: 'tool' in f ? f.tool : undefined })), [{ callId: 'u1', reason: 'unknown-tool', tool: 'unknown_tool' }, { callId: 'u6', reason: 'unknown-tool', tool: 'unknown_tool' }]);
  });

  it('an is_error result starting with the marker (string or text block) gets a refusal fact just before its event', () => {
    const fs = feed(frames(call('t1'), res('t1', MARK, true), call('t2'), res('t2', [{ type: 'text', text: MARK }], true)));
    const refusals = ofKind(fs, 'refusal');
    assert.deepEqual(refusals.map(({ callId, reason }) => ({ callId, reason })),
      [{ callId: 't1', reason: 'input-validation' }, { callId: 't2', reason: 'input-validation' }]);
    for (const r of refusals) {
      const next = fs[fs.indexOf(r as unknown as Tagged) + 1] as unknown as { kind: string; event?: { type: string; callId: string } };
      assert.equal(next.kind, 'event');
      assert.equal(next.event?.type, 'result');
      assert.equal(next.event?.callId, r.callId);
    }
  });

  it('no refusal for a result that is not is_error, or whose text does not start with the marker', () => {
    const fs = feed(frames(call('t1'), res('t1', MARK, false), call('t2'), res('t2', `ran: ${MARK}`, true),
      call('t3'), res('t3', 'Error: no such file', true)));
    assert.deepEqual(ofKind(fs, 'refusal'), []);
  });
});
