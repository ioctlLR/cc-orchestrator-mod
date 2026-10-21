// L1 digest: wakes batched into one turn's text (STEP-4-PLAN L1, G65, G67, G87; DESIGN §2, §7).
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Seams, mod/hooks/lib/digest.ts (pure: no `$`, no Node APIs; count bytes with
// `new TextEncoder().encode(s).length`, which the engine types declare, never Buffer, which
// `tsc -p mod` cannot see):
//   export type Wake = { id: number; kind: 'digest'; text: string; roots: number[] };
//                          // poll_wakes' `wakes` items, the digest shape only (G88; F1's DigestWake,
//                          // fleetd/src/wakes/queue.ts). A fast-forward request is not a wake: it
//                          // rides beside them as `ff_requests` (4f's), never reaching this function.
//   export const DIGEST_CAP_BYTES = 8192;
//   export function formatDigestTurn(wakes: readonly Wake[], capBytes?: number /* default DIGEST_CAP_BYTES */):
//     { text: string; delivered: number[]; overflow: number[] } | null
//
// Retyped for G88 by 4e's test-writer (2026-10-20, the "For 4e/4f (F1 review)" bullet): `Wake` lost
// its `kind: 'ff'` variant. The change is type-only, so under tsx nothing here fails at runtime
// before or after digest.ts is retyped (tsx does not type-check); it shows in `tsc -p mod`, where
// mod/hooks/client/wakes.test.ts asserts `Wake` is exactly the digest shape and fails to compile
// until digest.ts drops the variant. The skip of a non-digest item stays as a guard (an item of
// another kind, never sent by F1, is cast in below).
//
// Behaviour:
//   - only `digest` items are rendered; an item of another kind never appears (nor its id, in
//     either list); no digest wakes → null (the caller submits nothing).
//   - each wake is one entry `fleetd: <text>` starting a line, prefixed once; entries in ascending id
//     order (newest last), whatever the input order.
//   - the whole text is at most capBytes UTF-8 bytes. Over the cap, the NEWEST wakes overflow
//     whole (never cut mid-text), so the oldest news goes first, and the text ends with the line
//     `and N more to follow`, N = overflow.length; room for that line is kept inside the cap.
//   - the OLDEST digest wake is always delivered, so one oversized wake never blocks the queue: when
//     its entry (plus the "more" line, if others overflow) does not fit, its text is cut to fit, at a
//     character boundary (never inside a UTF-8 sequence or a surrogate pair), keeping as much of its
//     start as fits. What is cut away is lost (F1 caps a rendered wake at 2 KiB, G65, so this is a
//     safety net, not a path).
//   - `delivered` = ids whose text is in the turn (ascending, always a prefix of the sorted digest
//     ids, never empty when the result is not null): the set 4e acks once the submit resolves (G67).
//     `overflow` = the rest (ascending): not acked, so fleetd resends them and they are delivered on a
//     later turn. (`overflow`, not `deferred`: `deferred` is G66's draft count in $.state.)
//   (Reviewer's ruling, 2026-10-20: newest overflow and "more to follow" replace STEP-4-PLAN L1's
//   "and N more (fleet_unseen)" with the oldest dropped; the plan text is stale on this point.)
// Not pinned: the separator between entries, whether a cut entry carries a marker, caps under 128.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DIGEST_CAP_BYTES, formatDigestTurn, type Wake } from '../../mod/hooks/lib/digest.ts';

const digest = (id: number, text: string): Wake => ({ id, kind: 'digest', text, roots: [id * 10] });
/** An item of a kind F1 never sends in `wakes` (the old ff shape): not a Wake, cast in as a guard. */
const otherKind = (id: number): Wake => ({
  id, kind: 'ff', project: 'proj-ff', target: 'main', head: 'deadbeefcafe', checkout: '/home/a/proj-ff',
}) as unknown as Wake;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const entry = (text: string) => new RegExp(`(^|\\n)fleetd:\\s*${esc(text)}`);
const bytes = (s: string) => new TextEncoder().encode(s).length;
const more = (n: number) => new RegExp(`and ${n} more to follow\\s*$`);

/** The text of the first entry, after its `fleetd:` prefix, up to the end or the "more" line. */
const firstBody = (text: string) =>
  text.replace(/^fleetd:\s*/, '').replace(/\s*and \d+ more to follow\s*$/, '');

/** The cut keeps a character-aligned start of the original: well formed, no U+FFFD, a real prefix. */
function assertCleanCut(text: string, original: string) {
  assert.ok(text.isWellFormed(), 'no lone surrogate');
  assert.ok(!text.includes('�'), 'no replacement character');
  const body = firstBody(text);
  let k = 0;
  while (k < body.length && body[k] === original[k]) k++;
  assert.ok(k > 0, 'some of the oldest wake is kept');
  const rest = body.slice(k);
  assert.ok(rest.length <= 16, `nothing after the kept start but a short marker: ${JSON.stringify(rest.slice(0, 20))}`);
}

test('no digest wakes → null', () => {
  assert.equal(formatDigestTurn([]), null);
  assert.equal(formatDigestTurn([otherKind(1), otherKind(2)]), null);
});

test('one digest wake → one fleetd: entry, delivered, no overflow', () => {
  const out = formatDigestTurn([digest(4, 'spec 12 merged into main')]);
  assert.ok(out);
  assert.match(out.text, entry('spec 12 merged into main'));
  assert.deepEqual(out.delivered, [4]);
  assert.deepEqual(out.overflow, []);
  assert.doesNotMatch(out.text, /more to follow/);
  assert.equal('deferred' in out, false, 'the field is overflow');
});

test('entries are in ascending id order (newest last) whatever the input order', () => {
  const out = formatDigestTurn([digest(7, 'seventh'), digest(3, 'third'), digest(5, 'fifth')]);
  assert.ok(out);
  const at = ['third', 'fifth', 'seventh'].map((t) => out.text.indexOf(t));
  assert.ok(at.every((i) => i >= 0), 'all present');
  assert.ok(at[0]! < at[1]! && at[1]! < at[2]!, `order ${at.join(',')}`);
  assert.deepEqual(out.delivered, [3, 5, 7]);
});

test('an item of another kind is skipped in a mixed batch (guard; F1 sends digests only)', () => {
  const out = formatDigestTurn([otherKind(2), digest(1, 'card 3 integrated'), otherKind(5), digest(6, 'task 40 needs input')]);
  assert.ok(out);
  assert.deepEqual(out.delivered, [1, 6]);
  assert.deepEqual(out.overflow, []);
  assert.doesNotMatch(out.text, /proj-ff|deadbeefcafe/);
});

test('each wake is prefixed fleetd: exactly once, multi-line text included', () => {
  const out = formatDigestTurn([
    digest(1, 'pipeline 8: implement → review'),
    digest(2, 'pipeline 9 failed\nreason: tests did not build\nsee fleet_result 91'),
    digest(3, 'ask 5 waiting: Bash in proj'),
  ]);
  assert.ok(out);
  assert.equal(out.text.match(/fleetd:/g)?.length, 3);
  assert.match(out.text, entry('pipeline 9 failed\nreason: tests did not build\nsee fleet_result 91'));
});

test('the cap is 8 KiB by default; over it the newest wakes overflow whole and are counted', () => {
  assert.equal(DIGEST_CAP_BYTES, 8192);
  const wakes = Array.from({ length: 20 }, (_, i) => digest(i + 1, `wake ${i + 1} ` + 'x'.repeat(990)));
  const out = formatDigestTurn(wakes);
  assert.ok(out);
  assert.ok(bytes(out.text) <= 8192, `bytes ${bytes(out.text)}`);
  assert.ok(out.overflow.length > 0 && out.delivered.length > 0);
  assert.deepEqual([...out.delivered, ...out.overflow].sort((a, b) => a - b), wakes.map((w) => w.id));
  assert.ok(Math.min(...out.overflow) > Math.max(...out.delivered), 'the newest are the ones that overflow');
  assert.match(out.text, more(out.overflow.length));
  for (const id of out.delivered) assert.match(out.text, entry(`wake ${id} ` + 'x'.repeat(990)));
  for (const id of out.overflow) assert.ok(!out.text.includes(`wake ${id} `), `overflow ${id} leaked`);
});

test('the cap counts UTF-8 bytes, not characters', () => {
  // 10 × 500 'é' = 5000 characters but 10000 bytes.
  const out = formatDigestTurn(Array.from({ length: 10 }, (_, i) => digest(i + 1, 'é'.repeat(500))));
  assert.ok(out);
  assert.ok(bytes(out.text) <= 8192, `bytes ${bytes(out.text)}`);
  assert.ok(out.overflow.length >= 1);
  assert.ok(!out.overflow.includes(1), 'the oldest goes first');
});

test('a smaller cap is honoured', () => {
  const wakes = [digest(1, 'a'.repeat(80)), digest(2, 'b'.repeat(80)), digest(3, 'c'.repeat(80))];
  // two entries plus the "more" line fit in 250 bytes with any plain separator; three entries do not.
  const out = formatDigestTurn(wakes, 250);
  assert.ok(out);
  assert.ok(bytes(out.text) <= 250, `bytes ${bytes(out.text)}`);
  assert.deepEqual(out.delivered, [1, 2]);
  assert.deepEqual(out.overflow, [3]);
  assert.match(out.text, /and 1 more to follow\s*$/);
  assert.ok(!out.text.includes('c'.repeat(80)), 'the overflowing wake is not in the text');
});

test('every cap from 150 to 300: within the cap, delivered a prefix, the rest overflow, the "more" line fits', () => {
  // Sizes chosen so the oldest (210 bytes as an entry) is cut at the low caps and whole above ~230,
  // and the later ones
  // (ASCII and multibyte) overflow one by one as the cap grows.
  const wakes = [
    digest(9, 'f'.repeat(30)), digest(2, 'pipeline 2: ' + 'ü'.repeat(95)), digest(5, 'g'.repeat(10)),
    digest(4, 'card 4 → done ' + 'h'.repeat(20)), otherKind(3), digest(7, '✓'.repeat(12)),
  ];
  const ids = [2, 4, 5, 7, 9];
  const oldest = 'pipeline 2: ' + 'ü'.repeat(95);
  const seen = new Set<number>();
  for (let cap = 150; cap <= 300; cap++) {
    const out = formatDigestTurn(wakes, cap);
    assert.ok(out, `cap ${cap}`);
    assert.ok(bytes(out.text) <= cap, `cap ${cap}: bytes ${bytes(out.text)}`);
    assert.ok(out.delivered.length >= 1, `cap ${cap}: the oldest is always delivered`);
    assert.deepEqual(out.delivered, ids.slice(0, out.delivered.length), `cap ${cap}: delivered is a prefix`);
    assert.deepEqual(out.overflow, ids.slice(out.delivered.length), `cap ${cap}: overflow is the rest`);
    if (out.overflow.length > 0) assert.match(out.text, more(out.overflow.length), `cap ${cap}: more line`);
    else assert.doesNotMatch(out.text, /more to follow/, `cap ${cap}: no more line`);
    assert.ok(out.text.isWellFormed() && !out.text.includes('�'), `cap ${cap}: clean cut`);
    assert.ok(out.text.startsWith('fleetd:'), `cap ${cap}: starts with the oldest entry`);
    const later = wakes.filter((w) => w.kind === 'digest' && w.id !== 2);
    for (const w of later) {
      if (out.delivered.includes(w.id)) assert.match(out.text, entry(w.text), `cap ${cap}: ${w.id} whole`);
    }
    if (bytes(`fleetd: ${oldest}\nand 4 more to follow`) <= cap - 16) assert.match(out.text, entry(oldest), `cap ${cap}: oldest whole`);
    seen.add(out.delivered.length);
  }
  assert.ok(seen.has(1) && seen.size >= 3, `the loop crosses several splits: ${[...seen].join(',')}`);
});

test('one oversized wake alone is delivered, cut to fit', () => {
  const big = 'report line ' + 'x'.repeat(3000);
  const out = formatDigestTurn([digest(1, big)], 1000);
  assert.ok(out);
  assert.deepEqual(out.delivered, [1]);
  assert.deepEqual(out.overflow, []);
  assert.ok(bytes(out.text) <= 1000, `bytes ${bytes(out.text)}`);
  assert.ok(bytes(out.text) >= 1000 - 64, `the cut keeps what fits: ${bytes(out.text)}`);
  assert.match(out.text, /^fleetd:\s*report line x/);
  assert.doesNotMatch(out.text, /more to follow/);
  assertCleanCut(out.text, big);
});

test('an oversized oldest wake is cut, leaving room for the "more" line; the rest overflow', () => {
  const big = 'x'.repeat(3000);
  const out = formatDigestTurn([digest(2, 'y'.repeat(3000)), digest(1, big)], 1000);
  assert.ok(out);
  assert.deepEqual(out.delivered, [1]);
  assert.deepEqual(out.overflow, [2]);
  assert.ok(bytes(out.text) <= 1000, `bytes ${bytes(out.text)}`);
  assert.ok(bytes(out.text) >= 1000 - 100, `the cut keeps what fits: ${bytes(out.text)}`);
  assert.match(out.text, /and 1 more to follow\s*$/);
  assert.ok(!out.text.includes('y'), 'the second wake is not in the text');
  assertCleanCut(out.text, big);
});

test('the cut never splits a character: 2-byte, 3-byte and 4-byte (surrogate pair) text', () => {
  for (const ch of ['é', '✓', '😀']) {
    const big = ch.repeat(2000);
    for (let cap = 400; cap < 412; cap++) {
      const out = formatDigestTurn([digest(1, big), digest(2, 'next')], cap);
      assert.ok(out, `${ch} cap ${cap}`);
      assert.deepEqual(out.delivered, [1]);
      assert.deepEqual(out.overflow, [2]);
      assert.ok(bytes(out.text) <= cap, `${ch} cap ${cap}: bytes ${bytes(out.text)}`);
      assertCleanCut(out.text, big);
    }
  }
  // The default cap, with nothing else queued.
  const out = formatDigestTurn([digest(1, '😀'.repeat(5000))]);
  assert.ok(out);
  assert.ok(bytes(out.text) <= DIGEST_CAP_BYTES);
  assertCleanCut(out.text, '😀'.repeat(5000));
});

test('a cap smaller than the prefix plus the "more" line still delivers the oldest wake, cut to nothing', () => {
  const out = formatDigestTurn([digest(2, 'second'), digest(1, 'first')], 5);
  assert.ok(out);
  assert.deepEqual(out.delivered, [1]);
  assert.deepEqual(out.overflow, [2]);
  assert.match(out.text, /^fleetd:/);
  assert.ok(!out.text.includes('first') && !out.text.includes('second'), out.text);
  assert.match(out.text, more(1));
  const alone = formatDigestTurn([digest(1, 'first')], 5);
  assert.ok(alone);
  assert.deepEqual(alone.delivered, [1]);
  assert.deepEqual(alone.overflow, []);
  assert.match(alone.text, /^fleetd:/);
  assert.ok(!alone.text.includes('first'));
});
