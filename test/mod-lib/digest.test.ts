// L1 digest: wakes batched into one turn's text (STEP-4-PLAN L1, G65, G67; DESIGN §2, §7).
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Seams, mod/hooks/lib/digest.ts (pure: no `$`, no Node APIs; count bytes with
// `new TextEncoder().encode(s).length`, which the engine types declare, never Buffer, which
// `tsc -p mod` cannot see; the test itself may use Buffer):
//   export type Wake =                                     // poll_wakes' reply items (STEP-4-PLAN §2.2)
//     | { id: number; kind: 'digest'; text: string; roots: number[] }
//     | { id: number; kind: 'ff'; project: string; target: string; head: string; checkout: string };
//   export const DIGEST_CAP_BYTES = 8192;
//   export function formatDigestTurn(wakes: readonly Wake[], capBytes?: number /* default DIGEST_CAP_BYTES */):
//     { text: string; delivered: number[]; deferred: number[] } | null
//
// Behaviour:
//   - only `digest` wakes are rendered; `ff` wakes are 4f's and never appear (nor their ids, in
//     either list); no digest wakes → null (the caller submits nothing).
//   - each wake is one entry `fleetd: <text>` starting a line, prefixed once; entries in ascending id
//     order (newest last), whatever the input order.
//   - the whole text is at most capBytes UTF-8 bytes. Over the cap, the NEWEST wakes are deferred
//     whole (never cut mid-text), so the oldest news goes first, and the text ends with
//     `and N more to follow`, N = deferred.length.
//   - `delivered` = ids whose text is in the turn (ascending): the set 4e acks once the submit
//     resolves (G67). `deferred` = the rest (ascending): not acked, so fleetd resends them and they
//     are delivered on a later turn.
//   (Reviewer's ruling, 2026-10-20: newest deferred and "more to follow" replace STEP-4-PLAN L1's
//   "and N more (fleet_unseen)" with the oldest dropped; the plan text is stale on this point.)
// Not pinned: the separator between entries, a single wake over the cap (F1 caps a rendered wake
// at 2 KiB, G65).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DIGEST_CAP_BYTES, formatDigestTurn, type Wake } from '../../mod/hooks/lib/digest.ts';

const digest = (id: number, text: string): Wake => ({ id, kind: 'digest', text, roots: [id * 10] });
const ff = (id: number): Wake => ({
  id, kind: 'ff', project: 'proj-ff', target: 'main', head: 'deadbeefcafe', checkout: '/home/a/proj-ff',
});
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const entry = (text: string) => new RegExp(`(^|\\n)fleetd:\\s*${esc(text)}`);
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

test('no digest wakes → null', () => {
  assert.equal(formatDigestTurn([]), null);
  assert.equal(formatDigestTurn([ff(1), ff(2)]), null);
});

test('one digest wake → one fleetd: entry, delivered, nothing deferred', () => {
  const out = formatDigestTurn([digest(4, 'spec 12 merged into main')]);
  assert.ok(out);
  assert.match(out.text, entry('spec 12 merged into main'));
  assert.deepEqual(out.delivered, [4]);
  assert.deepEqual(out.deferred, []);
  assert.doesNotMatch(out.text, /more to follow/);
});

test('entries are in ascending id order (newest last) whatever the input order', () => {
  const out = formatDigestTurn([digest(7, 'seventh'), digest(3, 'third'), digest(5, 'fifth')]);
  assert.ok(out);
  const at = ['third', 'fifth', 'seventh'].map((t) => out.text.indexOf(t));
  assert.ok(at.every((i) => i >= 0), 'all present');
  assert.ok(at[0]! < at[1]! && at[1]! < at[2]!, `order ${at.join(',')}`);
  assert.deepEqual(out.delivered, [3, 5, 7]);
});

test('ff wakes are skipped in a mixed batch', () => {
  const out = formatDigestTurn([ff(2), digest(1, 'card 3 integrated'), ff(5), digest(6, 'task 40 needs input')]);
  assert.ok(out);
  assert.deepEqual(out.delivered, [1, 6]);
  assert.deepEqual(out.deferred, []);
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

test('the cap is 8 KiB by default; over it the newest wakes are deferred whole and counted', () => {
  assert.equal(DIGEST_CAP_BYTES, 8192);
  const wakes = Array.from({ length: 20 }, (_, i) => digest(i + 1, `wake ${i + 1} ` + 'x'.repeat(990)));
  const out = formatDigestTurn(wakes);
  assert.ok(out);
  assert.ok(bytes(out.text) <= 8192, `bytes ${bytes(out.text)}`);
  assert.ok(out.deferred.length > 0 && out.delivered.length > 0);
  assert.deepEqual([...out.delivered, ...out.deferred].sort((a, b) => a - b), wakes.map((w) => w.id));
  assert.ok(Math.min(...out.deferred) > Math.max(...out.delivered), 'the newest are the ones deferred');
  assert.match(out.text, new RegExp(`and ${out.deferred.length} more to follow\\s*$`));
  for (const id of out.delivered) assert.match(out.text, entry(`wake ${id} ` + 'x'.repeat(990)));
  for (const id of out.deferred) assert.ok(!out.text.includes(`wake ${id} `), `deferred ${id} leaked`);
});

test('the cap counts UTF-8 bytes, not characters', () => {
  // 10 × 500 'é' = 5000 characters but 10000 bytes.
  const out = formatDigestTurn(Array.from({ length: 10 }, (_, i) => digest(i + 1, 'é'.repeat(500))));
  assert.ok(out);
  assert.ok(bytes(out.text) <= 8192, `bytes ${bytes(out.text)}`);
  assert.ok(out.deferred.length >= 1);
  assert.ok(!out.deferred.includes(1), 'the oldest goes first');
});

test('a smaller cap is honoured', () => {
  const wakes = [digest(1, 'a'.repeat(80)), digest(2, 'b'.repeat(80)), digest(3, 'c'.repeat(80))];
  // two entries plus the "more" line fit in 250 bytes with any plain separator; three entries do not.
  const out = formatDigestTurn(wakes, 250);
  assert.ok(out);
  assert.ok(bytes(out.text) <= 250, `bytes ${bytes(out.text)}`);
  assert.deepEqual(out.delivered, [1, 2]);
  assert.deepEqual(out.deferred, [3]);
  assert.match(out.text, /and 1 more to follow\s*$/);
  assert.ok(!out.text.includes('c'.repeat(80)), 'the deferred wake is not in the text');
});
