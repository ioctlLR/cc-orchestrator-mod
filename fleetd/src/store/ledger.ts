// LedgerRepo: the attempt ledger, `attempt_ledger` (schema v6; STEP-2-PLAN §3 5b, 7c; DESIGN §2a R7; §4
// Escalation (active time); §5 Swap log; G52, G210). One row per span of an attempt; ended_at NULL = open; detail
// a JSON object (never NULL). The recorder (src/esa/events.ts) writes it; the rules are pinned in the header of
// test/esa/events.test.ts (L, A2, A3).
//
//   activeMs(attempt)          Σ(ended_at − started_at) over the attempt's closed request and tool rows (G52)
//   overlapping(from, to, ks)  rows of those kinds that started before `to` and ended after `from` or are open,
//                              by attempt, started_at, id (the swap log's held and waiting attempts)
//
// Writers: add (any row, closed or open), close (an open row, once; detail merged), patch (detail merged). add
// refuses an unknown attempt; close throws on an unknown row and on one already closed (the store's once-only rule).

import type { Store } from './store.ts';
import { type Param, type Raw, row, rows } from './json.ts';

export type LedgerKind = 'request' | 'tool' | 'park' | 'hold' | 'lease-wait' | 'summarized' | 'spill-overflow'
  | 'spill-too-large';

export interface LedgerRow {
  id: number; attempt: number; session: number | null; kind: LedgerKind;
  started_at: number; ended_at: number | null; call_id: string | null; detail: Record<string, unknown>;
}

export interface NewLedgerRow {
  attempt: number; session?: number | null; kind: LedgerKind; started_at: number;
  ended_at?: number | null; call_id?: string | null; detail?: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseDetail(s: unknown): Record<string, unknown> {
  if (typeof s !== 'string') return {};
  const v: unknown = JSON.parse(s);
  return isRecord(v) ? v : {};
}

function toLedger(r: Raw): LedgerRow {
  return {
    id: r.id as number,
    attempt: r.attempt as number,
    session: (r.session ?? null) as number | null,
    kind: r.kind as LedgerKind,
    started_at: r.started_at as number,
    ended_at: (r.ended_at ?? null) as number | null,
    call_id: (r.call_id ?? null) as string | null,
    detail: parseDetail(r.detail),
  };
}

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

export class LedgerRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** One row; throws on an unknown attempt. Returns the row id. */
  add(r: NewLedgerRow): number {
    return this.store.tx(() => {
      if (!row(this.store.db, 'SELECT id FROM attempts WHERE id = ?', r.attempt)) throw new Error(`ledger add: unknown attempt ${r.attempt}`);
      const res = this.store.db.prepare(
        'INSERT INTO attempt_ledger (attempt, session, kind, started_at, ended_at, call_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(r.attempt, r.session ?? null, r.kind, r.started_at, r.ended_at ?? null, r.call_id ?? null, JSON.stringify(r.detail ?? {}));
      return Number(res.lastInsertRowid);
    });
  }

  get(id: number): LedgerRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM attempt_ledger WHERE id = ?', id);
    return r ? toLedger(r) : undefined;
  }

  /** Close an open row at `at`, merging `patch` into its detail; throws on an unknown or already closed row. */
  close(id: number, at: number, patch: Record<string, unknown> = {}): void {
    this.store.tx(() => {
      const cur = this.get(id);
      if (cur === undefined) throw new Error(`ledger close: unknown row ${id}`);
      if (cur.ended_at !== null) throw new Error(`ledger close: row ${id} already closed`);
      this.store.db.prepare('UPDATE attempt_ledger SET ended_at = ?, detail = ? WHERE id = ?')
        .run(at, JSON.stringify({ ...cur.detail, ...patch }), id);
    });
  }

  /** Merge `patch` into a row's detail; throws on an unknown row. */
  patch(id: number, patch: Record<string, unknown>): void {
    this.store.tx(() => {
      const cur = this.get(id);
      if (cur === undefined) throw new Error(`ledger patch: unknown row ${id}`);
      this.store.db.prepare('UPDATE attempt_ledger SET detail = ? WHERE id = ?').run(JSON.stringify({ ...cur.detail, ...patch }), id);
    });
  }

  /** The attempt's rows (of `kinds`, when given; [] for an empty list), by started_at, then id. */
  forAttempt(attempt: number, kinds?: LedgerKind[]): LedgerRow[] {
    if (kinds !== undefined && kinds.length === 0) return [];
    const where = kinds === undefined ? '' : ` AND kind IN (${placeholders(kinds.length)})`;
    return rows(this.store.db, `SELECT * FROM attempt_ledger WHERE attempt = ?${where} ORDER BY started_at, id`,
      attempt, ...((kinds ?? []) as Param[])).map(toLedger);
  }

  /** Σ(ended_at − started_at) over the attempt's closed request and tool rows, every purpose (G52). */
  activeMs(attempt: number): number {
    const r = row(this.store.db,
      `SELECT COALESCE(SUM(ended_at - started_at), 0) AS ms FROM attempt_ledger
       WHERE attempt = ? AND kind IN ('request', 'tool') AND ended_at IS NOT NULL`, attempt);
    return Number(r?.ms ?? 0);
  }

  /** Rows of `kinds` with started_at < to and (ended_at > from or open), by attempt, started_at, id. */
  overlapping(from: number, to: number, kinds: LedgerKind[]): LedgerRow[] {
    if (kinds.length === 0) return [];
    return rows(this.store.db,
      `SELECT * FROM attempt_ledger WHERE kind IN (${placeholders(kinds.length)}) AND started_at < ?
       AND (ended_at IS NULL OR ended_at > ?) ORDER BY attempt, started_at, id`,
      ...(kinds as Param[]), to, from).map(toLedger);
  }
}
