// 4g: usage windows, the model-id-to-weight-key mapping, server utilization, the pacing delay,
// and the slow-start, steering and hard-cap levers (STEP-2-PLAN.md §2.8 4g, §3 Item 4 4g,
// G437, G438; DESIGN §5 Anthropic levers 1-4, §12 accounts `anthropic`, endpoints `token_weight`).
// Pure code over the Store, the config snapshot and the clock. Every rule is pinned in the
// header of test/anthropic/usage.test.ts; read that first.

import type { Store } from '../store/store.ts';
import type { FleetConfig, PolicyConfig } from '../config/types.ts';
import type { Clock } from '../util/clock.ts';
import type { AccountName } from '../domain.ts';
import type { Usage, RateLimit } from './frames.ts';   // 4b's frame types (§2.8 4b)

/** The lever thresholds (G438). 4f adds `anthropic_levers` to PolicyConfig; until then read it through this type. */
export interface AnthropicLevers { slow: number; steer: number; cap: number }
export const DEFAULT_LEVERS: AnthropicLevers = { slow: 0.8, steer: 0.9, cap: 1.0 };
export type PolicyWithLevers = PolicyConfig & { anthropic_levers?: Partial<AnthropicLevers> };

/** Below this level the pacing delay is `pacing.base_ms` (G438). */
export const PACING_KNEE = 0.5;

/**
 * G437: the weight key is the model id's second `-` field when the id starts with `claude-`
 * (`claude-haiku-5-5` → `haiku`), else the whole id; weight = weights[key].token_weight, or 1
 * when the key is not configured. weighted = (input + cacheWrite5m + cacheWrite1h + output
 * + 0.1 × cacheRead) × weight.
 */
export function weightedOf(u: Usage, weights: Record<string, { token_weight: number }>): { key: string; weighted: number } {
  void u; void weights;
  throw new Error('not implemented');
}

export class AnthropicMeter {
  readonly #store: Store;
  readonly #config: () => FleetConfig;
  readonly #clock: Clock;

  constructor(d: { store: Store; config: () => FleetConfig; clock: Clock }) {
    this.#store = d.store;
    this.#config = d.config;
    this.#clock = d.clock;
  }

  /** Upserts one usage row per configured window of the account (window_start in seconds). */
  record(account: AccountName, u: Usage): void {
    void account; void u; void this.#store; void this.#config; void this.#clock;
    throw new Error('not implemented');
  }

  /** Merges the server's utilization per window name; a top-level `rejected` caps the account (R4's clear time). */
  rate(account: AccountName, r: RateLimit): void {
    void account; void r;
    throw new Error('not implemented');
  }

  /** u = max(local weighted / weighted_tokens per current window, server utilizations); Infinity while rejected. */
  level(account: AccountName): number {
    void account;
    throw new Error('not implemented');
  }

  /** The delay before this hook answer or turn (G438), with the rpm floor; called once per answer. */
  pacingMs(account: AccountName): number {
    void account;
    throw new Error('not implemented');
  }

  /** u ≥ levers.steer: the TemplateEngine's `steering` dep. */
  steering(account: AccountName): boolean {
    void account;
    throw new Error('not implemented');
  }

  /**
   * Unknown account (fail closed), rejection, hard cap, then slow start. An `ok` answer counts as
   * a start, so a caller calls it once per launch and only when it will launch on `ok`.
   */
  canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number } {
    void account;
    throw new Error('not implemented');
  }
}
