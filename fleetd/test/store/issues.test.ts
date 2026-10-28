// IssueRepo (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §9: one issue per top-level pipeline or item).
//
// Pinned (the plan is silent):
// - raise needs exactly one of `root` and `standalone_key`; neither or both throws.
// - raise upserts by (account, root) or (account, standalone_key): the first call creates the
//   issue (state open, kind and title from the call, created_at = updated_at = clock.now());
//   a later call returns the same id, keeps the title (G415: one issue per top-level pipeline,
//   titled by the call that created it; `retitle: true` sets it to the call's), updated_at = now,
//   and reopens a resolved issue (state open, resolved_at null). The issue's kind stays the first
//   call's. Every call appends one issue_events row { at: now, kind: <the call's kind>, text }.
// - Methods added beside §2.3's: get(id): IssueRow | undefined; events(id): { at, kind, text }[]
//   ordered by at, then id.
// - open(account?) lists open issues ordered by id. resolve(id) sets state resolved and
//   resolved_at = now.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

const ids = (rows: { id: number }[]): number[] => rows.map((r) => r.id);

describe('issues.raise', () => {
  it('twice for the same (account, root) returns the same issue and appends an event', () => {
    const first = store.issues.raise({ account: 'owner', kind: 'ask', root: 10, title: 'Spec: parser', text: 'approve npm publish?' });
    clock.advance(100);
    const again = store.issues.raise({ account: 'owner', kind: 'completion', root: 10, title: 'Spec: parser (merged)', text: 'merged' });
    assert.equal(again, first);

    const i = store.issues.get(first);
    assert.ok(i);
    assert.equal(i.account, 'owner');
    assert.equal(i.root, 10);
    assert.equal(i.kind, 'ask');
    assert.equal(i.title, 'Spec: parser', 'the creating call titles it (G415)');
    assert.equal(i.state, 'open');
    assert.equal(i.created_at, T0);
    assert.equal(i.updated_at, T0 + 100);

    assert.deepEqual(store.issues.events(first), [
      { at: T0, kind: 'ask', text: 'approve npm publish?' },
      { at: T0 + 100, kind: 'completion', text: 'merged' },
    ]);
  });

  it('retitle: true sets the title to the call\'s (G415)', () => {
    const id = store.issues.raise({ account: 'owner', kind: 'ask', root: 10, title: 'Spec: parser', text: 'x' });
    store.issues.raise({ account: 'owner', kind: 'wait', root: 10, title: 'Waiting for the GPU', text: 'y' });
    assert.equal(store.issues.get(id)?.title, 'Spec: parser');
    store.issues.raise({ account: 'owner', kind: 'completion', root: 10, title: 'Spec: parser (merged)', text: 'z', retitle: true });
    assert.equal(store.issues.get(id)?.title, 'Spec: parser (merged)');
  });

  it('a different root or a different account is a different issue', () => {
    const a = store.issues.raise({ account: 'owner', kind: 'ask', root: 10, title: 't', text: 'x' });
    const b = store.issues.raise({ account: 'owner', kind: 'ask', root: 11, title: 't', text: 'x' });
    const c = store.issues.raise({ account: 'second', kind: 'ask', root: 10, title: 't', text: 'x' });
    assert.equal(new Set([a, b, c]).size, 3);
  });

  it('a standalone key upserts the same way', () => {
    const a = store.issues.raise({ account: 'owner', kind: 'router-key', standalone_key: 'router-key', title: 'No router key', text: 'set it' });
    const b = store.issues.raise({ account: 'owner', kind: 'router-key', standalone_key: 'router-key', title: 'No router key', text: 'still missing' });
    const other = store.issues.raise({ account: 'owner', kind: 'token', standalone_key: 'token-expiry', title: 'Token', text: 'renew' });
    assert.equal(b, a);
    assert.notEqual(other, a);
    assert.equal(store.issues.events(a).length, 2);
    assert.equal(store.issues.get(a)?.standalone_key, 'router-key');
    assert.equal(store.issues.get(a)?.root, null);
  });

  it('needs exactly one of root and standalone_key', () => {
    assert.throws(() => store.issues.raise({ account: 'owner', kind: 'ask', title: 't', text: 'x' }));
    assert.throws(() => store.issues.raise({ account: 'owner', kind: 'ask', root: 1, standalone_key: 'k', title: 't', text: 'x' }));
  });

  it('raising a resolved issue reopens it under the same id', () => {
    const id = store.issues.raise({ account: 'owner', kind: 'ask', root: 10, title: 't', text: 'x' });
    clock.advance(5);
    store.issues.resolve(id);
    assert.equal(store.issues.get(id)?.state, 'resolved');
    assert.equal(store.issues.get(id)?.resolved_at, T0 + 5);
    clock.advance(5);
    assert.equal(store.issues.raise({ account: 'owner', kind: 'ask', root: 10, title: 't', text: 'y' }), id);
    assert.equal(store.issues.get(id)?.state, 'open');
    assert.equal(store.issues.get(id)?.resolved_at, null);
    assert.equal(store.issues.events(id).length, 2);
  });
});

describe('issues.open and resolve', () => {
  it('open lists open issues, all or per account', () => {
    const a = store.issues.raise({ account: 'owner', kind: 'ask', root: 1, title: 't', text: 'x' });
    const b = store.issues.raise({ account: 'second', kind: 'ask', root: 2, title: 't', text: 'x' });
    const c = store.issues.raise({ account: 'owner', kind: 'completion', root: 3, title: 't', text: 'x' });
    store.issues.resolve(c);
    assert.deepEqual(ids(store.issues.open()), [a, b]);
    assert.deepEqual(ids(store.issues.open('owner')), [a]);
    assert.deepEqual(ids(store.issues.open('second')), [b]);
  });

  it('resolve throws on an unknown issue and the second time; resolved_at stays', () => {
    const id = store.issues.raise({ account: 'owner', kind: 'ask', root: 1, title: 't', text: 'x' });
    assert.throws(() => store.issues.resolve(id + 100), /unknown issue/);
    clock.advance(5);
    store.issues.resolve(id);
    clock.advance(5);
    assert.throws(() => store.issues.resolve(id), /not open/);
    assert.equal(store.issues.get(id)?.resolved_at, T0 + 5);
  });
});

describe('issues.appendEvent (F1)', () => {
  it('appends one event at now without changing the issue; throws on an unknown issue', () => {
    const id = store.issues.raise({ account: 'owner', kind: 'completion', root: 1, title: 't', text: 'x' });
    store.issues.resolve(id);
    const before = store.issues.get(id);
    clock.advance(3);
    store.issues.appendEvent(id, 'ff_done', 'fast-forward: ff');
    assert.deepEqual(store.issues.events(id).at(-1), { at: T0 + 3, kind: 'ff_done', text: 'fast-forward: ff' });
    assert.deepEqual(store.issues.get(id), before);
    assert.throws(() => store.issues.appendEvent(id + 100, 'ff_done', 'x'), /unknown issue/);
  });
});
