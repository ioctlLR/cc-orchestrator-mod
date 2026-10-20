// ParcelRepo: parcels, parcel_items (STEP-1-PLAN.md §2.3; DESIGN §0 parcel: work sent from one
// account to the other for human review). The rules it implements are pinned in the header of
// test/store/parcels.test.ts.

import type { Store } from './store.ts';
import { orNull, type Raw, row, rows } from './json.ts';
import type { AccountName } from '../domain.ts';

export type ParcelItemKind = 'text' | 'link' | 'file' | 'git';

export interface ParcelRow {
  id: number; sender: AccountName; recipient: AccountName; note: string; created_at: number; imported_at: number | null;
}

export interface ParcelItemRow {
  id: number; parcel: number; kind: ParcelItemKind; value: string | null; path: string | null; bytes: number | null;
}

export interface NewParcelItem { kind: ParcelItemKind; value?: string; path?: string; bytes?: number }

export interface NewParcel { sender: AccountName; recipient: AccountName; note: string; items: NewParcelItem[] }

function toParcel(r: Raw): ParcelRow {
  return {
    id: r.id as number,
    sender: r.sender as AccountName,
    recipient: r.recipient as AccountName,
    note: r.note as string,
    created_at: r.created_at as number,
    imported_at: orNull<number>(r.imported_at),
  };
}

function toItem(r: Raw): ParcelItemRow {
  return {
    id: r.id as number,
    parcel: r.parcel as number,
    kind: r.kind as ParcelItemKind,
    value: orNull<string>(r.value),
    path: orNull<string>(r.path),
    bytes: orNull<number>(r.bytes),
  };
}

export class ParcelRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Atomic; created_at now. Returns the parcel id. */
  create(p: NewParcel): number {
    return this.store.tx(() => {
      const at = this.store.clock.now();
      const r = this.store.db.prepare(
        'INSERT INTO parcels (sender, recipient, note, created_at, imported_at) VALUES (?, ?, ?, ?, NULL)',
      ).run(p.sender, p.recipient, p.note, at);
      const id = Number(r.lastInsertRowid);
      const ins = this.store.db.prepare(
        'INSERT INTO parcel_items (parcel, kind, value, path, bytes) VALUES (?, ?, ?, ?, ?)',
      );
      for (const item of p.items) ins.run(id, item.kind, item.value ?? null, item.path ?? null, item.bytes ?? null);
      return id;
    });
  }

  /** The parcel with its items in insertion order (by item id). */
  get(id: number): (ParcelRow & { items: ParcelItemRow[] }) | undefined {
    const r = row(this.store.db, 'SELECT * FROM parcels WHERE id = ?', id);
    if (!r) return undefined;
    const items = rows(this.store.db, 'SELECT * FROM parcel_items WHERE parcel = ? ORDER BY id', id).map(toItem);
    return { ...toParcel(r), items };
  }

  /** The recipient's parcels not yet imported, by created_at then id. */
  pending(recipient: AccountName): ParcelRow[] {
    return rows(this.store.db, 
      'SELECT * FROM parcels WHERE recipient = ? AND imported_at IS NULL ORDER BY created_at, id',
      recipient,
    ).map(toParcel);
  }

  /** The id the next create() gets when nothing else inserts first: MAX(id) + 1 (a rolled-back rowid is reused). */
  nextId(): number {
    return Number(row(this.store.db, 'SELECT COALESCE(MAX(id), 0) + 1 AS n FROM parcels')!.n);
  }

  /** Parcels sent to `account`, by id, each with its item count. */
  inbox(account: AccountName): (ParcelRow & { item_count: number })[] {
    return this.#box('recipient', account);
  }

  /** Parcels sent by `account`, by id, each with its item count. */
  outbox(account: AccountName): (ParcelRow & { item_count: number })[] {
    return this.#box('sender', account);
  }

  #box(col: 'recipient' | 'sender', account: AccountName): (ParcelRow & { item_count: number })[] {
    return rows(this.store.db,
      `SELECT p.*, (SELECT COUNT(*) FROM parcel_items i WHERE i.parcel = p.id) AS item_count
       FROM parcels p WHERE p.${col} = ? ORDER BY p.id`,
      account,
    ).map((r) => ({ ...toParcel(r), item_count: Number(r.item_count) }));
  }

  /** imported_at = now; throws on an unknown parcel and on one already imported. */
  markImported(id: number): void {
    const at = this.store.clock.now();
    const r = this.store.db.prepare(
      'UPDATE parcels SET imported_at = ? WHERE id = ? AND imported_at IS NULL',
    ).run(at, id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT imported_at FROM parcels WHERE id = ?', id);
      if (!cur) throw new Error(`markImported: unknown parcel ${id}`);
      throw new Error(`markImported: parcel ${id} is already imported`);
    }
  }
}
