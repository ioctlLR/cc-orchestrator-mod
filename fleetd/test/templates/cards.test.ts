// Sub-item 3c: the cards[] validator (STEP-3-PLAN §3 3c "checkCards table", §2 3c templates/cards.ts; DESIGN §4
// Templates "Nodes declare named artifacts", §6 Prose and guards; G471, G475, G508). The gate's use of it at the
// handoff is gate-out-artifact.test.ts's; 3h adds checkDelta to the same module (not pinned here).
//
// Seam (src/templates/cards.ts, new). §2 3c's sketch, plus a third argument this file pins (the sketch's two
// arguments cannot say which dir is "the writer's artifact dir" nor the cap):
//
//   export interface CardItem { input: CitationGroup[]; deps?: number[] }
//   export type CardsCheck = { ok: true; items: CardItem[] } | { ok: false; reason: string };
//   export function checkCards(
//     value: unknown,                                         // the parsed cards.json, or undefined when absent
//     validate: (g: CitationGroup[]) => { ok: true } | { ok: false; reason: string },   // the citation validator, bound
//     o: { artifactDir: string; maxCards: number },          // the writer's artifact dir (canonical); policy.max_cards
//   ): CardsCheck;
//
// And src/config/{types,schemas}.ts: `policy.max_cards`, a positive integer, default 20 when absent (G475, G508), so
// every existing fixture loads unchanged.
//
// Rules pinned here:
// C1  parseSpawnItems' shape (templates/artifacts.ts): a list of objects each with `input`; `deps`, when present, a
//     list of integer indices of earlier items (0-based, < the item's own index), duplicates dropped. Plus (3c):
// C2  at least one item; at most o.maxCards (exactly maxCards passes); over it the reason says to split the spec (G475:
//     "more is a sign the spec needs splitting and is denied with that reason").
// C3  each item's input is a citation list: a non-empty array of { header: string, citations: non-empty array of
//     { path: string, … } }. A value of another shape is refused by checkCards itself, before `validate` sees it, so
//     the validator is only ever called with a well-shaped list (it is typed, not defensive).
//     Orchestrator ruling (3c test review, 2026-11-05): the shape is the mod's citation schema exactly
//     (mod/hooks/lib/agent-schemas.ts `citation()`/`groups()`, a copy of src/esa/result-tools.ts): a group is
//     { header: non-empty string, citations } and nothing else; a citation { path: non-empty string, lines?, seconds?,
//     region?, note?: string } and nothing else (no `rev`: fleetd pins, the writer does not); lines and seconds arrays
//     of [number, number] pairs; region four numbers. A card item is { input, deps? } and nothing else. Each refused
//     before the validator.
// C4  each input passes `validate` (header words, files in the tree or the artifact dir, ranges); the validator's
//     reason is kept in checkCards' reason.
// C5  G475: each card's FIRST group cites exactly one file, by an absolute path inside o.artifactDir (by realpath, so
//     a symlink under it pointing out does not count), whole: no lines, seconds or region. Later groups may cite
//     worktree files with ranges.
// C6  The first failure is named: the reason says `item <i>` (0-based, as deps count) for an item's failure, and
//     the validator's own `group <n>` text when the validator refused. Items are checked in order, so a later bad
//     item is never named before an earlier one.
// C7  checkCards never throws, whatever the value (it runs inside the gate's pre-tool check). Its reason is bounded:
//     at most REASON_MAX (2000) characters, whatever the value holds (the validator copies paths into its reasons
//     unbounded, citations.ts; the reason goes back to the worker and into tool_calls). Proposed with the ruling.
// C8  ok: items are returned in order with their deps (deduplicated); an item without deps has none.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CitationGroup } from '../../src/domain.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import { checkCards } from '../../src/templates/cards.ts';
import { loadConfig } from '../../src/config/load.ts';
import { BASIC_CONFIG, loadDeps } from '../helpers/config-tree.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { tmpDir } from '../helpers/tmp.ts';

// ---- the tree: a worktree, the writer's artifact dir, another task's, and outside ---------------------------------
const root = realpathSync(tmpDir('fleetd-cards-'));
const wt = join(root, 'wt');
const art = join(root, 'tasks', '41', 'artifacts');
const otherArt = join(root, 'tasks', '42', 'artifacts');
const outside = join(root, 'outside');
for (const d of [join(wt, 'src'), art, otherArt, outside]) mkdirSync(d, { recursive: true });
writeFileSync(join(wt, 'src/add.mjs'), 'export const add = (a, b) => a + b;\n// two\n// three\n');
writeFileSync(join(art, 'card-0.md'), '# add sub\nbehaviour, acceptance, non-goals\n');
writeFileSync(join(art, 'card-1.md'), '# add mul\nbehaviour, acceptance, non-goals\n');
writeFileSync(join(otherArt, 'card-0.md'), '# someone else\n');
writeFileSync(join(outside, 'card.md'), '# outside\n');
symlinkSync(join(outside, 'card.md'), join(art, 'leak.md'));          // under the dir, pointing out
symlinkSync(outside, join(art, 'out'));                               // a dir link out
const tree = fsTreeView(wt, 'rev1');

const real = createCitationValidator();
interface Spy { calls: CitationGroup[][]; fn: (g: CitationGroup[]) => { ok: true } | { ok: false; reason: string } }
function spy(): Spy {
  const s: Spy = {
    calls: [],
    fn: (g) => {
      s.calls.push(g);
      // C3: the validator is typed; a malformed list reaching it is checkCards' bug.
      assert.ok(Array.isArray(g) && g.length > 0 && g.every((x) => typeof x.header === 'string' && Array.isArray(x.citations)
        && x.citations.length > 0 && x.citations.every((c) => typeof c.path === 'string')), `validate got a malformed list: ${JSON.stringify(g)}`);
      return real.validate(g, { tree, artifactDir: art, headerWords: 40, required: true });
    },
  };
  return s;
}
const O = { artifactDir: art, maxCards: 20 };
const run = (value: unknown, o: Partial<typeof O> = {}, s: Spy = spy()) => checkCards(value, s.fn, { ...O, ...o });

const title = (n: number) => `Card ${n}: one line title`;
const cardGroup = (n: number, path = join(art, `card-${n}.md`), extra: Record<string, unknown> = {}): CitationGroup =>
  ({ header: title(n), citations: [{ path, ...extra }] }) as CitationGroup;
const touches: CitationGroup = { header: 'Files this card touches', citations: [{ path: 'src/add.mjs', lines: [[1, 2]] }] };
const card = (n: number, deps?: unknown, groups: CitationGroup[] = [cardGroup(n), touches]) =>
  (deps === undefined ? { input: groups } : { input: groups, deps });

const refused = (value: unknown, re: RegExp, o: Partial<typeof O> = {}): string => {
  const r = run(value, o);
  assert.equal(r.ok, false, `refused: ${JSON.stringify(value)?.slice(0, 200)}`);
  const reason = (r as { reason: string }).reason;
  assert.equal(typeof reason, 'string');
  assert.ok(reason.length > 0, 'a reason');
  assert.match(reason, re);
  return reason;
};

// ---------------------------------------------------------------------------------------------------------------------

describe('control: a well-formed list passes (C1, C5, C8)', () => {
  it('two cards, the second depending on the first', () => {
    const r = run([card(0), card(1, [0])]);
    assert.equal(r.ok, true, JSON.stringify(r));
    const items = (r as { items: { input: CitationGroup[]; deps?: number[] }[] }).items;
    assert.equal(items.length, 2);
    assert.equal(items[0]!.deps, undefined, 'no deps on an item without them');
    assert.deepEqual(items[1]!.deps, [0]);
    assert.equal(items[1]!.input[0]!.citations[0]!.path, join(art, 'card-1.md'));
  });
  it('a card of one group only (the card file, no worktree file) passes', () =>
    assert.equal(run([card(0, undefined, [cardGroup(0)])]).ok, true));
  it('duplicate deps are dropped (as parseSpawnItems)', () => {
    const r = run([card(0), card(1, [0, 0])]);
    assert.equal(r.ok, true);
    assert.deepEqual((r as { items: { deps?: number[] }[] }).items[1]!.deps, [0]);
  });
  it('the validator is called once per item, with that item\'s input', () => {
    const s = spy();
    const r = run([card(0), card(1, [0])], {}, s);
    assert.equal(r.ok, true);
    assert.equal(s.calls.length, 2);
    assert.equal(s.calls[1]![0]!.header, title(1));
  });
  it('exactly maxCards items pass (C2)', () => assert.equal(run([card(0), card(1)], { maxCards: 2 }).ok, true));
});

describe('the checkCards table (STEP-3-PLAN §3 3c), each a row', () => {
  // not a list
  for (const [label, v] of [['undefined (no file)', undefined], ['null', null], ['an object', { input: [] }], ['a string', 'cards'], ['a number', 3]] as const) {
    it(`not a list: ${label}`, () => void refused(v, /./));
  }
  it('empty', () => void refused([], /./));
  it('over max_cards: the reason says to split the spec', () => {
    const reason = refused([card(0), card(1), card(0)], /split/i, { maxCards: 2 });
    assert.match(reason, /\b2\b/, 'names the cap');
  });
  // an item without input
  it('an item that is not an object', () => void refused([card(0), 'card'], /item 1\b/));
  it('an item without input', () => void refused([card(0), { deps: [0] }], /item 1\b/));
  it('an item that is null', () => void refused([null], /item 0\b/));
  // deps
  for (const [label, deps] of [
    ['its own index', [1]], ['a later index', [2]], ['negative', [-1]], ['not an integer', [0.5]], ['a string', ['0']],
    ['not a list', 0], ['null', null],
  ] as const) {
    it(`deps not earlier indices: ${label}`, () => void refused([card(0), card(1, deps), card(1)], /item 1\b/));
  }
  // an input not a citation list
  for (const [label, input] of [
    ['a string', 'add sub'], ['an empty list', []], ['a group without citations', [{ header: 'x' }]],
    ['a group with an empty citation list', [{ header: 'x', citations: [] }]], ['a header that is not a string', [{ header: 1, citations: [{ path: join(art, 'card-0.md') }] }]],
    ['a citation without a path', [{ header: 'x', citations: [{ lines: [[1, 1]] }] }]], ['a citation that is a string', [{ header: 'x', citations: [join(art, 'card-0.md')] }]],
    ['a group that is null', [null]],
  ] as const) {
    it(`an input not a citation list: ${label} (validate never sees it)`, () => void refused([card(0), { input }], /item 1\b/));
  }
  // the mod's citation schema exactly (ruling)
  const c0 = join(art, 'card-0.md');
  const schemaRows: [string, unknown][] = [
    ['a card item with an unknown key', { input: [cardGroup(1), touches], deps: [0], title: 'x' }],
    ['a group with an unknown key', { input: [{ ...cardGroup(1), note: 'x' }, touches] }],
    ['a citation with an unknown key', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', why: 'x' }] }] }],
    ['a citation carrying rev', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', rev: 'rev1' }] }] }],
    ['an empty header', { input: [cardGroup(1), { header: '', citations: [{ path: 'src/add.mjs' }] }] }],
    ['an empty path', { input: [cardGroup(1), { header: 'Files', citations: [{ path: '' }] }] }],
    ['a note that is not a string', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', note: 5 }] }] }],
    ['lines: 5', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', lines: 5 }] }] }],
    ['lines: [5]', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', lines: [5] }] }] }],
    ['lines: [[1]]', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', lines: [[1]] }] }] }],
    ['lines: [[1, 2, 3]]', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', lines: [[1, 2, 3]] }] }] }],
    ['lines: [["1", 2]]', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', lines: [['1', 2]] }] }] }],
    ['seconds: 5', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', seconds: 5 }] }] }],
    ['seconds: [[0]]', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', seconds: [[0]] }] }] }],
    ['region of three numbers', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', region: [0, 0, 1] }] }] }],
    ['region a string', { input: [cardGroup(1), { header: 'Files', citations: [{ path: 'src/add.mjs', region: 'all' }] }] }],
    ['the card file\'s citation with an unknown key', { input: [{ header: title(1), citations: [{ path: c0, whole: true }] }] }],
  ];
  for (const [label, item] of schemaRows) {
    it(`not the mod's citation schema: ${label} (validate never sees it)`, () => {
      const s = spy();
      const r = run([card(0), item], {}, s);
      assert.equal(r.ok, false, JSON.stringify(item));
      assert.match((r as { reason: string }).reason, /item 1\b/);
      assert.equal(s.calls.length, 1, 'only item 0 reached the validator');
    });
  }
  // a group failing the validator
  it('a group failing the validator: a worktree file not in the tree; the validator\'s reason is kept', () => {
    const bad: CitationGroup = { header: 'Files', citations: [{ path: 'src/missing.mjs' }] };
    const reason = refused([card(0), card(1, undefined, [cardGroup(1), bad])], /item 1\b/);
    assert.match(reason, /group 2/, 'the validator\'s group');
    assert.match(reason, /src\/missing\.mjs/, 'the citation');
  });
  it('a group failing the validator: a line range out of bounds', () =>
    void refused([card(0, undefined, [cardGroup(0), { header: 'Files', citations: [{ path: 'src/add.mjs', lines: [[2, 99]] }] }])], /item 0\b/));
  it('a group failing the validator: a header over the word cap', () =>
    void refused([card(0, undefined, [cardGroup(0), { header: Array.from({ length: 41 }, (_, i) => `w${i}`).join(' '), citations: [{ path: 'src/add.mjs' }] }])], /item 0\b/));
  it('a group failing the validator: a path escaping the worktree', () =>
    void refused([card(0, undefined, [cardGroup(0), { header: 'Files', citations: [{ path: '../outside/card.md' }] }])], /item 0\b/));
  // G475: the card's first group cites one artifact-dir file whole
  const firstGroupRows: [string, CitationGroup][] = [
    ['a worktree file', { header: title(0), citations: [{ path: 'src/add.mjs' }] }],
    ['the card file by lines', cardGroup(0, join(art, 'card-0.md'), { lines: [[1, 1]] })],
    ['the card file with a region', cardGroup(0, join(art, 'card-0.md'), { region: [0, 0, 1, 1] })],
    ['two files', { header: title(0), citations: [{ path: join(art, 'card-0.md') }, { path: join(art, 'card-1.md') }] }],
    ['the card file and a worktree file', { header: title(0), citations: [{ path: join(art, 'card-0.md') }, { path: 'src/add.mjs' }] }],
    ['another task\'s artifact dir', cardGroup(0, join(otherArt, 'card-0.md'))],
    ['a file outside every dir', cardGroup(0, join(outside, 'card.md'))],
    ['a symlink under the dir pointing out', cardGroup(0, join(art, 'leak.md'))],
    ['through a dir symlink out', cardGroup(0, join(art, 'out', 'card.md'))],
    ['`..` out of the dir', cardGroup(0, join(art, '..', '..', '..', 'outside', 'card.md'))],
    ['a sibling dir sharing the prefix', cardGroup(0, `${art}-x/card-0.md`)],
    ['a missing file in the dir', cardGroup(0, join(art, 'card-9.md'))],
  ];
  for (const [label, g] of firstGroupRows) {
    it(`a card whose first group does not cite one artifact-dir file whole: ${label}`, () =>
      void refused([card(0), card(1, [0], [g, touches])], /item 1\b/));
  }
});

describe('the first failure is named (C6)', () => {
  it('two bad items: the earlier is named', () => {
    const reason = refused([card(0), { input: 'x' }, { nope: 1 }], /item 1\b/);
    assert.doesNotMatch(reason, /item 2\b/);
  });
  it('21 otherwise valid items under the default cap of 20 are refused', () =>
    void refused(Array.from({ length: 21 }, (_, i) => card(i % 2)), /split/i));
});

describe('never throws (C7)', () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const odd: unknown[] = [
    [{ input: [{ header: 'x', citations: [{ path: join(art, 'card-0.md') }] }], deps: { length: 1, 0: 0 } }],
    [{ get input(): never { throw new Error('getter'); } }],
    [cyclic], [[[]]], [{ input: [{ header: 'x', citations: [{ path: 7 }] }] }], [Object.create(null)],
    [{ input: [cardGroup(0)], deps: [Number.MAX_SAFE_INTEGER + 2] }],
    new Array(3),
  ];
  for (const [i, v] of odd.entries()) {
    it(`odd value ${i}: refused, no throw`, () => {
      let r: ReturnType<typeof checkCards> | undefined;
      assert.doesNotThrow(() => { r = run(v); });
      assert.equal(r?.ok, false);
    });
  }
});

describe('the reason is bounded (C7)', () => {
  const long = `src/${'x'.repeat(20_000)}.mjs`;
  for (const [label, v] of [
    ['a validator reason quoting a 20k-character path', [card(0, undefined, [cardGroup(0), { header: 'Files', citations: [{ path: long }] }])]],
    ['a 20k-character unknown key', [{ input: [cardGroup(0)], [long]: 1 }]],
  ] as const) {
    it(`${label}: refused, reason at most 2000 characters`, () => {
      const r = run(v);
      assert.equal(r.ok, false);
      assert.ok((r as { reason: string }).reason.length <= 2000, `reason length ${(r as { reason: string }).reason.length}`);
    });
  }
});

describe('policy.max_cards (G475, G508)', () => {
  it('defaults to 20 when absent; the basic fixture loads unchanged', () => {
    const cfg = loadConfig(BASIC_CONFIG, loadDeps());
    assert.deepEqual(cfg.errors, []);
    assert.equal((cfg.policy as unknown as { max_cards?: unknown }).max_cards, 20);
  });
});
