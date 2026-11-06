// SeenRepo: what `unseen` returns and the per-account seen cursor (STEP-4-PLAN.md §3 F2, §2.2
// `unseen`; DESIGN §10 fleet_unseen, §9 Issues, §3 Parcels; review rulings 2026-10-20: cap 100,
// newest wait per issue, `title`). The socket handler over it is pinned in test/socket/unseen.test.ts.
//
// Seams the implementer provides:
//
//   // src/store/schema.sql.ts: SCHEMA_V4. migrate.ts indexes STEPS by position, so F1's
//   // implementer lands SCHEMA_V3 (wakes) first; F2 then appends SCHEMA_V4 and sets
//   // SCHEMA_VERSION = 4 (this file checks >= 4; test/store/schema.test.ts is updated then).
//   CREATE TABLE seen_cursors (
//     account TEXT PRIMARY KEY,
//     issue_event INTEGER NOT NULL DEFAULT 0,   -- issue_events cursor: the last id returned
//     parcel INTEGER NOT NULL DEFAULT 0,        -- parcels cursor: last id returned
//     updated_at INTEGER
//   );
//
//   // src/store/seen.ts
//   import type { AccountName, TaskId } from '../domain.ts';
//   import type { Store } from './store.ts';
//   export const UNSEEN_EVENT_KINDS: readonly ['completion', 'wait'];
//   //   Producers (the step-2 close, the scheduler's wait messages) import these names to raise
//   //   their issue events; they never retype 'completion' / 'wait'.
//   export const UNSEEN_MAX = 100;
//   export type UnseenKind = 'completion' | 'wait' | 'parcel';
//   export interface UnseenItem {
//     id: number; kind: UnseenKind; at: number; title: string; text: string;
//     root?: TaskId;     // event on a pipeline's issue: the issue's root; absent otherwise
//     parcel?: number;   // parcel only: the parcel id (same as id)
//   }
//   export interface UnseenPage { items: UnseenItem[]; more: boolean }
//   export class SeenRepo {
//     constructor(store: Store);
//     peek(account: AccountName): UnseenPage;   // read only; the cursor does not move
//     take(account: AccountName): UnseenPage;   // the same page, then the cursor moves, one store.tx
//   }
//   Not wired into Store (no `store.seen`): tests build `new SeenRepo(store)`.
//
// Pins:
// - Sources. Events: issue_events rows past the cursor whose `kind` (the EVENT's kind, not
//   issues.kind) is in UNSEEN_EVENT_KINDS, on issues whose `account` is the account; every other
//   kind is excluded, 'parcel' included. Parcels: parcels rows past the cursor whose `recipient`
//   is the account (never ones it sent).
// - Newest wait per issue, decided over ALL the account's unseen rows (not per page): of an
//   issue's unseen waits only the highest id is ever returned. The cursor is the last id
//   returned; an older wait below it is passed, one above it stays suppressed until a later
//   pull. Completions all show.
// - Page (the cap): each source is a queue in id order of its rows after the newest-wait filter
//   (dropped waits are never items and never count toward UNSEEN_MAX); the page takes the head with the earlier
//   `at` (either on a tie) until UNSEEN_MAX items or both queues are empty. So each source's
//   returned rows are a prefix of it in id order, and its cursor moves to the last id returned:
//   nothing is skipped, even a later id with an earlier `at`. `more` is true when anything is
//   left. Within a page items are sorted by ascending `at` (equal times: order not pinned).
// - Item fields. Event: { id: issue_events.id, kind, at, title: the issue's title (as now),
//   text: event text verbatim, root } (no `root` key for a standalone issue; no `parcel` key).
//   Parcel: { id, kind: 'parcel', at: created_at, title: `Parcel from ${sender}`,
//   text: `A parcel arrived from ${sender}.`, parcel: id } (no `root`); the note and the items
//   never appear (DESIGN §3).
// - `parcels` and `issue_events` are append-only (ids are not AUTOINCREMENT, so a deleted highest
//   row's id could be reused and fall below a cursor); nothing deletes from them.
// - Cursor: per account, 0 when no row (a fresh account sees everything); by id, not time; issue
//   state does not matter. One account's take never moves another's.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { SeenRepo, UNSEEN_EVENT_KINDS, UNSEEN_MAX, type UnseenItem } from '../../src/store/seen.ts';
import { SCHEMA_VERSION } from '../../src/store/migrate.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline } from '../helpers/store.ts';

let clock: FakeClock;
let store: Store;
let seen: SeenRepo;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
  seen = new SeenRepo(store);
});
afterEach(() => store.close());

/** Raise an event on `account`'s issue for `root` (or a standalone key); returns its issue_events id. */
function event(account: string, kind: string, text: string, where: { root: TaskId } | { key: string }, title = `${kind} title`): number {
  clock.advance(10);
  store.issues.raise({
    account, kind, title, text,
    ...('root' in where ? { root: where.root } : { standalone_key: where.key }),
  });
  return (store.db.prepare('SELECT max(id) AS id FROM issue_events').get() as { id: number }).id;
}

function parcel(sender: string, recipient: string, note = 'NOTE-SECRET'): number {
  clock.advance(10);
  return store.parcels.create({
    sender, recipient, note,
    items: [{ kind: 'text', value: 'ITEM-SECRET' }, { kind: 'link', value: 'https://example.com/LINK-SECRET' }],
  });
}

const kinds = (items: UnseenItem[]): string[] => items.map((i) => `${i.kind}:${i.id}`);
// The old take, now peek then mark (reading marks nothing seen since 2026-11-06; mark does).
const take = (account: string) => { const p = seen.peek(account); if (p.items.length > 0) seen.mark(account, p.items); return p; };
const takeKinds = (account: string): string[] => kinds(take(account).items);

describe('seen cursor schema', () => {
  it('is schema version 4 or later, with the seen_cursors table', () => {
    assert.ok(SCHEMA_VERSION >= 4, `SCHEMA_VERSION ${SCHEMA_VERSION}`);
    const cols = (store.db.prepare('PRAGMA table_info(seen_cursors)').all() as { name: string }[]).map((c) => c.name);
    for (const c of ['account', 'issue_event', 'parcel']) assert.ok(cols.includes(c), `seen_cursors.${c} in ${cols.join(',')}`);
  });

  it('UNSEEN_EVENT_KINDS is completion and wait; UNSEEN_MAX is 100', () => {
    assert.deepEqual([...UNSEEN_EVENT_KINDS].sort(), ['completion', 'wait']);
    assert.equal(UNSEEN_MAX, 100);
  });
});

describe('SeenRepo', () => {
  it('a fresh store has nothing unseen', () => {
    assert.deepEqual(seen.peek('owner'), { items: [], more: false });
    assert.deepEqual(take('owner'), { items: [], more: false });
  });

  it('returns completions, waits and incoming parcels with their fields, oldest first', () => {
    const root = seedPipeline(store, { account: 'owner' });
    const w = event('owner', 'wait', 'resumes by 14:05', { root }, 'Build the album page');
    const p = parcel('second', 'owner');
    const c = event('owner', 'completion', 'done', { root }, 'Album page');
    assert.deepEqual(seen.peek('owner'), {
      more: false,
      items: [
        // The issue's title, set by the raise that created it (G415).
        { id: w, kind: 'wait', at: T0 + 10, title: 'Build the album page', text: 'resumes by 14:05', root },
        { id: p, kind: 'parcel', at: T0 + 20, title: 'Parcel from second', text: 'A parcel arrived from second.', parcel: p },
        { id: c, kind: 'completion', at: T0 + 30, title: 'Build the album page', text: 'done', root },
      ],
    });
  });

  it('a parcel never carries its note or items', () => {
    parcel('second', 'owner', 'NOTE-SECRET please review');
    const json = JSON.stringify(seen.peek('owner'));
    for (const secret of ['NOTE-SECRET', 'ITEM-SECRET', 'LINK-SECRET']) assert.ok(!json.includes(secret), json);
  });

  it('other event kinds never appear, the parcel arrival event included', () => {
    const root = seedPipeline(store, { account: 'owner' });
    for (const k of ['approval', 'merge-approval', 'question', 'escalation', 'ask']) event('owner', k, k, { root });
    event('owner', 'router_key', 'key missing', { key: 'router-key' });
    event('owner', 'parcel', 'a parcel from second', { key: 'parcel:1' });
    assert.deepEqual(seen.peek('owner'), { items: [], more: false });
  });

  it("the other account's items never appear, nor a parcel the account sent", () => {
    const mine = seedPipeline(store, { account: 'owner' });
    const theirs = seedPipeline(store, { account: 'second' });
    const c2 = event('second', 'completion', 'theirs done', { root: theirs });
    const w2 = event('second', 'wait', 'theirs waits', { root: theirs });
    const sent = parcel('owner', 'second');
    const c1 = event('owner', 'completion', 'mine done', { root: mine });
    assert.deepEqual(kinds(seen.peek('owner').items), [`completion:${c1}`]);
    assert.deepEqual(kinds(seen.peek('second').items), [`completion:${c2}`, `wait:${w2}`, `parcel:${sent}`]);
  });

  it('a standalone issue event has no root key', () => {
    const w = event('owner', 'wait', 'held', { key: 'gpu' }, 'GPU');
    assert.deepEqual(seen.peek('owner').items, [{ id: w, kind: 'wait', at: T0 + 10, title: 'GPU', text: 'held' }]);
  });

  it('only the newest unseen wait per issue; the older ones are passed for good', () => {
    const a = seedPipeline(store, { account: 'owner' });
    const b = seedPipeline(store, { account: 'owner' });
    event('owner', 'wait', 'a by 14:05', { root: a });
    const ca = event('owner', 'completion', 'a step done', { root: a });
    const wb = event('owner', 'wait', 'b by 14:10', { root: b });
    const wa = event('owner', 'wait', 'a by 14:20', { root: a });
    assert.deepEqual(takeKinds('owner'), [`completion:${ca}`, `wait:${wb}`, `wait:${wa}`]);
    assert.deepEqual(take('owner'), { items: [], more: false });
    const wa2 = event('owner', 'wait', 'a by 14:30', { root: a });
    assert.deepEqual(takeKinds('owner'), [`wait:${wa2}`]);
  });

  it('take moves the cursor; peek does not; only later rows come back', () => {
    const root = seedPipeline(store, { account: 'owner' });
    const c1 = event('owner', 'completion', 'one', { root });
    const p1 = parcel('second', 'owner');
    assert.deepEqual(kinds(seen.peek('owner').items), [`completion:${c1}`, `parcel:${p1}`]);
    assert.deepEqual(kinds(seen.peek('owner').items), [`completion:${c1}`, `parcel:${p1}`], 'peek again: unchanged');
    assert.deepEqual(takeKinds('owner'), [`completion:${c1}`, `parcel:${p1}`]);
    assert.deepEqual(take('owner'), { items: [], more: false });
    const p2 = parcel('second', 'owner');
    const w2 = event('owner', 'wait', 'two', { root });
    assert.deepEqual(takeKinds('owner'), [`parcel:${p2}`, `wait:${w2}`]);
  });

  it("one account's take leaves the other's cursor alone", () => {
    const a = seedPipeline(store, { account: 'owner' });
    const b = seedPipeline(store, { account: 'second' });
    event('owner', 'completion', 'a', { root: a });
    const cb = event('second', 'completion', 'b', { root: b });
    const pb = parcel('owner', 'second');
    assert.equal(take('owner').items.length, 1);
    assert.deepEqual(takeKinds('second'), [`completion:${cb}`, `parcel:${pb}`]);
  });

  it('the cursor is by id, not time: a row added later with an earlier at still shows', () => {
    const root = seedPipeline(store, { account: 'owner' });
    event('owner', 'completion', 'first', { root }, 'T');
    take('owner');
    const issue = store.issues.open('owner')[0]!.id;
    const late = Number(store.db.prepare(
      "INSERT INTO issue_events (issue, at, kind, text) VALUES (?, ?, 'wait', 'late')",
    ).run(issue, T0 - 5_000).lastInsertRowid);
    assert.deepEqual(take('owner').items, [{ id: late, kind: 'wait', at: T0 - 5_000, title: 'T', text: 'late', root }]);
  });

  it("a resolved issue's completion still shows until seen", () => {
    const root = seedPipeline(store, { account: 'owner' });
    const c = event('owner', 'completion', 'done', { root });
    store.issues.resolve(store.issues.open('owner')[0]!.id);
    assert.deepEqual(takeKinds('owner'), [`completion:${c}`]);
  });

  it('caps a page at UNSEEN_MAX, sorted by at, each source an id prefix, nothing lost', () => {
    const root = seedPipeline(store, { account: 'owner' });
    // The first event has the lowest id but the latest at: a page cut by at alone would skip it.
    const first = event('owner', 'completion', 'c0', { root });
    store.db.prepare('UPDATE issue_events SET at = ? WHERE id = ?').run(T0 + 10_000_000, first);
    const cs: number[] = [first];
    for (let n = 1; n < 110; n++) cs.push(event('owner', 'completion', `c${n}`, { root }));
    const ps: number[] = [];
    for (let n = 0; n < 5; n++) ps.push(parcel('second', 'owner'));
    clock.advance(20_000_000);
    const p6 = parcel('second', 'owner');   // created after `first`'s at
    // The highest event id with the earliest at, on its own issue.
    const other = seedPipeline(store, { account: 'owner' });
    event('owner', 'approval', 'opens the issue', { root: other });
    const issue = store.issues.open('owner').find((i) => i.root === other)!.id;
    const late = Number(store.db.prepare(
      "INSERT INTO issue_events (issue, at, kind, text) VALUES (?, ?, 'wait', 'late')",
    ).run(issue, T0 - 5_000).lastInsertRowid);

    const peeked = seen.peek('owner');
    assert.equal(peeked.more, true);
    const one = take('owner');
    assert.deepEqual(one, peeked, 'take returns the page peek showed');
    const two = take('owner');
    assert.equal(two.more, false);
    assert.deepEqual(take('owner'), { items: [], more: false });
    for (const page of [one, two]) {
      const ats = page.items.map((i: UnseenItem) => i.at);
      assert.deepEqual(ats, [...ats].sort((x, y) => x - y), 'a page is sorted by at');
    }
    const c = (ids: number[]): string[] => ids.map((id) => `completion:${id}`);
    const sorted = (xs: string[]): string[] => [...xs].sort();
    // Page 1: p1–p5 (earlier at than `first`), then `first`, then c1–c94: 100 items.
    assert.deepEqual(sorted(kinds(one.items)), sorted([...ps.map((id) => `parcel:${id}`), ...c(cs.slice(0, 95))]));
    // Page 2: c95–c109, `late`, and p6 (created after `first`).
    assert.deepEqual(sorted(kinds(two.items)), sorted([...c(cs.slice(95)), `wait:${late}`, `parcel:${p6}`]));
  });

  it('newest wait per issue is decided over all unseen rows, across a page cut', () => {
    const root = seedPipeline(store, { account: 'owner' });
    const a = seedPipeline(store, { account: 'owner' });
    const cs: number[] = [];
    for (let n = 0; n < 50; n++) cs.push(event('owner', 'completion', `c${n}`, { root }));
    const older = event('owner', 'wait', 'a by 14:05', { root: a });   // inside page 1's id range
    for (let n = 50; n < 120; n++) cs.push(event('owner', 'completion', `c${n}`, { root }));
    const newer = event('owner', 'wait', 'a by 14:20', { root: a });   // past page 1's cut
    const one = take('owner');
    const two = take('owner');
    assert.equal(one.more, true);
    assert.equal(two.more, false);
    const all = [...kinds(one.items), ...kinds(two.items)];
    assert.ok(!all.includes(`wait:${older}`), 'the older wait appears on neither page');
    assert.deepEqual(kinds(one.items), cs.slice(0, 100).map((id) => `completion:${id}`));
    assert.deepEqual(kinds(two.items), [...cs.slice(100).map((id) => `completion:${id}`), `wait:${newer}`]);
  });
});
