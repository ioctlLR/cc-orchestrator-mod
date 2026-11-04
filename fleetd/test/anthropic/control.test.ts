// Sub-item 4e: the control-protocol host (src/anthropic/control.ts; STEP-2-PLAN §2.8 4e, §3 Item 4 → 4e).
// Rests on DESIGN §11a (the line, `initialize` first), §13 (2.1.318: the hook timeout up to 2147483 s, priorities,
// interrupt), §5 (pacing lever 1; hold), §6 (never answer a callback fleetd does not know; a park stays unanswered),
// SPIKE §14 items 1, 6, 9, 11, and G432, G447, G450, G453, G458, G459.
//
// The contract (unit tests drive the host with frames directly and a FakeClock; the e2e block drives it against
// 4c's fake `claude` with the real clock, so nothing here depends on 4b's reader):
//
// C1  initialize() writes the first frame: `{ type: 'control_request', request_id, request: { subtype: 'initialize',
//     hooks: { PreToolUse: [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }] } } }`. Nothing is
//     written before it. It resolves from the `control_response` with its request_id: `{ hooksApplied, tokenSource,
//     apiProvider }` from `response.hooks_applied` and `response.account` (absent fields undefined; 4h judges them,
//     G432). An error response rejects; no response in 30 s rejects; a second initialize() rejects. Every rejection's
//     message is redacted.
// C2  Each `hook_callback` with callback_id 'fleet-pre' → onHook({ requestId: request_id, toolUseId:
//     input.tool_use_id, tool: input.tool_name, input: input.tool_input }, signal), the input passed raw (the gate
//     needs it; 4h keeps tokens out of rows). Its verdict is written as `{ type: 'control_response', response:
//     { subtype: 'success', request_id, response: { hookSpecificOutput: { hookEventName: 'PreToolUse',
//     permissionDecision: 'allow' | 'deny', permissionDecisionReason? } } } }` no sooner than delay() ms after the
//     verdict (delay() sampled then); an allow carries no permissionDecisionReason. Answers go out in the order they
//     become due, not arrival order. An onHook that throws or rejects is answered deny (fail closed) with a fixed
//     fleet reason that never contains the thrown message, and logged with rule `claude.internal`.
//     The cap (G458): a callback is pending while it is unanswered (parked, waiting on its delay, or held); with
//     MAX_PENDING (64, or the `maxPending` option) pending, a further callback is denied at once without onHook and
//     logged `claude.internal`. A callback reusing a pending request_id is denied without a second onHook call.
// C3  A callback whose verdict never comes stays unanswered, however long (a park; SPIKE §14 item 11), and stays in
//     pending(). close() aborts every pending signal, empties pending() and rejects a pending initialize() or
//     interrupt(); after it nothing but denies reaches stdin: no allow (queued, held or late), no queued or held
//     turn, and turn() throws.
// C4  G459: a hook_callback with any other callback id, or arriving after close(), is answered deny without calling
//     onHook and logged with rule `claude.unknown-callback`. A malformed hook_callback with a request_id (no input, a
//     non-object tool_input, no tool_use_id) gets exactly one deny for it, no onHook call, and a log line; a frame
//     with no request_id is only logged. Any other control_request subtype from the engine gets `{ type:
//     'control_response', response: { subtype: 'error', request_id, error } }` and a log line. A control_response
//     for no request the host sent is logged and never throws. `control_cancel_request` is logged and changes
//     nothing (proposed: the claude-code-host notes say the engine's cancel map holds only side_question; a hook
//     cancel on 2.1.318 is unmeasured).
// C5  turn(text, priority) writes `{ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id:
//     null, session_id: '', priority }`; a turn without a valid priority is a type error and throws at run time
//     (G450). A turn before initialize() has resolved (or after it rejected) throws. Pacing (DESIGN §5 lever 1):
//     only `next` turns are paced. The first, or one whose previous turn has no result yet, goes at once; otherwise
//     no sooner than delay() (sampled at turn()) after the last turnEnded(); `next` turns keep their call order. A
//     `now` turn is never paced: it is written at once, even ahead of a `next` turn still waiting for its deadline.
// C6  interrupt() writes `{ type: 'control_request', request_id, request: { subtype: 'interrupt' } }` with a fresh
//     request_id and resolves on its success response (rejects on an error one); hold() does not defer it.
// C7  G447: hold() defers every hook answer and turn, a `now` turn included; pacing deadlines keep running;
//     release() writes what is due, in the order it became due, and the rest when due. onHook is still called while
//     held.
// C8  G458: the host keeps nothing per answered callback (pending() empties) and cuts every logged frame to
//     LOG_KEEP characters after redaction. The 2000-frame buffer is 4h's.
// C9  No token (the fake `sk-ant-oat01-FAKE-test-token`) in any log line, any rejection, or anything written for a
//     frame that carried it (an unknown frame, a hook error).
//
// Seams changed from §2.8 (see control.ts's header): no `timers`; onControl(ControlFrame); turnEnded(); secrets; log.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ControlHost, HOOK_CALLBACK_ID, HOOK_TIMEOUT_S, INITIALIZE_TIMEOUT_MS, LOG_KEEP, MAX_PENDING,
  type HookAnswer, type HookCall,
} from '../../src/anthropic/control.ts';
import type { ControlFrame } from '../../src/anthropic/frames.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { realClock, type Clock } from '../../src/util/clock.ts';
import { FakeClock } from '../helpers/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { FAKE_CLAUDE, FAKE_TOKEN, readReport, sha256, writeScenario, type Report, type Scenario } from '../helpers/fake-claude.ts';

type Frame = Record<string, any>;
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Deferred<T> { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

/** A Writable collecting each written line, parsed. */
function capture(): { w: Writable; lines: Frame[]; raw: () => string } {
  const lines: Frame[] = [];
  let buf = '';
  let all = '';
  const w = new Writable({
    write(chunk, _enc, cb) {
      const s = chunk.toString();
      all += s; buf += s;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i)) as Frame); buf = buf.slice(i + 1); }
      cb();
    },
  });
  return { w, lines, raw: () => all };
}

interface LogEntry { level: string; msg: string; fields?: Record<string, unknown> }
interface HookRec { c: HookCall; signal: AbortSignal; d: Deferred<HookAnswer> }

function world(o: { delay?: number; onHook?: (c: HookCall, s: AbortSignal) => Promise<HookAnswer>; maxPending?: number } = {}) {
  const clock = new FakeClock(1_000_000);
  const out = capture();
  const logs: LogEntry[] = [];
  const calls: HookRec[] = [];
  let delayMs = o.delay ?? 0;
  let delayCalls = 0;
  const host = new ControlHost({
    stdin: out.w, clock, secrets: secretForms(FAKE_TOKEN), ...(o.maxPending !== undefined ? { maxPending: o.maxPending } : {}),
    log: (level, msg, fields) => { logs.push({ level, msg, ...(fields ? { fields } : {}) }); },
    delay: () => { delayCalls++; return delayMs; },
    onHook: o.onHook ?? ((c, signal) => { const d = deferred<HookAnswer>(); calls.push({ c, signal, d }); return d.promise; }),
  });
  const settle = async (ms = 0): Promise<void> => { await flush(); await clock.advanceAsync(ms); await flush(); };
  const answers = (): Frame[] => out.lines.filter((f) => f.type === 'control_response' && f.response?.response?.hookSpecificOutput);
  const turns = (): Frame[] => out.lines.filter((f) => f.type === 'user');
  const logText = (): string => JSON.stringify(logs);
  return {
    clock, out, logs, calls, host, settle, answers, turns, logText,
    setDelay: (n: number) => { delayMs = n; },
    delayCalls: () => delayCalls,
    /** initialize() answered with a plain success. */
    async ready(): Promise<void> {
      const p = host.initialize();
      await flush();
      const req = out.lines[0]!;
      host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id,
        response: { hooks_applied: true, account: { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' } } } });
      await p;
    },
  };
}

function hookFrame(id: string, o: { callbackId?: string; tool?: string; input?: Record<string, unknown>; toolUseId?: string } = {}): ControlFrame {
  const toolUseId = o.toolUseId ?? `toolu_${id}`;
  return { type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id: o.callbackId ?? 'fleet-pre',
    input: { session_id: 'sess', hook_event_name: 'PreToolUse', tool_name: o.tool ?? 'Read',
      tool_input: o.input ?? { file_path: '/wt/a.ts' }, tool_use_id: toolUseId }, tool_use_id: toolUseId } };
}
const decisionOf = (f: Frame): string => f.response.response.hookSpecificOutput.permissionDecision as string;
const reasonOf = (f: Frame): unknown => f.response.response.hookSpecificOutput.permissionDecisionReason;
const ALLOW: HookAnswer = { allow: true };

// The G450 type rule: never called; `npm run check` fails if a priority-less turn type-checks.
function typeOnly(h: ControlHost): void {
  // @ts-expect-error every turn carries a priority (G450)
  h.turn('no priority');
  // @ts-expect-error 'later' is not a fleetd priority
  h.turn('later', 'later');
}
void typeOnly;

// ---------------------------------------------------------------------------------------------------------------
describe('C1 initialize', () => {
  test('constants are the §11a / §13 values', () => {
    assert.equal(HOOK_CALLBACK_ID, 'fleet-pre');
    assert.equal(HOOK_TIMEOUT_S, 2147483);
    assert.equal(INITIALIZE_TIMEOUT_MS, 30_000);
    assert.equal(MAX_PENDING, 64);
  });

  test('nothing is written before initialize(); initialize is the first frame with the PreToolUse registration', async () => {
    const w = world();
    await flush();
    assert.equal(w.out.lines.length, 0, 'the constructor writes nothing');
    void w.host.initialize().catch(() => {});
    await flush();
    assert.equal(w.out.lines.length, 1);
    const f = w.out.lines[0]!;
    assert.equal(f.type, 'control_request');
    assert.equal(typeof f.request_id, 'string');
    assert.ok(f.request_id.length > 0);
    assert.deepEqual(f.request, { subtype: 'initialize',
      hooks: { PreToolUse: [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }] } });
  });

  test('resolves with hooks_applied and account.tokenSource/apiProvider from its own response (G432)', async () => {
    const w = world();
    const p = w.host.initialize();
    await flush();
    const id = w.out.lines[0]!.request_id;
    let settled = false;
    void p.then(() => { settled = true; }, () => { settled = true; });
    // a response for another request id is not initialize's
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: `${id}-other`, response: { hooks_applied: true } } });
    await flush();
    assert.equal(settled, false, 'a response with another request_id does not settle initialize');
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: id, response: {
      commands: [], hooks_applied: true, pid: 4242, account: { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' } } } });
    const r = await p;
    assert.equal(r.hooksApplied, true);
    assert.equal(r.tokenSource, 'CLAUDE_CODE_OAUTH_TOKEN');
    assert.equal(r.apiProvider, 'firstParty');
  });

  test('surfaces hooks_applied false and a missing account as they are (4h refuses them, not the host)', async () => {
    const w = world();
    const p = w.host.initialize();
    await flush();
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: w.out.lines[0]!.request_id,
      response: { hooks_applied: false } } });
    const r = await p;
    assert.equal(r.hooksApplied, false);
    assert.equal(r.tokenSource, undefined);
    assert.equal(r.apiProvider, undefined);

    const w2 = world();
    const p2 = w2.host.initialize();
    await flush();
    w2.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: w2.out.lines[0]!.request_id,
      response: { hooks_applied: true, account: { tokenSource: 'none', apiProvider: 'bedrock' } } } });
    assert.deepEqual({ ...(await p2) }, { hooksApplied: true, tokenSource: 'none', apiProvider: 'bedrock' });
  });

  test('an error response rejects, the message redacted', async () => {
    const w = world();
    const p = w.host.initialize();
    await flush();
    w.host.onControl({ type: 'control_response', response: { subtype: 'error', request_id: w.out.lines[0]!.request_id,
      error: `bad token ${FAKE_TOKEN}` } });
    await assert.rejects(p, (e: Error) => {
      assert.ok(!String(e.message).includes(FAKE_TOKEN), 'no token in the rejection');
      assert.ok(!String(e.stack ?? '').includes(FAKE_TOKEN));
      return true;
    });
    assert.ok(!w.logText().includes(FAKE_TOKEN));
  });

  test('rejects after 30 s with no response, not before', async () => {
    const w = world();
    let outcome: 'pending' | 'resolved' | 'rejected' = 'pending';
    const p = w.host.initialize().then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
    await w.settle(INITIALIZE_TIMEOUT_MS - 1);
    assert.equal(outcome, 'pending');
    await w.settle(1);
    await p;
    assert.equal(outcome, 'rejected');
  });

  test('a second initialize() rejects and writes nothing', async () => {
    const w = world();
    await w.ready();
    await assert.rejects(async () => w.host.initialize());
    await flush();
    assert.equal(w.out.lines.filter((f) => f.request?.subtype === 'initialize').length, 1);
  });

  test('turn() before initialize() has resolved throws and writes nothing', async () => {
    const w = world();
    assert.throws(() => w.host.turn('early', 'next'));
    void w.host.initialize().catch(() => {});
    await flush();
    assert.throws(() => w.host.turn('still early', 'next'));
    await flush();
    assert.equal(w.turns().length, 0);
  });

  test('turn() after a rejected initialize() throws and writes nothing', async () => {
    const w = world();
    const p = w.host.initialize();
    await flush();
    w.host.onControl({ type: 'control_response', response: { subtype: 'error', request_id: w.out.lines[0]!.request_id, error: 'no' } });
    await assert.rejects(p);
    assert.throws(() => w.host.turn('after a failed initialize', 'next'));
    assert.throws(() => w.host.turn('after a failed initialize', 'now'));
    await w.settle();
    assert.equal(w.turns().length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C2 hook answers', () => {
  test('a hook_callback reaches onHook with the raw call and an unaborted signal', async () => {
    const w = world();
    await w.ready();
    w.host.onControl(hookFrame('r1', { tool: 'mcp__fleet__fleet_verdict', input: { verdict: 'accept', notes: 'x' }, toolUseId: 'toolu_9' }));
    await flush();
    assert.equal(w.calls.length, 1);
    assert.deepEqual({ ...w.calls[0]!.c }, { requestId: 'r1', toolUseId: 'toolu_9', tool: 'mcp__fleet__fleet_verdict',
      input: { verdict: 'accept', notes: 'x' } });
    assert.equal(w.calls[0]!.signal.aborted, false);
    assert.deepEqual(w.host.pending().map((c) => c.requestId), ['r1']);
  });

  test('an allow is written no sooner than delay() after the verdict, in the exact shape', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.onControl(hookFrame('r1'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle(199);
    assert.equal(w.answers().length, 0, 'not before delay()');
    await w.settle(1);
    assert.equal(w.answers().length, 1);
    const a = w.answers()[0]!;
    assert.equal(a.type, 'control_response');
    assert.equal(a.response.subtype, 'success');
    assert.equal(a.response.request_id, 'r1');
    assert.equal(a.response.response.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(decisionOf(a), 'allow');
    assert.equal(Object.hasOwn(a.response.response.hookSpecificOutput, 'permissionDecisionReason'), false,
      'an allow carries no permissionDecisionReason');
    assert.deepEqual(w.host.pending(), [], 'answered calls leave pending()');
  });

  test('a deny carries its reason as permissionDecisionReason', async () => {
    const w = world();
    await w.ready();
    w.host.onControl(hookFrame('r1', { tool: 'Bash', input: { command: 'ls' } }));
    await flush();
    w.calls[0]!.d.resolve({ allow: false, reason: 'fleet: Bash is not offered to this type' });
    await w.settle();
    assert.equal(w.answers().length, 1);
    assert.equal(decisionOf(w.answers()[0]!), 'deny');
    assert.equal(reasonOf(w.answers()[0]!), 'fleet: Bash is not offered to this type');
  });

  test('the delay counts from the verdict, not from the callback', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.onControl(hookFrame('r1'));
    await w.settle(500);
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle(199);
    assert.equal(w.answers().length, 0);
    await w.settle(1);
    assert.equal(w.answers().length, 1);
  });

  test('delay() is sampled per verdict', async () => {
    const w = world({ delay: 100 });
    await w.ready();
    w.host.onControl(hookFrame('a'));
    w.host.onControl(hookFrame('b'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);
    await flush();
    w.setDelay(300);
    w.calls[1]!.d.resolve(ALLOW);
    await w.settle(100);
    assert.deepEqual(w.answers().map((f) => f.response.request_id), ['a']);
    await w.settle(199);
    assert.equal(w.answers().length, 1);
    await w.settle(1);
    assert.deepEqual(w.answers().map((f) => f.response.request_id), ['a', 'b']);
    assert.ok(w.delayCalls() >= 2);
  });

  test('answers go out in the order they become due, not arrival order', async () => {
    const w = world({ delay: 50 });
    await w.ready();
    w.host.onControl(hookFrame('first'));
    w.host.onControl(hookFrame('second'));
    await flush();
    w.calls[1]!.d.resolve({ allow: false, reason: 'no' });
    await w.settle(10);
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle(100);
    assert.deepEqual(w.answers().map((f) => [f.response.request_id, decisionOf(f)]), [['second', 'deny'], ['first', 'allow']]);
  });

  test('an onHook that rejects is answered deny with a fixed reason, logged claude.internal, no token anywhere', async () => {
    const w = world({ onHook: async () => { throw new Error(`gate exploded near ${FAKE_TOKEN}`); } });
    await w.ready();
    w.host.onControl(hookFrame('r1'));
    await w.settle();
    assert.equal(w.answers().length, 1);
    const a = w.answers()[0]!;
    assert.equal(decisionOf(a), 'deny');
    assert.equal(typeof reasonOf(a), 'string');
    assert.ok((reasonOf(a) as string).length > 0);
    assert.ok(!(reasonOf(a) as string).includes('gate exploded'), 'the reason does not carry the thrown message');
    assert.ok(!w.out.raw().includes(FAKE_TOKEN), 'nothing written carries the token');
    assert.match(w.logText(), /claude\.internal/);
    assert.ok(!w.logText().includes(FAKE_TOKEN));
  });

  test('an onHook that throws synchronously is answered deny with the same fixed reason, logged claude.internal', async () => {
    const r = world({ onHook: async () => { throw new Error('async-boom'); } });
    await r.ready();
    r.host.onControl(hookFrame('r1'));
    await r.settle();
    const w = world({ onHook: () => { throw new Error('sync-boom'); } });
    await w.ready();
    assert.doesNotThrow(() => w.host.onControl(hookFrame('r1')));
    await w.settle();
    assert.equal(w.answers().length, 1);
    const a = w.answers()[0]!;
    assert.equal(decisionOf(a), 'deny');
    assert.ok(!String(reasonOf(a)).includes('sync-boom'));
    assert.equal(reasonOf(a), reasonOf(r.answers()[0]!), 'one fixed fleet text for both failure kinds');
    assert.match(w.logText(), /claude\.internal/);
  });

  test(`the cap: with MAX_PENDING unanswered, the next callback is denied at once without onHook (G458)`, async () => {
    const w = world();   // onHook never settles unless the test resolves it
    await w.ready();
    for (let i = 0; i < MAX_PENDING; i++) w.host.onControl(hookFrame(`p${i}`));
    await w.settle();
    assert.equal(w.calls.length, MAX_PENDING);
    assert.equal(w.answers().length, 0);
    w.host.onControl(hookFrame('over'));
    await w.settle();
    assert.equal(w.calls.length, MAX_PENDING, 'onHook not called for the one over the cap');
    assert.deepEqual(w.answers().map((f) => [f.response.request_id, decisionOf(f)]), [['over', 'deny']]);
    assert.match(w.logText(), /claude\.internal/);
    assert.equal(w.host.pending().length, MAX_PENDING);
    assert.ok(!w.host.pending().some((c) => c.requestId === 'over'));
    // one answered frees a place
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle();
    w.host.onControl(hookFrame('next-in'));
    await w.settle();
    assert.equal(w.calls.length, MAX_PENDING + 1);
    assert.equal(w.calls.at(-1)!.c.requestId, 'next-in');
  });

  test('the cap counts calls waiting on their delay and held ones; maxPending overrides it', async () => {
    const w = world({ delay: 1000, maxPending: 2 });
    await w.ready();
    w.host.onControl(hookFrame('a'));
    w.host.onControl(hookFrame('b'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);            // waiting on its delay: still pending
    w.host.hold();
    w.calls[1]!.d.resolve(ALLOW);            // held: still pending
    await w.settle(10);
    w.host.onControl(hookFrame('c'));
    await w.settle();
    assert.equal(w.calls.length, 2);
    assert.deepEqual(w.answers().map((f) => [f.response.request_id, decisionOf(f)]), [['c', 'deny']]);
  });

  test('a callback reusing a pending request_id is denied without a second onHook call', async () => {
    const w = world();
    await w.ready();
    w.host.onControl(hookFrame('dup'));
    await flush();
    w.host.onControl(hookFrame('dup', { tool: 'Bash', input: { command: 'ls' } }));
    await w.settle();
    assert.equal(w.calls.length, 1);
    assert.equal(w.answers().length, 1, 'the duplicate is answered');
    assert.equal(decisionOf(w.answers()[0]!), 'deny');
    assert.deepEqual(w.host.pending().map((c) => [c.requestId, c.tool]), [['dup', 'Read']], 'the first call stays pending');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C3 parked calls and close()', () => {
  test('a callback with no verdict stays unanswered for hours and stays in pending()', async () => {
    const w = world({ delay: 0 });
    await w.ready();
    w.host.onControl(hookFrame('park', { tool: 'Bash', input: { command: 'rm -rf build' } }));
    await w.settle(3 * 3600 * 1000);
    assert.equal(w.answers().length, 0);
    assert.deepEqual(w.host.pending().map((c) => [c.requestId, c.tool]), [['park', 'Bash']]);
    assert.equal(w.calls[0]!.signal.aborted, false);
  });

  test('close() aborts every pending signal and empties pending(); no allow is written afterwards', async () => {
    const w = world({ delay: 20 });
    await w.ready();
    w.host.onControl(hookFrame('p1'));
    w.host.onControl(hookFrame('p2'));
    await flush();
    w.host.close();
    assert.equal(w.calls[0]!.signal.aborted, true);
    assert.equal(w.calls[1]!.signal.aborted, true);
    assert.deepEqual(w.host.pending(), []);
    w.calls[0]!.d.resolve(ALLOW);
    w.calls[1]!.d.resolve(ALLOW);
    await w.settle(1000);
    assert.ok(w.answers().every((f) => decisionOf(f) !== 'allow'), 'no allow after close()');
  });

  test('a verdict due but not yet written when close() comes is never written as allow', async () => {
    const w = world({ delay: 500 });
    await w.ready();
    w.host.onControl(hookFrame('p1'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle(100);
    w.host.close();
    await w.settle(1000);
    assert.ok(w.answers().every((f) => decisionOf(f) !== 'allow'));
  });

  test('after close() nothing but denies reaches stdin: no queued or held turn, no held allow, turn() throws', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    w.host.turn('paced', 'next');            // waiting on its pacing deadline
    w.host.hold();
    w.host.turn('held', 'now');              // held
    w.host.onControl(hookFrame('h1'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);            // an allow held
    await w.settle(10);
    const before = w.out.lines.length;
    w.host.close();
    assert.throws(() => w.host.turn('after close', 'next'));
    assert.throws(() => w.host.turn('after close', 'now'));
    w.host.release();
    await w.settle(5000);
    const after = w.out.lines.slice(before);
    assert.ok(after.every((f) => f.type === 'control_response' && decisionOf(f) === 'deny'),
      `only denies after close(): ${JSON.stringify(after.map((f) => f.type))}`);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one']);
    assert.ok(w.answers().every((f) => decisionOf(f) !== 'allow'));
  });

  test('close() rejects a pending initialize() and a pending interrupt()', async () => {
    const w = world();
    const init = w.host.initialize();
    await flush();
    w.host.close();
    await assert.rejects(init);

    const v = world();
    await v.ready();
    const int = v.host.interrupt();
    await flush();
    v.host.close();
    await assert.rejects(int);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C4 frames the host does not know (G459)', () => {
  test('another callback id is denied without onHook, logged claude.unknown-callback', async () => {
    const w = world();
    await w.ready();
    w.host.onControl(hookFrame('x1', { callbackId: 'someone-else' }));
    await w.settle();
    assert.equal(w.calls.length, 0, 'onHook not called');
    assert.equal(w.answers().length, 1);
    assert.equal(w.answers()[0]!.response.request_id, 'x1');
    assert.equal(decisionOf(w.answers()[0]!), 'deny');
    assert.match(w.logText(), /claude\.unknown-callback/);
    assert.deepEqual(w.host.pending(), []);
  });

  test('a callback after close() is denied without onHook, logged claude.unknown-callback', async () => {
    const w = world();
    await w.ready();
    w.host.close();
    w.host.onControl(hookFrame('late'));
    await w.settle();
    assert.equal(w.calls.length, 0);
    assert.equal(w.answers().length, 1);
    assert.equal(decisionOf(w.answers()[0]!), 'deny');
    assert.match(w.logText(), /claude\.unknown-callback/);
  });

  test('another control_request subtype gets an error response with its request_id and a log line', async () => {
    const w = world();
    await w.ready();
    const before = w.logs.length;
    w.host.onControl({ type: 'control_request', request_id: 'can-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
    await w.settle();
    const r = w.out.lines.filter((f) => f.type === 'control_response' && f.response?.request_id === 'can-1');
    assert.equal(r.length, 1);
    assert.equal(r[0]!.response.subtype, 'error');
    assert.equal(typeof r[0]!.response.error, 'string');
    assert.equal(w.calls.length, 0);
    assert.ok(w.logs.length > before, 'logged');
  });

  test('frames with no request_id and stray responses are only logged, and never throw', async () => {
    const w = world();
    await w.ready();
    const before = w.out.lines.length;
    const bad: unknown[] = [
      { type: 'control_request' },
      { type: 'control_request', request: { subtype: 'hook_callback', callback_id: 'fleet-pre',
        input: { tool_name: 'Read', tool_input: {}, tool_use_id: 't' } } },
      { type: 'control_response' },
      { type: 'control_response', response: { subtype: 'success', request_id: 'never-sent' } },
      { type: 'control_cancel_request', request_id: 'nothing' },
    ];
    for (const f of bad) assert.doesNotThrow(() => w.host.onControl(f as ControlFrame));
    await w.settle();
    assert.ok(w.logs.length >= bad.length, 'each is logged');
    assert.equal(w.out.lines.length, before, 'nothing written for them');
    assert.equal(w.calls.length, 0);
  });

  const malformed: [string, Record<string, unknown>][] = [
    ['no input', { subtype: 'hook_callback', callback_id: 'fleet-pre' }],
    ['a non-object tool_input', { subtype: 'hook_callback', callback_id: 'fleet-pre',
      input: { tool_name: 'Read', tool_input: 'just a string', tool_use_id: 'toolu_m' } }],
    ['an array tool_input', { subtype: 'hook_callback', callback_id: 'fleet-pre',
      input: { tool_name: 'Read', tool_input: ['a'], tool_use_id: 'toolu_m' } }],
    ['no tool_use_id', { subtype: 'hook_callback', callback_id: 'fleet-pre',
      input: { tool_name: 'Read', tool_input: { file_path: '/x' } } }],
    ['no tool_name', { subtype: 'hook_callback', callback_id: 'fleet-pre',
      input: { tool_input: { file_path: '/x' }, tool_use_id: 'toolu_m' } }],
  ];
  for (const [what, request] of malformed) {
    test(`a malformed hook_callback (${what}) gets exactly one deny, no onHook, a log line`, async () => {
      const w = world();
      await w.ready();
      const logsBefore = w.logs.length;
      assert.doesNotThrow(() => w.host.onControl({ type: 'control_request', request_id: 'm1', request } as ControlFrame));
      await w.settle(1000);
      assert.equal(w.calls.length, 0);
      const mine = w.out.lines.filter((f) => f.type === 'control_response' && f.response?.request_id === 'm1');
      assert.equal(mine.length, 1);
      assert.equal(decisionOf(mine[0]!), 'deny');
      assert.ok(w.logs.length > logsBefore);
      assert.deepEqual(w.host.pending(), []);
    });
  }

  test('a hook_callback with tool_input nested 10,000 deep: one deny, claude.internal, no onHook, no throw (G464)', async () => {
    const w = world();
    await w.ready();
    // built as text: JSON.stringify overflows at this depth, JSON.parse does not
    const N = 10_000;
    const deep = JSON.parse('{"a":'.repeat(N) + '1' + '}'.repeat(N)) as Record<string, unknown>;
    assert.doesNotThrow(() => w.host.onControl(hookFrame('deep', { input: deep })));
    await w.settle(1000);
    assert.equal(w.calls.length, 0, 'onHook not called');
    const mine = w.out.lines.filter((f) => f.type === 'control_response' && f.response?.request_id === 'deep');
    assert.equal(mine.length, 1);
    assert.equal(decisionOf(mine[0]!), 'deny');
    assert.match(w.logText(), /claude\.internal/);
    assert.deepEqual(w.host.pending(), []);
  });

  test('an unknown control request nested 10,000 deep is answered error and logged without throwing (G464)', async () => {
    const w = world();
    await w.ready();
    const N = 10_000;
    const deep = JSON.parse('{"a":'.repeat(N) + '1' + '}'.repeat(N)) as unknown;
    assert.doesNotThrow(() => w.host.onControl({ type: 'control_request', request_id: 'deep-u', request: { subtype: 'mcp_message', deep } }));
    assert.doesNotThrow(() => w.host.onControl(hookFrame('deep-cb', { callbackId: 'other', input: { deep } })));
    await w.settle();
    const errs = w.out.lines.filter((f) => f.type === 'control_response' && f.response?.request_id === 'deep-u');
    assert.equal(errs.length, 1);
    assert.equal(errs[0]!.response.subtype, 'error');
    assert.equal(w.answers().filter((f) => f.response.request_id === 'deep-cb').length, 1);
    assert.doesNotThrow(() => w.logText(), 'what was logged is serialisable');
  });

  test('control_cancel_request for a pending callback changes nothing (proposed; unmeasured on 2.1.318)', async () => {
    const w = world();
    await w.ready();
    w.host.onControl(hookFrame('r1'));
    await flush();
    w.host.onControl({ type: 'control_cancel_request', request_id: 'r1' });
    await w.settle();
    assert.deepEqual(w.host.pending().map((c) => c.requestId), ['r1']);
    assert.equal(w.calls[0]!.signal.aborted, false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C5 turns', () => {
  test('a turn is written in the exact §11 shape with its priority', async () => {
    const w = world();
    await w.ready();
    w.host.turn('hello', 'next');
    await w.settle();
    assert.deepEqual(w.turns(), [{ type: 'user', message: { role: 'user', content: 'hello' }, parent_tool_use_id: null,
      session_id: '', priority: 'next' }]);
  });

  test('a turn with no or a wrong priority throws at run time and writes nothing (G450)', async () => {
    const w = world();
    await w.ready();
    const loose = w.host as unknown as { turn(t: string, p?: unknown): void };
    assert.throws(() => loose.turn('x'));
    assert.throws(() => loose.turn('x', 'later'));
    assert.throws(() => loose.turn('x', null));
    await w.settle();
    assert.equal(w.turns().length, 0);
  });

  test('the first turn goes at once, whatever delay() says', async () => {
    const w = world({ delay: 5000 });
    await w.ready();
    w.host.turn('first', 'next');
    await w.settle();
    assert.equal(w.turns().length, 1);
  });

  test('a later turn waits delay() after the previous turn\'s result (DESIGN §5 lever 1)', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle(1000);
    w.host.turnEnded();
    await w.settle(50);
    w.host.turn('two', 'next');
    await w.settle(149);
    assert.equal(w.turns().length, 1, 'not before result + delay()');
    await w.settle(1);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'two']);
  });

  test('a next turn called after the delay has elapsed goes at once', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    await w.settle(500);
    w.host.turn('two', 'next');
    await w.settle();
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'two']);
  });

  test('a next turn while the previous one has no result yet goes at once (the engine queues it)', async () => {
    const w = world({ delay: 300 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle(10);
    w.host.turn('two', 'next');
    await w.settle();
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'two']);
  });

  test('next turns keep their call order behind a pacing deadline', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    w.host.turn('two', 'next');
    w.host.turn('three', 'next');
    await w.settle(199);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one']);
    await w.settle(1);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'two', 'three']);
  });

  test('a now turn is never paced: written at once, ahead of a next turn still waiting', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    w.host.turn('two', 'next');
    w.host.turn('stop', 'now');
    await w.settle(0);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'stop'], 'stop at once');
    await w.settle(199);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'stop']);
    await w.settle(1);
    assert.deepEqual(w.turns().map((f) => [f.message.content, f.priority]), [['one', 'next'], ['stop', 'now'], ['two', 'next']]);
  });

  test('a now turn right after a result is not paced either', async () => {
    const w = world({ delay: 5000 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    w.host.turn('stop', 'now');
    await w.settle(0);
    assert.deepEqual(w.turns().map((f) => f.priority), ['next', 'now']);
  });

  test('hook answers are not held back by a paced turn', async () => {
    const w = world({ delay: 100 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    w.host.turn('two', 'next');
    w.host.onControl(hookFrame('r1'));
    await flush();
    w.setDelay(0);
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle(1);
    assert.equal(w.answers().length, 1);
    assert.equal(w.turns().length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C6 interrupt', () => {
  test('writes { subtype: interrupt } and resolves only on its own success response', async () => {
    const w = world();
    await w.ready();
    let done = false;
    const p = w.host.interrupt().then(() => { done = true; });
    await flush();
    const reqs = w.out.lines.filter((f) => f.type === 'control_request' && f.request?.subtype === 'interrupt');
    assert.equal(reqs.length, 1);
    assert.deepEqual(reqs[0]!.request, { subtype: 'interrupt' });
    const id = reqs[0]!.request_id as string;
    assert.notEqual(id, w.out.lines[0]!.request_id, 'not the initialize request id');
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: `${id}x`, response: {} } });
    await flush();
    assert.equal(done, false);
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { still_queued: [] } } });
    await p;
    assert.equal(done, true);
  });

  test('an error response rejects', async () => {
    const w = world();
    await w.ready();
    const p = w.host.interrupt();
    await flush();
    const id = w.out.lines.find((f) => f.request?.subtype === 'interrupt')!.request_id;
    w.host.onControl({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'no turn running' } });
    await assert.rejects(p);
  });

  test('two interrupts get distinct ids and do not cross', async () => {
    const w = world();
    await w.ready();
    const seen: string[] = [];
    const a = w.host.interrupt().then(() => seen.push('a'));
    const b = w.host.interrupt().then(() => seen.push('b'));
    await flush();
    const ids = w.out.lines.filter((f) => f.request?.subtype === 'interrupt').map((f) => f.request_id as string);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: ids[1]!, response: {} } });
    await b;
    assert.deepEqual(seen, ['b']);
    w.host.onControl({ type: 'control_response', response: { subtype: 'success', request_id: ids[0]!, response: {} } });
    await a;
    assert.deepEqual(seen, ['b', 'a']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C7 hold and release (G447)', () => {
  test('hold defers answers and turns; release writes them in the order they became due', async () => {
    const w = world({ delay: 100 });
    await w.ready();
    w.host.hold();
    w.host.onControl(hookFrame('A'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);              // due at +100
    await w.settle(50);
    w.host.turn('T', 'next');                  // the first turn: due at once (+50)
    await w.settle(10);
    w.host.onControl(hookFrame('B'));
    await flush();
    assert.equal(w.calls.length, 2, 'onHook is still called while held');
    w.calls[1]!.d.resolve({ allow: false, reason: 'no' });   // due at +160
    await w.settle(1000);
    assert.equal(w.answers().length, 0, 'nothing answered while held');
    assert.equal(w.turns().length, 0, 'no turn while held');
    w.host.release();
    await w.settle();
    const order = w.out.lines.slice(1).map((f) => (f.type === 'user' ? `turn:${f.message.content}` : `answer:${f.response?.request_id}`));
    assert.deepEqual(order, ['turn:T', 'answer:A', 'answer:B']);
  });

  test('release before a deadline still waits for it', async () => {
    const w = world({ delay: 300 });
    await w.ready();
    w.host.hold();
    w.host.onControl(hookFrame('A'));
    await flush();
    w.calls[0]!.d.resolve(ALLOW);
    await w.settle(100);
    w.host.release();
    await w.settle(199);
    assert.equal(w.answers().length, 0);
    await w.settle(1);
    assert.equal(w.answers().length, 1);
  });

  test('hold defers a now turn too; release writes it at once', async () => {
    const w = world({ delay: 200 });
    await w.ready();
    w.host.turn('one', 'next');
    await w.settle();
    w.host.turnEnded();
    w.host.hold();
    w.host.turn('stop', 'now');
    await w.settle(1000);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one']);
    w.host.release();
    await w.settle(0);
    assert.deepEqual(w.turns().map((f) => f.message.content), ['one', 'stop']);
  });

  test('interrupt is not held', async () => {
    const w = world();
    await w.ready();
    w.host.hold();
    void w.host.interrupt().catch(() => {});
    await w.settle();
    assert.equal(w.out.lines.filter((f) => f.request?.subtype === 'interrupt').length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C8 memory bounds (G458)', () => {
  test('3000 answered callbacks leave nothing pending; each answered once', async () => {
    const w = world({ onHook: async () => ALLOW });
    await w.ready();
    for (let batch = 0; batch < 3000 / 50; batch++) {   // batches below the cap
      for (let i = 0; i < 50; i++) w.host.onControl(hookFrame(`r${batch * 50 + i}`));
      await w.settle();
    }
    assert.equal(w.answers().length, 3000);
    assert.ok(w.answers().every((f) => decisionOf(f) === 'allow'), 'none hit the cap');
    assert.equal(new Set(w.answers().map((f) => f.response.request_id)).size, 3000);
    assert.deepEqual(w.host.pending(), []);
  });

  test('a huge unknown frame is logged cut to LOG_KEEP characters', async () => {
    const w = world();
    await w.ready();
    const big = 'x'.repeat(1024 * 1024);
    w.host.onControl({ type: 'control_request', request_id: 'big', request: { subtype: 'mcp_message', blob: big } });
    w.host.onControl(hookFrame('big2', { callbackId: 'other', input: { blob: big } }));
    await w.settle();
    assert.ok(w.logs.length >= 2);
    for (const l of w.logs) assert.ok(JSON.stringify(l).length <= LOG_KEEP + 1024, `log entry of ${JSON.stringify(l).length} chars`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C9 no token in logs or returns', () => {
  test('unknown frames carrying the token are logged redacted; the answers written for them do not echo it', async () => {
    const w = world();
    await w.ready();
    w.host.onControl({ type: 'control_request', request_id: 'u1', request: { subtype: 'elicitation', note: `tok ${FAKE_TOKEN}` } });
    w.host.onControl(hookFrame('u2', { callbackId: 'other', input: { command: `echo ${FAKE_TOKEN}` } }));
    w.host.onControl({ type: 'control_response', response: { subtype: 'error', request_id: 'nope', error: FAKE_TOKEN } });
    w.host.onControl({ type: 'control_request', request_id: FAKE_TOKEN, request: { subtype: 'weird' } } as ControlFrame);
    await w.settle();
    assert.ok(w.logs.length >= 3);
    assert.ok(!w.logText().includes(FAKE_TOKEN), 'no token in any log line');
    assert.ok(!w.logText().includes(Buffer.from(FAKE_TOKEN).toString('base64')), 'nor its base64');
    // what goes back to the engine for u1 and u2 (a request_id is echoed by protocol, so the last frame is not checked)
    const mine = w.out.lines.filter((f) => f.type === 'control_response' && ['u1', 'u2'].includes(f.response?.request_id));
    assert.equal(mine.length, 2);
    const text = JSON.stringify(mine);
    assert.ok(!text.includes(FAKE_TOKEN), 'no token in the error response or the deny');
    assert.ok(!text.includes('echo '), 'the deny reason does not echo the call input');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// End to end against 4c's fake `claude` (real clock; the fake spawned directly, no bwrap, env from scratch).
// The test routes stdout's control frames to onControl and each `result` to turnEnded(), as 4h will.

interface Live {
  host: ControlHost;
  child: ChildProcess;
  logs: LogEntry[];
  hooks: { c: HookCall; signal: AbortSignal }[];
  frames: Frame[];
  results: Frame[];
  exited: Promise<{ code: number | null }>;
  waitFor(pred: (f: Frame) => boolean, ms?: number): Promise<Frame>;
  report(): Report;
  end(): Promise<{ code: number | null }>;
}

const FLAGS = ['-p', '--permission-mode', 'dontAsk', '--tools', 'Read,Bash,mcp__fleet__fleet_verdict',
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];

function live(s: Scenario, o: { delay?: () => number; onHook?: (c: HookCall, signal: AbortSignal, h: ControlHost) => Promise<HookAnswer>;
  clock?: Clock } = {}): Live {
  const dir = tmpDir();
  const configDir = join(dir, 'config');
  mkdirSync(configDir);
  const files = writeScenario(dir, { tokenSha256: sha256(FAKE_TOKEN), ...s });
  const child = spawn(process.execPath, [FAKE_CLAUDE, files.scenarioPath, ...FLAGS], {
    cwd: dir, env: { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, CLAUDE_CONFIG_DIR: configDir, PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin!.on('error', () => {});
  const logs: LogEntry[] = [];
  const hooks: { c: HookCall; signal: AbortSignal }[] = [];
  const frames: Frame[] = [];
  const results: Frame[] = [];
  let waiters: { pred: (f: Frame) => boolean; resolve: (f: Frame) => void }[] = [];
  const host: ControlHost = new ControlHost({
    stdin: child.stdin!, clock: o.clock ?? realClock, secrets: secretForms(FAKE_TOKEN),
    log: (level, msg, fields) => { logs.push({ level, msg, ...(fields ? { fields } : {}) }); },
    delay: o.delay ?? (() => 0),
    onHook: (c, signal) => { hooks.push({ c, signal }); return o.onHook ? o.onHook(c, signal, host) : Promise.resolve(ALLOW); },
  });
  let buf = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const f = JSON.parse(line) as Frame;
      frames.push(f);
      if (f.type === 'control_request' || f.type === 'control_response' || f.type === 'control_cancel_request') host.onControl(f as ControlFrame);
      if (f.type === 'result') { results.push(f); host.turnEnded(); }
      waiters = waiters.filter((w) => (w.pred(f) ? (w.resolve(f), false) : true));
    }
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => { stderr += d; });
  const exited = new Promise<{ code: number | null }>((r) => child.on('exit', (code) => r({ code })));
  const waitFor = (pred: (f: Frame) => boolean, ms = 5000): Promise<Frame> => {
    const seen = frames.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out; frames ${frames.map((f) => f.type).join(',')}; stderr ${stderr}`)), ms);
      waiters.push({ pred, resolve: (f) => { clearTimeout(t); resolve(f); } });
    });
  };
  return {
    host, child, logs, hooks, frames, results, exited, waitFor,
    report: () => readReport(files.reportPath),
    end: async () => { host.close(); child.stdin!.end(); const t = setTimeout(() => child.kill('SIGKILL'), 3000); const r = await exited; clearTimeout(t); return r; },
  };
}
const isResult = (n: number) => { let k = -1; return (f: Frame): boolean => f.type === 'result' && ++k === n; };

describe('e2e on the fake claude', () => {
  test('initialize first with the registration; launch facts surfaced; an allowed Read paced by delay()', async () => {
    const L = live({ turns: [{ steps: [{ tool: 'Read', input: { file_path: '/wt/a.ts' }, output: 'data' }, { text: 'done' }] }] },
      { delay: () => 120 });
    const init = await L.host.initialize();
    assert.equal(init.hooksApplied, true);
    assert.equal(init.tokenSource, 'CLAUDE_CODE_OAUTH_TOKEN');
    assert.equal(init.apiProvider, 'firstParty');
    L.host.turn('go', 'next');
    const r = await L.waitFor(isResult(0));
    assert.equal(r.is_error, false);
    await L.end();
    const rep = L.report();
    assert.deepEqual(rep.protocolErrors, []);
    assert.equal(rep.received[0]!.type, 'control_request');
    assert.equal(rep.received[0]!.subtype, 'initialize');
    assert.deepEqual(rep.hooks, [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }]);
    assert.deepEqual(rep.turns.map((t) => t.priority), ['next']);
    assert.equal(rep.hookCalls.length, 1);
    const hc = rep.hookCalls[0]!;
    assert.equal(hc.decision, 'allow');
    assert.ok(hc.answeredAt! - hc.sentAt >= 100, `answered after ${hc.answeredAt! - hc.sentAt} ms, delay() 120`);
    assert.equal(L.hooks.length, 1);
    assert.equal(L.hooks[0]!.c.tool, 'Read');
    assert.equal(L.hooks[0]!.c.toolUseId, hc.toolUseId);
    assert.deepEqual(L.hooks[0]!.c.input, { file_path: '/wt/a.ts' });
    assert.ok(!JSON.stringify([L.logs, init]).includes(FAKE_TOKEN));
  });

  test('hooks_applied false and another token source are surfaced as they are', async () => {
    const L = live({ initialize: { hooksApplied: false, tokenSource: 'none', apiProvider: 'firstParty' } });
    const init = await L.host.initialize();
    assert.equal(init.hooksApplied, false);
    assert.equal(init.tokenSource, 'none');
    await L.end();
  });

  test('initialize rejects when the engine answers it with an error', async () => {
    const L = live({ initialize: { error: 'initialize refused' } });
    await assert.rejects(L.host.initialize());
    await L.end();
  });

  test('a deny reaches the engine with its reason', async () => {
    const L = live({ turns: [{ steps: [{ tool: 'Bash', input: { command: 'ls' } }, { text: 'ok' }] }] },
      { onHook: async () => ({ allow: false, reason: 'fleet: no shell for this type' }) });
    await L.host.initialize();
    L.host.turn('go', 'next');
    await L.waitFor(isResult(0));
    await L.end();
    const hc = L.report().hookCalls[0]!;
    assert.equal(hc.decision, 'deny');
    assert.equal(hc.reason, 'fleet: no shell for this type');
  });

  test('a parked call stays unanswered; close() aborts its signal; no answer ever reaches the engine', async () => {
    const L = live({ turns: [{ steps: [{ tool: 'Bash', input: { command: 'make' } }, { text: 'ok' }] }] },
      { onHook: () => new Promise<HookAnswer>(() => {}) });
    await L.host.initialize();
    L.host.turn('go', 'next');
    await L.waitFor((f) => f.type === 'control_request' && f.request?.subtype === 'hook_callback');
    await sleep(250);
    assert.equal(L.report().hookCalls[0]!.answeredAt, undefined);
    assert.deepEqual(L.host.pending().map((c) => c.tool), ['Bash']);
    assert.equal(L.results.length, 0);
    L.host.close();
    assert.equal(L.hooks[0]!.signal.aborted, true);
    await L.end();
    const hc = L.report().hookCalls[0]!;
    assert.notEqual(hc.decision, 'allow');
  });

  test('another callback id is denied without the gate (G459)', async () => {
    const L = live({ turns: [{ steps: [{ tool: 'Read', input: { file_path: '/x' }, callbackId: 'not-fleet' }, { text: 'ok' }] }] });
    await L.host.initialize();
    L.host.turn('go', 'next');
    await L.waitFor(isResult(0));
    await L.end();
    assert.equal(L.hooks.length, 0);
    assert.equal(L.report().hookCalls[0]!.decision, 'deny');
    assert.match(JSON.stringify(L.logs), /claude\.unknown-callback/);
  });

  test('an unknown control request from the engine gets an error response', async () => {
    const L = live({ turns: [{ steps: [{ controlRequest: { subtype: 'elicitation', message: 'pick one' }, await: true, timeoutMs: 2000 }, { text: 'ok' }] }] });
    await L.host.initialize();
    L.host.turn('go', 'next');
    await L.waitFor(isResult(0));
    await L.end();
    const cr = L.report().controlResponses;
    assert.equal(cr.length, 1);
    assert.equal((cr[0]!.response as Frame | null)?.subtype, 'error');
    assert.ok(L.logs.length >= 1);
  });

  test('interrupt aborts a running tool; the turn ends error_during_execution; the next turn runs', async () => {
    const L = live({ turns: [{ steps: [{ tool: 'Bash', input: { command: 'sleep 5' }, durationMs: 3000 }, { text: 'never' }] },
      { steps: [{ text: 'after' }] }] });
    await L.host.initialize();
    L.host.turn('go', 'next');
    await L.waitFor((f) => f.type === 'control_request' && f.request?.subtype === 'hook_callback');
    await sleep(150);
    await L.host.interrupt();
    const r = await L.waitFor(isResult(0));
    assert.equal(r.subtype, 'error_during_execution');
    assert.equal(r.is_error, true);
    L.host.turn('again', 'next');
    const r2 = await L.waitFor(isResult(1));
    assert.equal(r2.result, 'after');
    await L.end();
    assert.equal(L.report().interrupts.length, 1);
  });

  test('a now stop turn is not paced: with delay() 5000 it reaches the engine within 500 ms of a result', async () => {
    const L = live({ turns: [{ steps: [{ text: 'one' }] }, { steps: [{ text: 'stopping' }] }] }, { delay: () => 5000 });
    await L.host.initialize();
    L.host.turn('first', 'next');
    await L.waitFor(isResult(0));
    L.host.turn('stop now', 'now');
    await L.waitFor(isResult(1), 3000);
    await L.end();
    const rep = L.report();
    assert.deepEqual(rep.turns.map((t) => t.priority), ['next', 'now']);
    const gap = rep.turns[1]!.at - rep.results[0]!.at;
    assert.ok(gap < 500, `the now turn came ${gap} ms after the result`);
  });

  test('a later turn is paced from the previous result (delay() 150)', async () => {
    const L = live({ turns: [{ steps: [{ text: 'one' }] }, { steps: [{ text: 'two' }] }] }, { delay: () => 150 });
    await L.host.initialize();
    L.host.turn('first', 'next');
    await L.waitFor(isResult(0));
    L.host.turn('second', 'next');
    await L.waitFor(isResult(1));
    await L.end();
    const rep = L.report();
    assert.deepEqual(rep.turns.map((t) => t.priority), ['next', 'next']);
    const gap = rep.turns[1]!.at - rep.results[0]!.at;
    assert.ok(gap >= 130, `second turn ${gap} ms after the first result, delay() 150`);
  });

  test('hold defers the turn and the hook answer until release (G447)', async () => {
    const L = live({ turns: [{ steps: [{ tool: 'Read', input: { file_path: '/x' } }, { text: 'ok' }] }] },
      { onHook: async (_c, _s, h) => { h.hold(); return ALLOW; } });
    await L.host.initialize();
    L.host.hold();
    L.host.turn('go', 'next');
    await sleep(200);
    assert.equal(L.report().turns.length, 0, 'the turn is held');
    L.host.release();
    await L.waitFor((f) => f.type === 'control_request' && f.request?.subtype === 'hook_callback');
    await sleep(200);
    assert.equal(L.report().hookCalls[0]!.answeredAt, undefined, 'the answer is held');
    L.host.release();
    await L.waitFor(isResult(0));
    await L.end();
    assert.equal(L.report().hookCalls[0]!.decision, 'allow');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Added at the 4e implementation review (2026-11-04): interrupt before initialize, the duplicate id fails closed,
// denyPending (G444's stop), a bad delay() value logged once.
describe('review fixes', () => {
  test('interrupt() before initialize() rejects and writes nothing; initialize stays the first frame', async () => {
    const w = world();
    await assert.rejects(w.host.interrupt());
    await flush();
    assert.equal(w.out.lines.length, 0);
    void w.host.initialize().catch(() => {});
    await flush();
    assert.equal(w.out.lines[0]!.request.subtype, 'initialize');
    assert.equal(w.out.lines.length, 1);
  });

  test('a duplicate request id fails closed: the original verdict, even an allow, is written as a deny', async () => {
    for (const when of ['before', 'after'] as const) {
      const w = world({ delay: 100 });
      await w.ready();
      w.host.onControl(hookFrame('dup'));
      await flush();
      if (when === 'after') { w.calls[0]!.d.resolve(ALLOW); await w.settle(10); }   // allow waiting on its delay
      w.host.onControl(hookFrame('dup', { tool: 'Bash', input: { command: 'ls' } }));
      if (when === 'before') w.calls[0]!.d.resolve(ALLOW);
      await w.settle(1000);
      assert.equal(w.calls.length, 1);
      const mine = w.answers().filter((f) => f.response.request_id === 'dup');
      assert.equal(mine.length, 2, when);
      assert.ok(mine.every((f) => decisionOf(f) === 'deny'), `${when}: never an allow for a duplicated id`);
      assert.deepEqual(w.host.pending(), []);
    }
  });

  test('denyPending denies parked, delayed and held calls once each, at once; no allow follows; the host stays open', async () => {
    const w = world({ delay: 500 });
    await w.ready();
    w.host.onControl(hookFrame('parked'));
    w.host.onControl(hookFrame('delayed'));
    w.host.onControl(hookFrame('held'));
    await flush();
    w.calls[1]!.d.resolve(ALLOW);
    await w.settle(10);
    w.host.hold();
    w.calls[2]!.d.resolve(ALLOW);
    await w.settle(600);                       // 'held' is due and held; 'delayed' too
    assert.equal(w.answers().length, 0);
    w.host.denyPending(`stopping ${FAKE_TOKEN}`);
    assert.deepEqual(w.answers().map((f) => [f.response.request_id, decisionOf(f)]),
      [['parked', 'deny'], ['delayed', 'deny'], ['held', 'deny']], 'at once, though held');
    assert.ok(w.answers().every((f) => !String(reasonOf(f)).includes(FAKE_TOKEN)), 'the reason is redacted');
    assert.deepEqual(w.host.pending(), []);
    assert.ok(w.calls.every((r) => r.signal.aborted));
    assert.match(w.logText(), /claude\.stop/);
    w.calls[0]!.d.resolve(ALLOW);
    w.host.release();
    await w.settle(1000);
    assert.equal(w.answers().length, 3, 'nothing more for the denied calls');
    assert.ok(w.answers().every((f) => decisionOf(f) === 'deny'));
    // later callbacks still reach onHook and are answered
    w.host.onControl(hookFrame('later'));
    await flush();
    assert.equal(w.calls.length, 4);
    w.calls[3]!.d.resolve(ALLOW);
    await w.settle(500);
    assert.deepEqual(w.answers().slice(3).map((f) => [f.response.request_id, decisionOf(f)]), [['later', 'allow']]);
  });

  test('a NaN, negative or non-number delay() means no delay and is logged once', async () => {
    const w = world();
    await w.ready();
    let i = 0;
    const bad: unknown[] = [Number.NaN, -5, 'soon'];
    for (const v of bad) {
      w.setDelay(v as number);
      w.host.onControl(hookFrame(`d${i}`));
      await flush();
      w.calls[i]!.d.resolve(ALLOW);
      await w.settle();
      i++;
    }
    assert.deepEqual(w.answers().map((f) => decisionOf(f)), ['allow', 'allow', 'allow']);
    assert.equal(w.logs.filter((l) => /delay\(\)/.test(l.msg)).length, 1);
  });

  // G466(3), 4h's amendment: a model stop never denies the fleet_handoff it asks for.
  test('denyPending(reason, keep): kept calls stay pending and are answered as the gate says; the rest are denied', async () => {
    const w = world({ delay: 0 });
    await w.ready();
    w.host.onControl(hookFrame('read', { tool: 'Read', input: { file_path: '/wt/a' } }));
    w.host.onControl(hookFrame('handoff', { tool: 'mcp__fleet__fleet_handoff', input: { outcome: 'blocked', summary: 's', citations: [] } }));
    w.host.onControl(hookFrame('escalate', { tool: 'mcp__fleet__fleet_escalate', input: { reason: 'r', citations: [] } }));
    await flush();
    const kept = new Set(['mcp__fleet__fleet_handoff', 'mcp__fleet__fleet_escalate']);
    w.host.denyPending('stop now', (c) => kept.has(c.tool));
    assert.deepEqual(w.answers().map((f) => [f.response.request_id, decisionOf(f)]), [['read', 'deny']]);
    assert.deepEqual(w.host.pending().map((c) => c.requestId), ['handoff', 'escalate'], 'the kept calls stay pending');
    assert.equal(w.calls[0]!.signal.aborted, true);
    assert.equal(w.calls[1]!.signal.aborted, false, 'a kept call\'s check goes on');
    assert.equal(w.calls[2]!.signal.aborted, false);
    w.calls[1]!.d.resolve(ALLOW);
    w.calls[2]!.d.resolve(ALLOW);
    await w.settle(10);
    assert.deepEqual(w.answers().map((f) => [f.response.request_id, decisionOf(f)]),
      [['read', 'deny'], ['handoff', 'allow'], ['escalate', 'allow']]);
    assert.deepEqual(w.host.pending(), []);
  });
});
