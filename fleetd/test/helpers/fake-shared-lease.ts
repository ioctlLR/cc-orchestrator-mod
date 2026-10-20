// Fake ESA shared lease and engine for LeasePool (1d) and, later, EsaBackend (1c) tests.
//
// FakeSharedLease stands in for external-subagents' `SharedLease` (dist/lease.d.ts): an EventEmitter of
// `event: [LeaseEvent]` with `subscribe(listener) → unsubscribe`. The test drives it with `fire(ev)`, which
// reaches listeners added through `subscribe()` and through `.on('event')` alike, so a test pins behaviour,
// not which hook the code under test uses. Every handle method the code could call is recorded in `calls`.
// FakeEsa stands in for `Engine`, exposing only `sharedLease(model, opts)` (one handle per model, as ESA's
// engine.ts keeps them) and recording each call with its opts.

import { EventEmitter } from 'node:events';
import type { Engine, LeaseEvent, SharedLease } from 'external-subagents/core';

export type LeaseCall =
  | { m: 'need' | 'idle'; job: string }
  | { m: 'pin' | 'unpin' | 'close' | 'id' };

export class FakeSharedLease extends EventEmitter<{ event: [LeaseEvent] }> {
  readonly model: string;
  readonly calls: LeaseCall[] = [];
  /** close() resolves after this promise (default: at once); set it to make close slow or reject. */
  closeResult: Promise<void> = Promise.resolve();

  constructor(model: string) {
    super();
    this.model = model;
  }

  /** Delivers one router fact to every listener, as SharedLease's keeper wiring does. */
  fire(ev: LeaseEvent): void {
    this.emit('event', ev);
  }

  subscribe(listener: (ev: LeaseEvent) => void): () => void {
    this.on('event', listener);
    return () => this.off('event', listener);
  }

  id(): string | undefined {
    this.calls.push({ m: 'id' });
    return undefined;
  }

  /**
   * 'immediate' (default): need() resolves at once and fires nothing. 'manual': the first need() while not
   * granted fires `waiting` (position 1) and every need() stays pending until grant(); a need() after the
   * grant resolves at once.
   */
  grantMode: 'immediate' | 'manual' = 'immediate';
  #granted = false;
  #pending: (() => void)[] = [];

  need(job: string): Promise<void> {
    this.calls.push({ m: 'need', job });
    if (this.grantMode === 'immediate' || this.#granted) return Promise.resolve();
    if (this.#pending.length === 0) this.fire({ type: 'waiting', model: this.model, position: 1, ahead: [] });
    return new Promise<void>((resolve) => this.#pending.push(resolve));
  }

  /** Needs waiting for grant() (manual mode). */
  get pendingNeeds(): number {
    return this.#pending.length;
  }

  /** Manual mode: fires `granted` and resolves every pending need(). */
  grant(lease = `lease-${this.model}`): void {
    this.#granted = true;
    this.fire({ type: 'granted', model: this.model, lease });
    for (const r of this.#pending.splice(0)) r();
  }

  idle(job: string): void {
    this.calls.push({ m: 'idle', job });
  }

  pin(): Promise<void> {
    this.calls.push({ m: 'pin' });
    return Promise.resolve();
  }

  unpin(): void {
    this.calls.push({ m: 'unpin' });
  }

  close(): Promise<void> {
    this.calls.push({ m: 'close' });
    return this.closeResult;
  }

  /** The calls of one method. */
  count(m: LeaseCall['m']): number {
    return this.calls.filter((c) => c.m === m).length;
  }
}

export class FakeEsa {
  readonly leases = new Map<string, FakeSharedLease>();
  readonly sharedLeaseCalls: { model: string; opts?: { pin?: boolean } }[] = [];

  sharedLease(model: string, opts?: { pin?: boolean }): SharedLease {
    this.sharedLeaseCalls.push(opts === undefined ? { model } : { model, opts });
    let l = this.leases.get(model);
    if (!l) {
      l = new FakeSharedLease(model);
      this.leases.set(model, l);
    }
    return l as unknown as SharedLease;
  }

  /** The handle for a model, which must have been asked for. */
  lease(model: string): FakeSharedLease {
    const l = this.leases.get(model);
    if (!l) throw new Error(`no shared lease was asked for ${model}`);
    return l;
  }

  asEngine(): Engine {
    return this as unknown as Engine;
  }
}

// Event builders (LeaseEvent, dist/lease.d.ts).
export const waiting = (model: string, position: number, ahead: { holder: string; model: string }[] = []): LeaseEvent =>
  ({ type: 'waiting', model, position, ahead });
export const granted = (model: string, lease = `lease-${model}`): LeaseEvent => ({ type: 'granted', model, lease });
/** `wanted_by` entries: who queued, and for which model (often another one: the swap they wait on). */
export const wanted = (model: string, ...wantedBy: { holder: string; model: string }[]): LeaseEvent =>
  ({ type: 'wanted', model, wanted_by: wantedBy });
export const lost = (model: string, reason = 'lease revoked (force)'): LeaseEvent =>
  ({ type: 'lost', model, reason, revoked_by: 'force' });
export const released = (model: string): LeaseEvent => ({ type: 'released', model });
