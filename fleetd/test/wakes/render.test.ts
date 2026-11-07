// F1 plain digest renderer (STEP-4-PLAN §3 F1, G65; DESIGN §7). Pure. Step 3's Haiku replaces
// only this file, so the queue depends on nothing but renderDigest's signature.
//
// Seams, src/wakes/render.ts:
//   import type { DigestChange } from '../store/wakes.ts';
//   export const RENDER_CAP_BYTES = 2048;                       // G65 (the mod's own turn cap is 8 KiB, L1)
//   export const DIGEST_STATES: ReadonlySet<TaskState>;        // see below
//   export interface RenderedDigest { text: string; roots: TaskId[]; through: number }
//   export function renderDigest(changes: readonly DigestChange[], capBytes?: number): RenderedDigest | null;
// DigestChange (src/store/wakes.ts, built from task_events; see test/store/wakes.test.ts):
//   { event: number; at: number; task: TaskId; root: TaskId; project: ProjectKey | null;
//     node: string; to: TaskState; reason: string | null }
//
// Pins:
// - Only changes INTO a state of DIGEST_STATES are told: done, failed, dep-failed, cancelled,
//   needs-input, needs-approval, escalated (an outcome or something waiting on a person). Moves into
//   queued, ready, assigned, running are left out (a digest is a model turn in the person's chat;
//   ruling accepted 2026-10-20). None left → null.
// - A '@root' change (the pipeline's root container: the engine closes a pipeline by moving its
//   root to done, or to cancelled) is told as a pipeline line: the root id and the state, and never
//   the text '@root' (DESIGN §9 completion).
// - One line per told change, in input order (the queue passes them in event order). Each line holds
//   the pipeline root id, the node, the new state, and the reason when there is one, the reason
//   last (so a cut line loses reason, never its root or state); a reason's line breaks are
//   flattened, so N told changes make exactly N lines when nothing is cut.
// - roots = the distinct roots of the told changes, ascending (pinned when nothing is cut).
// - The text is at most capBytes UTF-8 bytes (default RENDER_CAP_BYTES). Over the cap the OLDEST
//   lines are kept whole and the newer ones are left for the next wake (G87): one last line holds
//   their count and the word "more" (e.g. "and 4 more to follow"). The first told change is always
//   there, its line cut to fit when it alone is over the cap.
// - through: the event id the digest accounts for, and the queue moves the key's cursor exactly
//   there. Nothing cut → the LAST INPUT change's event (untold changes after the last told one are
//   consumed too). Lines cut → the event of the last told line kept, so every change after it,
//   told or not, comes again in the next wake.
// - The text never starts with `fleetd:`: the mod adds that prefix once per wake (L1).
// Not pinned: the line format and separators, the count line's wording beyond its number and
// "more", roots when lines are cut.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DIGEST_STATES, RENDER_CAP_BYTES, renderDigest } from '../../src/wakes/render.ts';
import type { DigestChange } from '../../src/store/wakes.ts';
import type { TaskState } from '../../src/domain.ts';

let ev = 0;
const change = (root: number, node: string, to: TaskState, reason: string | null = null): DigestChange =>
  ({ event: ++ev, at: 1_700_000_000_000 + ev, task: root + ev, root, project: 'local/afward/scratch', node, to, reason, creator: null });
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const lines = (s: string) => s.split('\n').filter((l) => l.trim() !== '');

test('the told states are exactly the outcomes and the waits', () => {
  assert.equal(RENDER_CAP_BYTES, 2048);
  assert.deepEqual([...DIGEST_STATES].sort(),
    ['cancelled', 'dep-failed', 'done', 'escalated', 'failed', 'needs-approval', 'needs-input']);
});

test('nothing told → null', () => {
  assert.equal(renderDigest([]), null);
  assert.equal(renderDigest([
    change(412, 'implement', 'queued'), change(412, 'implement', 'ready'),
    change(412, 'implement', 'assigned'), change(412, 'implement', 'running'),
  ]), null);
});

test('one line per told change, in order, with root, node, state and reason', () => {
  const out = renderDigest([
    change(412, 'implement', 'running'),
    change(412, 'implement', 'done'),
    change(530, 'review', 'needs-input', 'which test framework?'),
    change(412, 'judge-card', 'failed', 'tests did not build'),
  ]);
  assert.ok(out);
  const ls = lines(out.text);
  assert.equal(ls.length, 3, out.text);
  const want: [number, string, string, string?][] = [
    [412, 'implement', 'done'], [530, 'review', 'needs-input', 'which test framework?'],
    [412, 'judge-card', 'failed', 'tests did not build'],
  ];
  want.forEach(([root, node, state, reason], i) => {
    const l = ls[i]!;
    assert.match(l, new RegExp(`\\b${root}\\b`), `line ${i} root: ${l}`);
    assert.ok(l.includes(node), `line ${i} node: ${l}`);
    assert.ok(l.includes(state), `line ${i} state: ${l}`);
    if (reason) assert.ok(l.includes(reason), `line ${i} reason: ${l}`);
  });
  assert.doesNotMatch(out.text, /running/);
  assert.deepEqual(out.roots, [412, 530]);
  assert.equal(out.through, ev, 'nothing cut: through the last input change');
  assert.doesNotMatch(out.text, /^fleetd:/);
});

test('a reason with line breaks stays on its change\'s line', () => {
  const out = renderDigest([
    change(7, 'spec', 'escalated', 'judge gave up\nsee the defects\r\nand the logs'),
    change(8, 'merge', 'needs-approval'),
  ]);
  assert.ok(out);
  assert.equal(lines(out.text).length, 2, out.text);
  assert.ok(lines(out.text)[0]!.includes('judge gave up'));
});

test('roots are distinct and ascending', () => {
  const out = renderDigest([change(90, 'a', 'done'), change(12, 'b', 'done'), change(90, 'c', 'cancelled'), change(40, 'd', 'dep-failed')]);
  assert.ok(out);
  assert.deepEqual(out.roots, [12, 40, 90]);
});

test('over the cap: the oldest lines kept whole, the rest counted in one last line', () => {
  const changes = Array.from({ length: 40 }, (_, i) => change(1000 + i, `node-${i}`, 'done', 'r'.repeat(80)));
  const out = renderDigest(changes);
  assert.ok(out);
  assert.ok(bytes(out.text) <= RENDER_CAP_BYTES, `bytes ${bytes(out.text)}`);
  const ls = lines(out.text);
  const kept = ls.length - 1;
  assert.ok(kept >= 1 && kept < 40, `kept ${kept}`);
  ls.slice(0, kept).forEach((l, i) => {
    assert.ok(l.includes(`node-${i}`) && l.includes('r'.repeat(80)), `line ${i} is change ${i}, whole: ${l}`);
  });
  const last = ls[kept]!;
  assert.ok(last.includes(String(40 - kept)) && /more/.test(last), `count line: ${last}`);
  assert.ok(!out.text.includes(`node-${kept}`), 'a counted change is not told');
  assert.equal(out.through, changes[kept - 1]!.event, 'through the last kept line');
});

test('the cap counts UTF-8 bytes and is a parameter', () => {
  const changes = Array.from({ length: 10 }, (_, i) => change(i + 1, `n${i}`, 'failed', 'é'.repeat(60)));
  const out = renderDigest(changes, 400);
  assert.ok(out);
  assert.ok(bytes(out.text) <= 400, `bytes ${bytes(out.text)}`);
  assert.ok(lines(out.text)[0]!.includes('n0'));
  assert.match(lines(out.text).at(-1)!, /more/);
});

test('one oversized change is still told, cut to fit', () => {
  const out = renderDigest([change(77, 'implement', 'failed', 'x'.repeat(5000)), change(78, 'review', 'done')]);
  assert.ok(out);
  assert.ok(bytes(out.text) <= RENDER_CAP_BYTES, `bytes ${bytes(out.text)}`);
  const first = lines(out.text)[0]!;
  assert.match(first, /\b77\b/);
  assert.ok(first.includes('failed'));
  assert.equal(lines(out.text).length, 2, 'the cut first line and the count line');
  assert.equal(out.through, ev - 1, 'the second change is left for the next wake');
  assert.equal(Buffer.from(out.text, 'utf8').toString('utf8'), out.text, 'well formed');
});

test('a trailing untold change is consumed when nothing is cut', () => {
  const out = renderDigest([change(5, 'a', 'done'), change(5, 'b', 'running'), change(5, 'b', 'ready')]);
  assert.ok(out);
  assert.equal(out.through, ev);
});

test('a pipeline\'s root container is told as a pipeline line', () => {
  const out = renderDigest([
    change(61, 'implement', 'done'), change(61, '@root', 'done', 'pipeline closed'),
    change(62, '@root', 'cancelled', 'pipeline cancelled'), change(63, '@root', 'running'),
  ]);
  assert.ok(out);
  const ls = lines(out.text);
  assert.equal(ls.length, 3, out.text);
  assert.match(ls[1]!, /\b61\b/);
  assert.ok(ls[1]!.includes('done'));
  assert.match(ls[2]!, /\b62\b/);
  assert.ok(ls[2]!.includes('cancelled'));
  assert.ok(!out.text.includes('@root'), out.text);
  assert.deepEqual(out.roots, [61, 62]);
});
