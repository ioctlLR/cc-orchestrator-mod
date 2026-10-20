// EndpointRepo: endpoint_state, observations, swaps, model_stats (STEP-1-PLAN.md §2.3;
// DESIGN §5 endpoints, §8 observations and swap log, G23). The rules it implements are pinned
// in the header of test/store/endpoints.test.ts.

import type { Store } from './store.ts';
import { fromJson, orNull, toJson, type Raw, row, rows } from './json.ts';

export type EndpointStateName = 'up' | 'down' | 'config_error';

export interface EndpointStateRow {
  endpoint: string; state: EndpointStateName; reason: string | null; message: string | null;
  since: number; updated_at: number;
}

/** Exactly these three keys. */
export interface Observation { at: number; kind: string; body: unknown }

/** held and waiting default to [] (attempts fill them from step 2); both are stored as JSON. */
export interface NewSwap {
  endpoint: string; gpu: string; model_left: string | null; model_loaded: string | null; at: number;
  held?: unknown[]; waiting?: unknown[];
}

export interface SwapRow {
  id: number; endpoint: string; gpu: string; model_left: string | null; model_loaded: string | null;
  started_at: number; ended_at: number | null; held: unknown; waiting: unknown;
}

export interface ModelStats {
  model: string; load_ms_ewma: number | null; decode_tok_s: number | null; prefill_tok_s: number | null;
  updated_at: number;
}

export class EndpointRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Upsert the endpoint's row; true when it had none or its state or reason changed (then since = now); updated_at = now on every call; a message-only change returns false but stores the message. */
  setState(e: string, s: EndpointStateName, reason?: string, message?: string): boolean {
    return this.store.tx(() => {
      const at = this.store.clock.now();
      const cur = row(this.store.db, 'SELECT state, reason FROM endpoint_state WHERE endpoint = ?', e);
      const changed = !cur || cur.state !== s || cur.reason !== (reason ?? null);
      this.store.db.prepare(
        `INSERT INTO endpoint_state (endpoint, state, reason, message, since, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET state = excluded.state, reason = excluded.reason,
           message = excluded.message, since = CASE WHEN excluded.since IS NOT NULL THEN excluded.since
             ELSE endpoint_state.since END, updated_at = excluded.updated_at`,
      ).run(e, s, reason ?? null, message ?? null, changed ? at : null, at);
      return changed;
    });
  }

  state(e: string): EndpointStateRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM endpoint_state WHERE endpoint = ?', e);
    if (!r) return undefined;
    return {
      endpoint: r.endpoint as string,
      state: r.state as EndpointStateName,
      reason: orNull<string>(r.reason),
      message: orNull<string>(r.message),
      since: r.since as number,
      updated_at: r.updated_at as number,
    };
  }

  /** Append an observation with at = now. */
  observe(e: string, kind: string, body: unknown): void {
    this.store.db.prepare('INSERT INTO observations (endpoint, at, kind, body) VALUES (?, ?, ?, ?)')
      .run(e, this.store.clock.now(), kind, toJson(body));
  }

  /** Delete the endpoint's observations with at < before; returns how many went. */
  pruneObservations(e: string, before: number): number {
    const r = this.store.db.prepare('DELETE FROM observations WHERE endpoint = ? AND at < ?').run(e, before);
    return Number(r.changes);
  }

  /** The endpoint's observations with at >= sinceAt (all when omitted), by at then id; body parsed. */
  observations(e: string, sinceAt?: number): Observation[] {
    const found = sinceAt === undefined
      ? rows(this.store.db, 'SELECT at, kind, body FROM observations WHERE endpoint = ? ORDER BY at, id', e)
      : rows(this.store.db, 'SELECT at, kind, body FROM observations WHERE endpoint = ? AND at >= ? ORDER BY at, id', e, sinceAt);
    return found.map((r) => ({ at: r.at as number, kind: r.kind as string, body: fromJson(r.body) }));
  }

  /** Insert a swap (started_at = r.at, ended_at null). Returns the swap id. */
  swapStart(r: NewSwap): number {
    const res = this.store.db.prepare(
      `INSERT INTO swaps (endpoint, gpu, model_left, model_loaded, started_at, ended_at, held, waiting)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(r.endpoint, r.gpu, r.model_left, r.model_loaded, r.at, toJson(r.held ?? []), toJson(r.waiting ?? []));
    return Number(res.lastInsertRowid);
  }

  /** ended_at = at; fill, when given, also sets model_left and model_loaded (a null fill value nulls the column); without a fill they are left as they are; throws on an unknown swap and on one already ended (a swap ends once). */
  swapEnd(id: number, at: number, fill?: { model_left: string | null; model_loaded: string | null }): void {
    const r = fill
      ? this.store.db.prepare(
          'UPDATE swaps SET ended_at = ?, model_left = ?, model_loaded = ? WHERE id = ? AND ended_at IS NULL',
        ).run(at, fill.model_left, fill.model_loaded, id)
      : this.store.db.prepare('UPDATE swaps SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(at, id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT id FROM swaps WHERE id = ?', id);
      if (!cur) throw new Error(`swapEnd: unknown swap ${id}`);
      throw new Error(`swapEnd: swap ${id} already ended`);
    }
  }

  /** Replace the row's held and waiting JSON lists (not a merge); open or ended; throws on an unknown swap. */
  setSwapAttempts(id: number, held: unknown[], waiting: unknown[]): void {
    const r = this.store.db.prepare('UPDATE swaps SET held = ?, waiting = ? WHERE id = ?').run(toJson(held), toJson(waiting), id);
    if (Number(r.changes) === 0) throw new Error(`setSwapAttempts: unknown swap ${id}`);
  }

  /** The swap with this id (open or ended), or undefined. */
  swap(id: number): SwapRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM swaps WHERE id = ?', id);
    return r ? this.#mapSwap(r) : undefined;
  }

  /** The endpoint's swaps with ended_at null, by started_at then id. */
  openSwaps(e: string): SwapRow[] {
    return rows(this.store.db, 'SELECT * FROM swaps WHERE endpoint = ? AND ended_at IS NULL ORDER BY started_at, id', e)
      .map((r) => this.#mapSwap(r));
  }

  #mapSwap(r: Raw): SwapRow {
    return {
      id: r.id as number,
      endpoint: r.endpoint as string,
      gpu: r.gpu as string,
      model_left: orNull<string>(r.model_left),
      model_loaded: orNull<string>(r.model_loaded),
      started_at: r.started_at as number,
      ended_at: orNull<number>(r.ended_at),
      held: fromJson(r.held),
      waiting: fromJson(r.waiting),
    };
  }

  /** Merge the given fields into the model's row (creating it); updated_at = now. */
  setModelStats(model: string, s: Partial<Omit<ModelStats, 'model' | 'updated_at'>>): void {
    const at = this.store.clock.now();
    this.store.db.prepare(
      `INSERT INTO model_stats (model, load_ms_ewma, decode_tok_s, prefill_tok_s, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(model) DO UPDATE SET
         load_ms_ewma = COALESCE(excluded.load_ms_ewma, model_stats.load_ms_ewma),
         decode_tok_s = COALESCE(excluded.decode_tok_s, model_stats.decode_tok_s),
         prefill_tok_s = COALESCE(excluded.prefill_tok_s, model_stats.prefill_tok_s),
         updated_at = excluded.updated_at`,
    ).run(model, s.load_ms_ewma ?? null, s.decode_tok_s ?? null, s.prefill_tok_s ?? null, at);
  }

  modelStats(model: string): ModelStats | undefined {
    const r = row(this.store.db, 'SELECT * FROM model_stats WHERE model = ?', model);
    if (!r) return undefined;
    return {
      model: r.model as string,
      load_ms_ewma: orNull<number>(r.load_ms_ewma),
      decode_tok_s: orNull<number>(r.decode_tok_s),
      prefill_tok_s: orNull<number>(r.prefill_tok_s),
      updated_at: r.updated_at as number,
    };
  }
}
