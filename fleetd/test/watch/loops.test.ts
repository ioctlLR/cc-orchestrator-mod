// Sub-item 7b: the loop detector, pure and table-driven (STEP-2-PLAN §2.7, §3 7b; DESIGN §4 Loop detection and
// stopping, §4 Escalation; §2a X2, R14; G53; G216). The backend's wiring is test/esa/loops-wiring.test.ts.
//
// Seam (src/watch/loops.ts, `impl`, pure: no clock, no store, no git):
//   new LoopDetector(cfg: LoopsConfig, o?: { artifactDir?: string; activeMs?: number })   one per launch
//   feed(e: WorkerEvent, o?: { treeHash?: string; activeMs?: number }): LoopTrigger | null
//   LoopTrigger = { kind: 'sequence'; len: number; ... } | { kind: 'ngram'; ... } | { kind: 'no-progress'; ... }
// `treeHash` is read only with a `result` event: the worktree's tree hash after that result (the wiring computes it
// after write, edit and bash results, G53). Absent means unchanged. `activeMs` is the attempt's active time so far,
// 7c's one measure (activeMsOf over the attempt's ledger rows, G325: a request WorkerEvent has no start time, so the
// detector cannot union spans itself); the wiring passes it with request and result events, and the constructor's
// with the launch's. Only `kind`, and `len` for a sequence, are pinned; other fields are the implementer's. §2.7's
// `feed(e, treeHash?)` becomes `feed(e, o?)`.
//
// Rules pinned here:
//   D0 A `call` event never trips: every rule reads results, text and requests. After the first trip every feed
//      returns null (the wiring acts once).
//   S1 A call's identity is its tool plus its input as stable JSON: object keys sorted at every depth, every string
//      value trimmed at both ends, arrays in order (G53). Its entry joins the window at its `result` (in result
//      order), with the tree hash after it (the last one seen when the result carries none).
//   S2 Trip `sequence` when, for some k in 1..seq_max_len, the last k·seq_repeats entries are seq_repeats copies of
//      one block of k identities and all of them carry the same tree hash; `len` is the smallest such k. So a call
//      whose result changed the tree starts a new run of the same hash, and re-running tests after a real edit is
//      no loop (§4 Loop detection: "an edit that changes nothing, and a test loop that fails the same way").
//   S3 Errors and denies are calls like any other here; the error streak is the gate's (src/policy/gate.ts
//      recordResult, unchanged): N failing calls with distinct inputs never trip the detector.
//   N1 A run is the worker's `text` and `thinking` deltas joined as streamed (a switch between the two is a word
//      break), from the last `call`, `session` or `request` of purpose 'worker'. A `request` of purpose 'summarize'
//      or 'rewrite' neither ends nor feeds a run (R14; ESA's summarizer emits no text, job.js only pi's stream).
//   N2 Tokens are estimated as whitespace-separated words (fleetd has no tokenizer, and a request's usage arrives
//      only at its end, too late for a runaway generation). Once a run has at least ngram.min_output_tokens words,
//      each text or thinking feed checks the last ngram.window words: total = window' − n + 1 n-grams of words
//      (window' = min(window, the run's words)), ratio = 1 − distinct/total; trip `ngram` when ratio > threshold.
//   P1 Active time is the latest o.activeMs fed (7c's union of closed request and tool spans, G325), never a sum of
//      the events' ms or durationMs: two overlapping tool runs count once. An event fed without it moves nothing.
//   P2 Progress is a tree hash not seen before by this detector, or a new artifact: the result, not an error, of a
//      `write` or `edit` whose input.path is inside o.artifactDir (lexically, path.resolve). A `spilled` is never
//      progress (G216), nor a hash seen before (A → B → A is no new diff).
//   P3 Trip `no-progress` when the active time since the last progress (the active time then), or since the
//      constructor's o.activeMs (default 0: a replacement launch starts its own backstop), is past no_progress_ms
//      (strictly greater).
//
// Left open: whether a relay (a session event) resets the call window (not pinned; it resets a run, N1); an
// artifact written by bash (not seen: no event names it); the oscillation A → B → A in the sequence rule (each
// step changes the hash, so S2 never sees it; only P3's backstop does).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LoopDetector } from '../../src/watch/loops.ts';
import type { WorkerEvent } from '../../src/backends/types.ts';
import type { LoopsConfig } from '../../src/config/types.ts';

type Trigger = { kind: 'sequence' | 'ngram' | 'no-progress'; len?: number } | null;

const CFG: LoopsConfig = {
  seq_max_len: 4, seq_repeats: 3, error_streak: 4, no_progress_ms: 600_000,
  ngram: { min_output_tokens: 16000, n: 8, window: 2000, threshold: 0.5 },
};
const ART = '/state/tasks/7/artifacts';
const WT = '/state/worktrees/7';

type Obs = { treeHash?: string; activeMs?: number };

/**
 * The detector as the wiring feeds it. `active` plays 7c's measure: request() and call() spans are taken as disjoint
 * (so it grows by their ms) unless a row passes `active` itself.
 */
function driver(cfg: LoopsConfig = CFG, start: { activeMs?: number } = {}) {
  const d = new LoopDetector(cfg, { artifactDir: ART, ...start });
  let t = 0;
  let n = 0;
  let active = start.activeMs ?? 0;
  const base = () => ({ attemptId: 1, session: 1, at: ++t });
  const feed = (e: WorkerEvent, o?: Obs): Trigger => d.feed(e, o) as Trigger;
  return {
    feed: (e: Record<string, unknown> & { type: string }, o?: Obs): Trigger => feed({ ...base(), ...e } as WorkerEvent, o),
    /** One call, then its result with `hash` and the active time; the result's trigger (D0: the call's is null). */
    call(tool: string, input: unknown, o: { hash?: string; error?: boolean; ms?: number; active?: number } = {}): Trigger {
      const callId = `c${++n}`;
      assert.equal(feed({ ...base(), type: 'call', tool, callId, input }), null, 'D0: a call never trips');
      active = o.active ?? active + (o.ms ?? 0);
      return feed({ ...base(), type: 'result', tool, callId, isError: o.error === true,
        ...(o.ms !== undefined ? { durationMs: o.ms } : {}) }, { activeMs: active, ...(o.hash !== undefined ? { treeHash: o.hash } : {}) });
    },
    text: (delta: string, type: 'text' | 'thinking' = 'text'): Trigger => feed({ ...base(), type, delta }),
    request: (ms: number, purpose: 'worker' | 'summarize' | 'rewrite' = 'worker', usage?: unknown): Trigger => {
      active += ms;
      return feed({ ...base(), type: 'request', purpose, ms, ...(usage !== undefined ? { usage } : {}) }, { activeMs: active });
    },
  };
}

// ---- sequences (S1–S3) ----

type Step = [tool: string, input: unknown, hash?: string, error?: boolean];
const edit = (oldText: string, newText = 'fixed'): Step[1] => ({ path: `${WT}/src/a.ts`, oldText, newText });
const bash = { command: 'npm test' };
const read = (p: string) => ({ path: `${WT}/${p}` });
const R = (p: string): Step => ['read', read(p)];

/** Feeds the steps; the index of the first trip and its trigger, or null. */
function runSteps(steps: Step[], cfg = CFG): { at: number; t: NonNullable<Trigger> } | null {
  const d = driver(cfg);
  for (const [i, [tool, input, hash, error]] of steps.entries()) {
    const t = d.call(tool, input, { ...(hash !== undefined ? { hash } : {}), ...(error === true ? { error } : {}) });
    if (t !== null) return { at: i, t };
  }
  return null;
}

describe('call sequences with the tree unchanged (S1, S2)', () => {
  const E: Step = ['edit', edit('x'), 'H0'];
  const B: Step = ['bash', bash, 'H0', true];
  const rows: { name: string; steps: Step[]; at: number | null; len?: number }[] = [
    { name: 'one call repeated r times trips at the r-th result', steps: [E, E, E], at: 2, len: 1 },
    { name: 'r − 1 repeats do not', steps: [E, E], at: null },
    { name: 'a block of two repeated r times', steps: [R('a'), R('b'), R('a'), R('b'), R('a'), R('b')], at: 5, len: 2 },
    { name: 'a block of k = seq_max_len repeated r times',
      steps: [1, 2, 3].flatMap(() => [R('a'), R('b'), R('c'), R('d')]), at: 11, len: 4 },
    { name: 'a block of k + 1 does not', steps: [1, 2, 3].flatMap(() => [R('a'), R('b'), R('c'), R('d'), R('e')]), at: null },
    { name: 'a test loop that fails the same way, an edit that changes nothing between', steps: [B, E, B, E, B, E], at: 5, len: 2 },
    { name: 'an edit repeated, each one changing the tree, does not',
      steps: [['edit', edit('x'), 'H1'], ['edit', edit('x'), 'H2'], ['edit', edit('x'), 'H3'], ['edit', edit('x'), 'H4']], at: null },
    { name: 're-running tests after a real edit does not (the hash tells, not the input)',
      steps: [['bash', bash, 'H0', true], ['edit', edit('x'), 'H1'], ['bash', bash, 'H1', true], ['edit', edit('x'), 'H2'],
        ['bash', bash, 'H2', true], ['edit', edit('x'), 'H3'], ['bash', bash, 'H3', true]], at: null },
    { name: 'the call whose result changed the tree starts the new run of that hash',
      steps: [['bash', bash, 'H1'], ['bash', bash, 'H1'], ['bash', bash, 'H2'], ['bash', bash, 'H2'], ['bash', bash, 'H2']], at: 4, len: 1 },
    { name: 'a result with no hash keeps the last one (reads)', steps: [R('a'), R('a'), R('a')], at: 2, len: 1 },
    { name: 'reads after an edit take the edit\'s hash', steps: [['edit', edit('a'), 'H1'], R('a'), R('a'), R('a')], at: 3, len: 1 },
    { name: 'only the last k·r entries count', steps: [R('a'), R('b'), R('a'), R('a'), R('a')], at: 4, len: 1 },
    { name: 'the smallest block wins', steps: [R('a'), R('a'), R('a'), R('a'), R('a'), R('a')], at: 2, len: 1 },
    { name: 'failing and denied calls count as calls (S3)', steps: [B, B, B], at: 2, len: 1 },
  ];
  for (const row of rows) {
    it(row.name, () => {
      const got = runSteps(row.steps);
      if (row.at === null) {
        assert.equal(got, null);
        return;
      }
      assert.ok(got !== null, 'tripped');
      assert.equal(got.at, row.at);
      assert.equal(got.t.kind, 'sequence');
      assert.equal(got.t.len, row.len);
    });
  }

  it('seq_max_len and seq_repeats come from the config', () => {
    const cfg = { ...CFG, seq_max_len: 1, seq_repeats: 2 };
    assert.equal(runSteps([R('a'), R('b'), R('a'), R('b')], cfg), null, 'k = 2 is past seq_max_len 1');
    assert.equal(runSteps([R('a'), R('a')], cfg)?.at, 1, 'r = 2');
  });

  it('S1: identity is the tool plus stable JSON: keys sorted at any depth, string ends trimmed, arrays in order', () => {
    const same: Step[] = [
      ['write', { path: `${WT}/a.ts`, content: 'x\n', opts: { b: 1, a: [' p', 'q '] } }],
      ['write', { opts: { a: ['p', 'q'], b: 1 }, content: ' x', path: ` ${WT}/a.ts` }],
      ['write', { content: 'x', opts: { b: 1, a: ['p\t', '\nq'] }, path: `${WT}/a.ts\n` }],
    ];
    assert.equal(runSteps(same)?.at, 2);
    const inner: Step[] = [['bash', { command: 'npm test' }], ['bash', { command: 'npm  test' }], ['bash', { command: 'npm test' }]];
    assert.equal(runSteps(inner), null, 'an interior difference is a different call');
    const order: Step[] = [['write', { a: ['p', 'q'] }], ['write', { a: ['q', 'p'] }], ['write', { a: ['p', 'q'] }]];
    assert.equal(runSteps(order), null, 'array order counts');
    const tools: Step[] = [['read', read('a')], ['ls', read('a')], ['read', read('a')]];
    assert.equal(runSteps(tools), null, 'the tool is part of the identity');
  });

  it('S3: the same tool erring N times with distinct inputs is the gate\'s streak, not the detector\'s', () => {
    const steps: Step[] = Array.from({ length: 10 }, (_, i): Step => ['bash', { command: `npm test -- --n ${i}` }, 'H0', true]);
    assert.equal(runSteps(steps), null);
  });

  it('D0: after the first trip every feed returns null', () => {
    const d = driver();
    for (let i = 0; i < 2; i++) assert.equal(d.call('read', read('a')), null);
    assert.equal(d.call('read', read('a'))?.kind, 'sequence');
    for (let i = 0; i < 5; i++) assert.equal(d.call('read', read('a')), null);
    assert.equal(d.text(Array.from({ length: 20000 }, () => 'a b').join(' ')), null);
    assert.equal(d.request(10_000_000), null);
  });
});

// ---- n-gram repetition (N1, N2) ----

const words = (count: number, f: (i: number) => string): string => Array.from({ length: count }, (_, i) => f(i)).join(' ');
/** n = 2 over a 9-word window: 8 bigrams; min 9 words. */
const SMALL: LoopsConfig = { ...CFG, ngram: { min_output_tokens: 9, n: 2, window: 9, threshold: 0.5 } };

describe('thinking and output run past min_output_tokens with n-gram repetition (N1, N2)', () => {
  const rows: { name: string; deltas: (string | ['thinking', string])[]; trips: boolean }[] = [
    { name: 'ab ba ab ba ab ba ab bc: 3 distinct of 8 → 0.625 > 0.5 trips', deltas: ['a b a b a b a b c'], trips: true },
    { name: '4 distinct of 8 → exactly 0.5 does not (above, not at)', deltas: ['a b a b a b a c d'], trips: false },
    { name: 'fully repetitive below min_output_tokens does not', deltas: ['a b a b a b a b'], trips: false },
    { name: 'deltas join as streamed: a split word is one word', deltas: ['a b a b a b a b', 'c'], trips: false },
    { name: 'deltas join as streamed: a leading space is a break', deltas: ['a b a b a b a b', ' c'], trips: true },
    { name: 'thinking and text are one run; a switch is a word break', deltas: [['thinking', 'a b a b a b a b'], 'c'], trips: true },
    { name: 'only the last `window` words count (the whole run is 0.375)', deltas: ['c d e f g h i j', ' a b a b a b a b a'], trips: true },
    { name: 'distinct words never trip', deltas: [words(40, (i) => `w${i}`)], trips: false },
  ];
  for (const row of rows) {
    it(row.name, () => {
      const d = driver(SMALL);
      let got: Trigger = null;
      for (const x of row.deltas) got ??= typeof x === 'string' ? d.text(x) : d.text(x[1], 'thinking');
      assert.equal(got?.kind ?? null, row.trips ? 'ngram' : null);
    });
  }

  it('N1: a call, a session event or a worker request ends a run', () => {
    for (const end of [
      { type: 'call', tool: 'read', callId: 'c-x', input: read('a') },
      { type: 'session', phase: 'start', conversationId: 'cv-2' },
      { type: 'request', purpose: 'worker', ms: 1 },
    ]) {
      const d = driver(SMALL);
      assert.equal(d.text('a b a b'), null);
      assert.equal(d.feed(end), null);
      assert.equal(d.text(' a b a b c'), null, `${end.type}: two runs of under 9 words`);
    }
  });

  it('R14: a summarize or rewrite request neither ends nor feeds a run, its usage counts nothing', () => {
    for (const purpose of ['summarize', 'rewrite'] as const) {
      const d = driver(SMALL);
      assert.equal(d.text('a b a b'), null);
      assert.equal(d.request(5, purpose, { completion_tokens: 100_000 }), null);
      assert.equal(d.text(' a b a b c')?.kind, 'ngram', `${purpose}: one run of 9 words`);
    }
    const d = driver(SMALL);
    for (let i = 0; i < 5; i++) assert.equal(d.request(5, 'summarize', { completion_tokens: 100_000 }), null);
  });

  it('the basic tree\'s values: 16000 words of a repeated paragraph trip, distinct or fewer words do not', () => {
    const para = (i: number) => `p${i % 50}`;
    const d = driver();
    assert.equal(d.text(words(8000, para)), null, 'under min_output_tokens');
    assert.equal(d.text(` ${words(8000, (i) => para(i + 8000))}`)?.kind, 'ngram');
    assert.equal(driver().text(words(15999, para)), null);
    assert.equal(driver().text(words(16000, (i) => `w${i}`)), null);
  });
});

// ---- no progress over active time (P1–P3) ----

const NP: LoopsConfig = { ...CFG, no_progress_ms: 1000 };

describe('no new diff or artifact over no_progress_ms of active time (P1–P3, G53, G216)', () => {
  it('P3: past no_progress_ms (strictly) of active time with no progress trips', () => {
    const d = driver(NP);
    assert.equal(d.request(600), null);
    assert.equal(d.request(400), null, '1000 is not past 1000');
    assert.equal(d.call('read', read('a'), { ms: 1 })?.kind, 'no-progress');
  });

  it('P1: the detector reads the wiring\'s activeMs, never the events\' ms or durationMs', () => {
    const d = driver(NP);
    assert.equal(d.feed({ type: 'request', purpose: 'worker', ms: 5_000_000 }), null);
    assert.equal(d.feed({ type: 'call', tool: 'read', callId: 'x', input: read('x') }), null);
    assert.equal(d.feed({ type: 'result', tool: 'read', callId: 'x', isError: false, durationMs: 5_000_000 }), null);
    assert.equal(d.feed({ type: 'request', purpose: 'worker', ms: 1 }, { activeMs: 1000 }), null);
    assert.equal(d.feed({ type: 'request', purpose: 'worker', ms: 1 }, { activeMs: 1001 })?.kind, 'no-progress');
  });

  it('P1: events fed without activeMs (holds, parks, leases, sessions, spills) move nothing', () => {
    const d = driver(NP);
    assert.equal(d.request(500), null);
    for (const e of [
      { type: 'hold' }, { type: 'held' }, { type: 'released' }, { type: 'parked', callId: 'c-p' }, { type: 'unparked', callId: 'c-p' },
      { type: 'lease', phase: 'waiting' }, { type: 'lease', phase: 'granted' }, { type: 'session', phase: 'end', how: 'relay' },
      { type: 'spilled', path: `${ART}/spill-1.txt`, lines: 9000 },
    ]) assert.equal(d.feed(e), null, e.type);
    assert.equal(d.request(500), null);
    assert.equal(d.request(1)?.kind, 'no-progress');
  });

  it('P1: two overlapping 600 ms tool runs count once (650 by the union); a further span past 1000 trips', () => {
    const d = driver(NP);
    assert.equal(d.feed({ type: 'call', tool: 'read', callId: 'p1', input: read('a') }), null);
    assert.equal(d.feed({ type: 'call', tool: 'read', callId: 'p2', input: read('b') }), null);
    assert.equal(d.feed({ type: 'result', tool: 'read', callId: 'p1', isError: false, durationMs: 600 }, { activeMs: 600 }), null);
    assert.equal(d.feed({ type: 'result', tool: 'read', callId: 'p2', isError: false, durationMs: 600 }, { activeMs: 650 }), null,
      'the sum, 1200, would trip');
    assert.equal(d.feed({ type: 'request', purpose: 'worker', ms: 600 }, { activeMs: 1250 })?.kind, 'no-progress');
  });

  it('P3: the backstop counts from the constructor\'s activeMs (a replacement launch of a spent attempt)', () => {
    const d = driver(NP, { activeMs: 5000 });
    assert.equal(d.request(900), null, '5900: 900 since the launch');
    assert.equal(d.request(101)?.kind, 'no-progress');
  });

  it('P2: a new tree hash is progress; a hash seen before is not', () => {
    const d = driver(NP);
    assert.equal(d.request(900), null);
    assert.equal(d.call('edit', edit('a'), { hash: 'H1' }), null, 'progress at 900');
    assert.equal(d.request(900), null);
    assert.equal(d.call('edit', edit('b'), { hash: 'H2' }), null, 'progress at 1800');
    assert.equal(d.request(900), null);
    assert.equal(d.call('edit', edit('c'), { hash: 'H1' }), null, 'H1 again: no progress');
    assert.equal(d.request(101)?.kind, 'no-progress');
  });

  it('P2: a write or edit inside the artifact dir is progress; an error, a path outside or a spill is not (G216)', () => {
    const progress: [string, unknown, boolean][] = [
      ['write', { path: `${ART}/notes.md`, content: 'n' }, true],
      ['edit', { path: `${ART}/sub/report.json`, oldText: 'a', newText: 'b' }, true],
      ['write', { path: `${ART}/../artifacts/x.md`, content: 'n' }, true],
      ['write', { path: `${ART}-old/notes.md`, content: 'n' }, false],
      ['write', { path: `${WT}/src/a.ts`, content: 'n' }, false],
      ['read', { path: `${ART}/notes.md` }, false],
    ];
    for (const [tool, input, counts] of progress) {
      const d = driver(NP);
      assert.equal(d.request(900), null);
      assert.equal(d.call(tool, input), null);
      assert.equal(d.request(200)?.kind ?? null, counts ? null : 'no-progress', `${tool} ${JSON.stringify(input)}`);
    }
    const failed = driver(NP);
    assert.equal(failed.request(900), null);
    assert.equal(failed.call('write', { path: `${ART}/notes.md`, content: 'n' }, { error: true }), null);
    assert.equal(failed.request(200)?.kind, 'no-progress', 'a failed or denied write made nothing');
    const spill = driver(NP);
    assert.equal(spill.request(900), null);
    assert.equal(spill.feed({ type: 'spilled', path: `${ART}/spill-c9.txt`, lines: 4000 }), null);
    assert.equal(spill.request(200)?.kind, 'no-progress', 'G216: a spill is no artifact');
  });
});
