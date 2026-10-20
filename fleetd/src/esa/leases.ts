// leases: LeasePool, fleetd's one ESA shared lease per model (STEP-2-PLAN §2.2, §3 "1d"; DESIGN §2a X4,
// §5 "Leases arbitrate the GPU", ESA R5). The router's facts arrive as LeaseEvents on the engine's
// SharedLease handles; the pool re-emits them per model and keeps the wanted, waiting and held-since
// facts for the scheduler. It never acts on a lease by itself (R5): holding jobs, and so yielding, is
// the scheduler's (8b). The rules are pinned in the header of test/esa/leases.test.ts.

import { EventEmitter } from 'node:events';
import type { Engine, LeaseEvent, LeaseSummary, SharedLease, Wanted } from 'external-subagents/core';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';

export interface LeaseWaiting { position?: number; ahead?: LeaseSummary[] }

/** The two SchedInput fields the pool owns (8a P10). */
export interface LeaseFacts {
  wanted: Record<string, Wanted[]>;
  leaseHeldSince: Record<string, number | null>;
}

interface ModelFacts {
  lease: SharedLease;
  heldSince: number | null;
  wanted: Wanted[];
  waiting: LeaseWaiting | null;
  unsubscribe: () => void;
}

export class LeasePool extends EventEmitter<{
  wanted: [string, Wanted[]];
  waiting: [string, LeaseEvent];
  lost: [string];
  granted: [string];
  released: [string];
}> {
  #esa: Engine;
  #clock: Clock;
  #models = new Map<string, ModelFacts>();
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(d: { esa: Engine; clock: Clock }) {
    super();
    this.#esa = d.esa;
    this.#clock = d.clock;
  }

  /** The engine's handle for the model, the same one on every call, listened to once. */
  for(model: string): SharedLease {
    if (this.#closed) throw new Error('LeasePool is closed');
    let f = this.#models.get(model);
    if (!f) {
      const lease = this.#esa.sharedLease(model);
      const unsubscribe = lease.subscribe((ev) => this.#onEvent(model, ev));
      f = { lease, heldSince: null, wanted: [], waiting: null, unsubscribe };
      this.#models.set(model, f);
    }
    return f.lease;
  }

  /**
   * Runs inside ESA's emit: a listener that throws must not reach ESA, whose `lost` handler requeues
   * only after emitting and whose keeper calls renewOnce as `void`.
   */
  #safely(event: string, emit: () => void): void {
    try {
      emit();
    } catch (e) {
      log('error', 'lease listener threw', { event, error: e instanceof Error ? e.message : String(e) });
    }
  }

  #onEvent(model: string, ev: LeaseEvent): void {
    if (this.#closed) return;
    const f = this.#models.get(model);
    if (!f) return;
    switch (ev.type) {
      case 'granted':
        if (f.heldSince === null) f.heldSince = this.#clock.now();
        f.waiting = null;
        this.#safely('granted', () => this.emit('granted', model));
        break;
      case 'wanted':
        f.wanted = ev.wanted_by;
        this.#safely('wanted', () => this.emit('wanted', model, ev.wanted_by));
        break;
      case 'waiting':
        f.waiting = { position: ev.position, ahead: ev.ahead };
        this.#safely('waiting', () => this.emit('waiting', model, ev));
        break;
      case 'lost':
      case 'released':
        f.heldSince = null;
        f.wanted = [];
        f.waiting = null;
        this.#safely(ev.type, () => this.emit(ev.type, model));
        break;
    }
  }

  /** clock.now() at the first `granted` since the last loss or release; null if never held. */
  heldSince(model: string): number | null {
    return this.#models.get(model)?.heldSince ?? null;
  }

  /** The latest `wanted_by` list, unfiltered; [] at first and after a loss or release. */
  wanted(model: string): Wanted[] {
    return (this.#models.get(model)?.wanted ?? []).slice();
  }

  /** The queue position and who is ahead, until the grant, a loss or a release (then null). */
  waiting(model: string): LeaseWaiting | null {
    const w = this.#models.get(model)?.waiting;
    return w ? { position: w.position, ahead: w.ahead } : null;
  }

  /** A copy of the per-model facts, for every model for() was asked for. */
  facts(): LeaseFacts {
    const wanted: Record<string, Wanted[]> = {};
    const leaseHeldSince: Record<string, number | null> = {};
    for (const [model, f] of this.#models) {
      wanted[model] = f.wanted.slice();
      leaseHeldSince[model] = f.heldSince;
    }
    return { wanted, leaseHeldSince };
  }

  /** Closes every handle once, resolving when all have settled (a rejection swallowed); nothing after it. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    for (const f of this.#models.values()) {
      f.heldSince = null;
      f.wanted = [];
      f.waiting = null;
      f.unsubscribe();
    }
    this.#closing = Promise.allSettled([...this.#models.values()].map((f) => f.lease.close())).then(() => {});
    return this.#closing;
  }
}
