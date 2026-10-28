// LedgerRepo: the attempt ledger, `attempt_ledger` (schema v6; STEP-2-PLAN §3 5b, 7c; DESIGN §2a R7; §4
// Escalation (active time); §5 Swap log; G52, G210). One row per span of an attempt; ended_at NULL = open; detail
// a JSON object (never NULL). The recorder (src/esa/events.ts) writes it; the rules are pinned in the header of
// test/esa/events.test.ts (L, A2, A3).
//
//   activeMs(attempt)          the union of the attempt's closed request and tool spans (G52, G325: 7c's activeMsOf,
//                              the one measure; overlapping spans count once). G360: kept per attempt as a running
//                              union (merged spans and their total) per store, read from the rows once and then
//                              updated by add and close, so a read costs nothing per row (the backend reads it at
//                              every request and result); a write inside an outer transaction drops it to be
//                              read again. Rows written around the repo are not seen by it.
//   overlapping(from, to, ks)  rows of those kinds that started before `to` and ended after `from` or are open,
//                              by attempt, started_at, id (the swap log's held and waiting attempts)
//   lastStarted(attempt, k)    the latest started_at of the attempt's rows of one kind (8b's lastActive)
//   closedDurations(k, f, t)   the durations of the closed rows of one kind that ended in (f, t], ascending (8b's
//                              p95 request duration)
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

/** A running union of closed request and tool spans: disjoint, sorted, merged when touching. */
interface Union { spans: [number, number][]; total: number }

/** Per store (the backend, the recorder and the attempts repo each make their own LedgerRepo), per attempt. */
const unions = new WeakMap<Store, Map<number, Union>>();

const counts = (kind: LedgerKind, start: number, end: number | null): end is number =>
  (kind === 'request' || kind === 'tool') && end !== null && Number.isFinite(start) && Number.isFinite(end) && end > start;

function insert(u: Union, s: number, e: number): void {
  const spans = u.spans;
  // The first span that ends at or after s (spans touching s merge).
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]![1] < s) lo = mid + 1;
    else hi = mid;
  }
  let j = lo;
  let start = s;
  let end = e;
  while (j < spans.length && spans[j]![0] <= end) {
    start = Math.min(start, spans[j]![0]);
    end = Math.max(end, spans[j]![1]);
    u.total -= spans[j]![1] - spans[j]![0];
    j++;
  }
  spans.splice(lo, j - lo, [start, end]);
  u.total += end - start;
}

export class LedgerRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** One row; throws on an unknown attempt. Returns the row id. */
  add(r: NewLedgerRow): number {
    const id = this.store.tx(() => {
      if (!row(this.store.db, 'SELECT id FROM attempts WHERE id = ?', r.attempt)) throw new Error(`ledger add: unknown attempt ${r.attempt}`);
      const res = this.store.db.prepare(
        'INSERT INTO attempt_ledger (attempt, session, kind, started_at, ended_at, call_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(r.attempt, r.session ?? null, r.kind, r.started_at, r.ended_at ?? null, r.call_id ?? null, JSON.stringify(r.detail ?? {}));
      return Number(res.lastInsertRowid);
    });
    this.#counted(r.attempt, r.kind, r.started_at, r.ended_at ?? null);
    return id;
  }

  get(id: number): LedgerRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM attempt_ledger WHERE id = ?', id);
    return r ? toLedger(r) : undefined;
  }

  /** Close an open row at `at`, merging `patch` into its detail; throws on an unknown or already closed row. */
  close(id: number, at: number, patch: Record<string, unknown> = {}): void {
    const cur = this.store.tx(() => {
      const c = this.get(id);
      if (c === undefined) throw new Error(`ledger close: unknown row ${id}`);
      if (c.ended_at !== null) throw new Error(`ledger close: row ${id} already closed`);
      this.store.db.prepare('UPDATE attempt_ledger SET ended_at = ?, detail = ? WHERE id = ?')
        .run(at, JSON.stringify({ ...c.detail, ...patch }), id);
      return c;
    });
    this.#counted(cur.attempt, cur.kind, cur.started_at, at);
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

  /** The measure of the union of the attempt's closed request and tool spans, every purpose (G52, G325). */
  activeMs(attempt: number): number {
    return this.#union(attempt).total;
  }

  /** The attempt's running union, read from its rows the first time. */
  #union(attempt: number): Union {
    let m = unions.get(this.store);
    if (m === undefined) unions.set(this.store, (m = new Map()));
    let u = m.get(attempt);
    if (u === undefined) {
      u = { spans: [], total: 0 };
      for (const r of this.forAttempt(attempt, ['request', 'tool'])) if (counts(r.kind, r.started_at, r.ended_at)) insert(u, r.started_at, r.ended_at);
      m.set(attempt, u);
    }
    return u;
  }

  /** The attempts row has ended (AttemptRepo.end): its running union is dropped (a later read recomputes it). */
  forgetActive(attempt: number): void {
    unions.get(this.store)?.delete(attempt);
  }

  /** A closed request or tool span joins the attempt's union, when one is kept. */
  #counted(attempt: number, kind: LedgerKind, start: number, end: number | null): void {
    if (!counts(kind, start, end)) return;
    const m = unions.get(this.store);
    const u = m?.get(attempt);
    if (u === undefined) return;
    // Inside an outer transaction the write may still roll back: read the rows again next time instead.
    if (this.store.db.isTransaction) m!.delete(attempt);
    else insert(u, start, end);
  }

  /** Rows of `kinds` with started_at < to and (ended_at > from or open), by attempt, started_at, id. */
  overlapping(from: number, to: number, kinds: LedgerKind[]): LedgerRow[] {
    if (kinds.length === 0) return [];
    return rows(this.store.db,
      `SELECT * FROM attempt_ledger WHERE kind IN (${placeholders(kinds.length)}) AND started_at < ?
       AND (ended_at IS NULL OR ended_at > ?) ORDER BY attempt, started_at, id`,
      ...(kinds as Param[]), to, from).map(toLedger);
  }

  /** The latest started_at of the attempt's rows of `kind`, or null with none (8b's lastActive, G391). */
  lastStarted(attempt: number, kind: LedgerKind): number | null {
    const r = row(this.store.db, 'SELECT MAX(started_at) AS at FROM attempt_ledger WHERE attempt = ? AND kind = ?', attempt, kind);
    return r?.at === null || r?.at === undefined ? null : Number(r.at);
  }

  /** ended_at − started_at of every closed row of `kind` that ended in (from, to], ascending (8b's p95, G389). */
  closedDurations(kind: LedgerKind, from: number, to: number): number[] {
    return rows(this.store.db,
      `SELECT ended_at - started_at AS ms FROM attempt_ledger WHERE kind = ? AND ended_at IS NOT NULL
       AND ended_at > ? AND ended_at <= ? ORDER BY ms`,
      kind, from, to).map((r) => Number(r.ms));
  }
}
