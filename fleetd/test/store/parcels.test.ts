// ParcelRepo (STEP-1-PLAN.md §2.3 `parcels` and `parcel_items` columns, named only; DESIGN §0
// parcel: work sent from one account to the other for human review).
//
// Methods chosen:
//   create(p: { sender, recipient, note, items: { kind: 'text'|'link'|'file'|'git'; value?;
//               path?; bytes? }[] }): number
//       -- one transaction: a bad item writes nothing; created_at = clock.now()
//   get(id): (ParcelRow & { items: ParcelItemRow[] }) | undefined   -- items in insertion order
//   pending(recipient): ParcelRow[]        -- not yet imported, by created_at, then id
//   markImported(id): void                 -- imported_at = now; throws if already imported
// Pinned: create is atomic; a parcel is imported once.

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

function send(sender: string, recipient: string): number {
  return store.parcels.create({ sender, recipient, note: 'look at this', items: [{ kind: 'text', value: 'hi' }] });
}

describe('parcels', () => {
  it('create then get, with items in order', () => {
    clock.advance(3);
    const id = store.parcels.create({
      sender: 'owner', recipient: 'second', note: 'photos for the album',
      items: [
        { kind: 'text', value: 'pick three' },
        { kind: 'file', path: 'parcels/1/a.jpg', bytes: 2048 },
        { kind: 'link', value: 'https://example.com/x' },
      ],
    });
    const p = store.parcels.get(id);
    assert.ok(p);
    assert.equal(p.sender, 'owner');
    assert.equal(p.recipient, 'second');
    assert.equal(p.note, 'photos for the album');
    assert.equal(p.created_at, T0 + 3);
    assert.equal(p.imported_at, null);
    assert.deepEqual(
      p.items.map((i: { kind: string; value: string | null; path: string | null; bytes: number | null; parcel: number }) =>
        [i.parcel, i.kind, i.value, i.path, i.bytes]),
      [[id, 'text', 'pick three', null, null], [id, 'file', null, 'parcels/1/a.jpg', 2048], [id, 'link', 'https://example.com/x', null, null]],
    );
    assert.equal(store.parcels.get(999), undefined);
  });

  it('create is atomic: an item with an unknown kind writes nothing', () => {
    assert.throws(() => store.parcels.create({
      sender: 'owner', recipient: 'second', note: 'n',
      items: [{ kind: 'text', value: 'ok' }, { kind: 'video' as 'text', value: 'bad' }],
    }));
    assert.deepEqual(store.parcels.pending('second'), []);
    const n = store.db.prepare('SELECT COUNT(*) AS n FROM parcel_items').get() as { n: number };
    assert.equal(n.n, 0);
  });

  it('pending lists a recipient\'s parcels not yet imported, oldest first; markImported once', () => {
    const a = send('owner', 'second');
    clock.advance(1);
    const b = send('owner', 'second');
    send('second', 'owner');
    assert.deepEqual(store.parcels.pending('second').map((p: { id: number }) => p.id), [a, b]);

    clock.advance(1);
    store.parcels.markImported(a);
    assert.equal(store.parcels.get(a)?.imported_at, T0 + 2);
    assert.deepEqual(store.parcels.pending('second').map((p: { id: number }) => p.id), [b]);
    assert.throws(() => store.parcels.markImported(a), /already imported/);
    assert.throws(() => store.parcels.markImported(a + 100), /unknown parcel/);
  });
});
