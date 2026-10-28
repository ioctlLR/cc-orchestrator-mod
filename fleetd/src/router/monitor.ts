// monitor: polls llama-router, keeps the endpoint's health and per-model views, the observations and the
// swap log (DESIGN §5 "llama-router", "Swap log", "Endpoint outage", §8 router.key; STEP-1-PLAN §2.7, §3 7b
// incl. the Gate, G23, G24, G27, G28). The rules are pinned in the header of test/router/monitor.test.ts.
//
// Two poll kinds: the /router poll reads status() and models(), the /status poll reads serverStatus(). Each
// starts with readRouterKey(keyFile) and makes no read at all when the key file fails its checks, since ESA's
// api_key_cmd would pass a malformed key straight into its Authorization header. A kind never overlaps
// itself: a tick while it is in flight is skipped and refresh() joins it. Time and timers come only from the
// injected Clock. The key is never put in a log line, a health message, an issue or an error.

import { EventEmitter } from 'node:events';
import { RouterAuthError, RouterError, type RouterClient, type RouterStatus, type ServerModel } from 'external-subagents/core';
import type { FleetConfig } from '../config/types.ts';
import type { Store } from '../store/store.ts';
import type { SwapRow } from '../store/endpoints.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { buildViews, type ModelView } from './discovery.ts';
import { readRouterKey } from './router-key.ts';
import { parseStatus, sanitizeModels, sanitizeRouter, type ServerStatus } from './status-types.ts';
import { SwapTracker } from './swaps.ts';

export type { ModelView } from './discovery.ts';

export type RouterReads = Pick<RouterClient, 'status' | 'serverStatus' | 'models'>;

export type EndpointHealth =
  | { state: 'up' }
  | { state: 'down'; reason: 'unreachable' | 'bad_response'; message: string }
  | { state: 'config_error'; reason: 'auth' | 'key_missing' | 'key_mode'; message: string };

export interface EndpointView {
  endpoint: 'llama-router';
  health: EndpointHealth;
  since: number;
  gpus: Record<string, string>;
  models: Record<string, ModelView>;
  observedAt: number;
}

export interface RouterMonitorDeps {
  reads: RouterReads;
  keyFile: string;
  config: () => FleetConfig;
  store: Store;
  clock: Clock;
}

const ENDPOINT = 'llama-router';
const ISSUE_KEY = 'router-key';
const DAY_MS = 86_400_000;
const DEFAULTS = { router_poll_ms: 15_000, status_poll_ms: 5_000, down_after: 2 };
const DEFAULT_RETENTION_DAYS = 30;
const PRUNE_EVERY_MS = 3_600_000;

/** A read kind, each with its own failure count toward down_after. */
type ReadKind = 'router' | 'status' | 'models';
type DownReason = 'unreachable' | 'bad_response';
interface Failure { reason: DownReason; message: string; seq: number }

function positive(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Replaces every occurrence of the key in s (defence in depth: ESA's messages are not ours to vouch for). */
function redact(s: string, key: string | null): string {
  return key ? s.split(key).join('[redacted]') : s;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameHealth(a: EndpointHealth, b: EndpointHealth): boolean {
  return a.state === b.state && (a.state === 'up' || (b.state !== 'up' && a.reason === b.reason));
}

export class RouterMonitor extends EventEmitter<{ change: [EndpointView]; health: [EndpointHealth]; swap: [SwapRow] }> {
  readonly #reads: RouterReads;
  readonly #keyFile: string;
  readonly #config: () => FleetConfig;
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #swaps: SwapTracker;

  #health: EndpointHealth = { state: 'down', reason: 'unreachable', message: 'llama-router: not polled yet' };
  #assessed = false;
  #since: number;
  #gpus: Record<string, string> = {};
  #models: Record<string, ModelView> = {};
  #observedAt = 0;

  #router: RouterStatus | null = null;
  #status: ServerStatus | null = null;
  #modelList: ServerModel[] | null = null;
  #anySuccess = false;
  #configError: Extract<EndpointHealth, { state: 'config_error' }> | null = null;
  #authKind: ReadKind | null = null;
  /** The read kinds that must each succeed once before a job-reported auth clears (all three, at first). */
  #jobAuth: Set<ReadKind> | null = null;
  readonly #fails: Record<ReadKind, number> = { router: 0, status: 0, models: 0 };
  readonly #lastFail: Partial<Record<ReadKind, Failure>> = {};
  #seq = 0;
  #lastPruneAt: number | null = null;

  #inflight: { router: Promise<void> | null; status: Promise<void> | null } = { router: null, status: null };
  #timers: TimerHandle[] = [];

  constructor(deps: RouterMonitorDeps) {
    super();
    this.#reads = deps.reads;
    this.#keyFile = deps.keyFile;
    this.#config = deps.config;
    this.#store = deps.store;
    this.#clock = deps.clock;
    this.#swaps = new SwapTracker(deps.store.endpoints, ENDPOINT);
    this.#since = deps.clock.now();
  }

  /** Polls both kinds now, then each at its own cadence (endpoints.json `monitor`). A second start() is a no-op. */
  start(): void {
    if (this.#timers.length > 0) return;
    const m = this.#monitorConfig();
    this.#timers.push(
      this.#clock.setInterval(() => void this.#pollRouter(), m.router_poll_ms),
      this.#clock.setInterval(() => void this.#pollStatus(), m.status_poll_ms),
    );
    void this.#pollRouter();
    void this.#pollStatus();
  }

  /**
   * Clears every timer at once; safe twice or before start(). A read in flight settles without re-arming
   * anything, and the promise resolves once it has (never rejects), so a caller can close the store after.
   */
  async stop(): Promise<void> {
    for (const t of this.#timers) this.#clock.clearInterval(t);
    this.#timers = [];
    await Promise.all([this.#inflight.router, this.#inflight.status]);
  }

  /** Reads both kinds (joining a read already in flight) and resolves with the view. Never rejects. */
  async refresh(): Promise<EndpointView> {
    await Promise.all([this.#pollRouter(), this.#pollStatus()]);
    return this.view();
  }

  view(): EndpointView {
    return {
      endpoint: ENDPOINT,
      health: this.#health,
      since: this.#since,
      gpus: this.#gpus,
      models: this.#models,
      observedAt: this.#observedAt,
    };
  }

  /** True exactly when the health is 'up': local launches are allowed only then (DESIGN §5 "Endpoint outage"). */
  canLaunch(): boolean {
    return this.#health.state === 'up';
  }

  /**
   * Told by ESA (1c) of a local job's ending: an 'auth' report is a config_error at once, a 'router' report
   * counts as a failed poll of every read kind, and a 'harness' one is not an endpoint fault. A report makes
   * no router read and arms no timer: polling keeps its normal cadence (§5).
   */
  reportJobError(e: { class: 'router' | 'auth' | 'harness'; message: string }): void {
    if (e.class === 'harness') return;
    const k = readRouterKey(this.#keyFile);
    if (e.class === 'auth') {
      // With the key file missing or wrong-moded the key gate's error stands: the next poll would restore it.
      if (!k.ok) return;
      this.#configError = {
        state: 'config_error',
        reason: 'auth',
        message: `llama-router rejected the key in ${this.#keyFile}; run: fleet router-key set ${this.#keyFile}, then restart fleetd`,
      };
      this.#authKind = null;
      this.#jobAuth = new Set<ReadKind>(['router', 'status', 'models']);
    } else {
      // Counted only: a job's router failure is no evidence about the key, so it never clears an auth error.
      for (const kind of ['router', 'status', 'models'] as const) this.#countFail(kind, 'unreachable', redact(e.message, k.ok ? k.key : null));
    }
    this.#safely('health assessment', () => this.#assess());
  }

  #monitorConfig(): typeof DEFAULTS {
    let m: Partial<typeof DEFAULTS> | undefined;
    try {
      m = this.#config().endpoints['llama-router'].monitor;
    } catch {
      m = undefined;
    }
    return {
      router_poll_ms: positive(m?.router_poll_ms, DEFAULTS.router_poll_ms),
      status_poll_ms: positive(m?.status_poll_ms, DEFAULTS.status_poll_ms),
      down_after: positive(m?.down_after, DEFAULTS.down_after),
    };
  }

  #pollRouter(): Promise<void> {
    this.#inflight.router ??= this.#guarded('router', async (key) => {
      const [st, md] = await Promise.allSettled([this.#reads.status(), this.#reads.models()]);
      this.#observedAt = this.#clock.now();
      this.#settle('router', st, key, (body) => {
        const r = sanitizeRouter(body);
        this.#store.endpoints.observe(ENDPOINT, 'router', r);
        this.#router = r;
        this.#gpus = { ...r.gpu_status };
      });
      this.#settle('models', md, key, (body) => {
        const list = sanitizeModels(body);
        this.#store.endpoints.observe(ENDPOINT, 'models', list);
        this.#modelList = list;
      });
    }).finally(() => {
      this.#inflight.router = null;
    });
    return this.#inflight.router;
  }

  #pollStatus(): Promise<void> {
    // A /status poll that yields no snapshot (key gate failed, read failed, body rejected) is a missed poll:
    // the tracker is told, so a swap that spanned it takes no load-time sample.
    let snapshot = false;
    this.#inflight.status ??= this.#guarded('status', async (key) => {
      const [st] = await Promise.allSettled([this.#reads.serverStatus()]);
      this.#observedAt = this.#clock.now();
      let swaps: SwapRow[] = [];
      this.#settle('status', st, key, (body) => {
        const parsed = parseStatus(body);
        if (!parsed.ok) throw new Error(parsed.message);
        const s = parsed.value;
        // Compact: per-slot replica stats are dropped (they are large and change every poll).
        this.#store.endpoints.observe(ENDPOINT, 'status', { gpu_status: s.gpu_status, models: s.models });
        this.#status = s;
        this.#gpus = { ...s.gpu_status };
        const resident = Object.fromEntries(Object.entries(s.models).filter(([, m]) => m.state === 'ready').map(([id, m]) => [id, [...m.gpus]]));
        swaps = this.#swaps.observe({ at: this.#clock.now(), gpus: s.gpu_status, resident });
        snapshot = true;
      });
      for (const row of swaps) {
        log('info', 'router swap', { endpoint: ENDPOINT, gpu: row.gpu, model_left: row.model_left, model_loaded: row.model_loaded, ms: (row.ended_at ?? row.started_at) - row.started_at });
        this.#safely('swap listener', () => this.emit('swap', row));
      }
    }).finally(() => {
      if (!snapshot) this.#safely('swap tracker', () => this.#swaps.missedPoll());
      this.#inflight.status = null;
    });
    return this.#inflight.status;
  }

  /**
   * The key gate, then the reads, then the views, the prune and the assessment; never rejects. A throw while
   * building the views from this poll's reads is a bad_response failure of the poll's kind.
   */
  async #guarded(kind: 'router' | 'status', reads: (key: string) => Promise<void>): Promise<void> {
    const k = readRouterKey(this.#keyFile);
    if (!k.ok) {
      // The key-file error replaces any auth error, job-reported or polled, and its clearing rules with it.
      this.#configError = { state: 'config_error', reason: k.reason, message: k.message };
      this.#authKind = null;
      this.#jobAuth = null;
    } else {
      if (this.#configError && this.#configError.reason !== 'auth') this.#configError = null;
      try {
        await reads(k.key);
      } catch (error) {
        this.#failedWith(kind, 'bad_response', redact(errorText(error), k.key));
      }
      try {
        this.#rebuild();
      } catch (error) {
        this.#failedWith(kind, 'bad_response', redact(errorText(error), k.key));
      }
    }
    this.#safely('observation prune', () => this.#prune());
    this.#safely('health assessment', () => this.#assess());
    this.#safely('change listener', () => this.emit('change', this.view()));
  }

  /** A read's outcome: apply() turns a body into state; its throw is that kind's bad_response failure. */
  #settle<T>(kind: ReadKind, result: PromiseSettledResult<T>, key: string, apply: (body: T) => void): void {
    if (result.status === 'rejected') {
      this.#failed(kind, result.reason, key);
      return;
    }
    try {
      apply(result.value);
    } catch (error) {
      this.#failedWith(kind, 'bad_response', redact(errorText(error), key));
      return;
    }
    this.#succeeded(kind);
  }

  #safely(what: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      // Error text here comes from fleetd's own store and listeners, never from a router read.
      log('error', `router monitor: ${what} failed`, { endpoint: ENDPOINT, error: errorText(error) });
    }
  }

  #succeeded(kind: ReadKind): void {
    this.#fails[kind] = 0;
    this.#anySuccess = true;
    if (this.#jobAuth) {
      // A job-reported auth clears only once every read kind has succeeded since the report.
      this.#jobAuth.delete(kind);
      if (this.#jobAuth.size === 0) {
        this.#jobAuth = null;
        this.#configError = null;
        this.#authKind = null;
      }
      return;
    }
    this.#clearAuth(kind);
  }

  /** An auth error is cleared only by the read kind that raised it: a key lacking scope for /router
   * (403 insufficient_scope) must not be cleared by a /v1/models success in the same poll. A job-reported
   * auth is cleared by #succeeded once all three kinds have succeeded, not by one kind. */
  #clearAuth(kind: ReadKind): void {
    if (this.#jobAuth) return;
    if (this.#configError?.reason === 'auth' && this.#authKind === kind) {
      this.#configError = null;
      this.#authKind = null;
    }
  }

  #failed(kind: ReadKind, error: unknown, key: string): void {
    if (error instanceof RouterAuthError) {
      const status = error.status === undefined ? '' : ` (HTTP ${error.status})`;
      this.#configError = {
        state: 'config_error',
        reason: 'auth',
        message: `llama-router rejected the key in ${this.#keyFile}${status}; run: fleet router-key set ${this.#keyFile}, then restart fleetd`,
      };
      this.#authKind = kind;
      // While a job-reported auth is pending, this kind must succeed again before it clears.
      this.#jobAuth?.add(kind);
      return;
    }
    const reason: DownReason = error instanceof RouterError && error.status !== undefined ? 'bad_response' : 'unreachable';
    this.#failedWith(kind, reason, redact(errorText(error), key));
  }

  /** A failure that is not an auth error: counts toward down_after, and a key the router rejected is no longer the cause. */
  #failedWith(kind: ReadKind, reason: DownReason, message: string): void {
    this.#clearAuth(kind);
    this.#countFail(kind, reason, message);
  }

  /** One failure of a read kind toward down_after. */
  #countFail(kind: ReadKind, reason: DownReason, message: string): void {
    this.#fails[kind] += 1;
    this.#lastFail[kind] = { reason, message, seq: ++this.#seq };
  }

  /** The health from the counts and the latest results; a transition is written, emitted and logged once. */
  #assess(): void {
    let next: EndpointHealth | null = null;
    if (this.#configError) {
      next = this.#configError;
    } else {
      const downAfter = this.#monitorConfig().down_after;
      let latest: Failure | undefined;
      for (const k of ['router', 'status', 'models'] as const) {
        const f = this.#lastFail[k];
        if (this.#fails[k] >= downAfter && f && (!latest || f.seq > latest.seq)) latest = f;
      }
      if (latest) next = { state: 'down', reason: latest.reason, message: latest.message };
      else if (this.#anySuccess) next = { state: 'up' };
    }
    if (!next) return;   // nothing assessed yet: the placeholder stays
    if (this.#assessed && sameHealth(this.#health, next)) return;
    this.#assessed = true;
    this.#health = next;
    this.#since = this.#clock.now();
    if (next.state === 'up') this.#store.endpoints.setState(ENDPOINT, 'up');
    else this.#store.endpoints.setState(ENDPOINT, next.state, next.reason, next.message);
    log(next.state === 'up' ? 'info' : 'warn', 'router health', {
      endpoint: ENDPOINT, state: next.state, ...(next.state === 'up' ? {} : { reason: next.reason, message: next.message }),
    });
    // Entering config_error, or a new reason within it (key_missing → auth, say), raises or updates the issue.
    if (next.state === 'config_error') this.#raiseKeyIssue(next);
    if (next.state === 'up') this.#resolveKeyIssue();
    this.emit('health', next);
  }

  #engineer(): string | undefined {
    for (const [name, a] of this.#config().accounts) if (a.engineer) return name;
    return undefined;
  }

  #raiseKeyIssue(h: Extract<EndpointHealth, { state: 'config_error' }>): void {
    const account = this.#engineer();
    if (account === undefined) return;
    const what = h.reason === 'auth' ? 'rejected by the router' : h.reason === 'key_mode' ? 'readable by others' : 'missing or unusable';
    this.#store.issues.raise({
      account,
      kind: 'router_key',
      standalone_key: ISSUE_KEY,
      retitle: true,   // the title names the current fault (G415 keeps titles only by default)
      title: `Router key ${this.#keyFile} is ${what}`,
      text: h.message,
    });
  }

  #resolveKeyIssue(): void {
    const account = this.#engineer();
    if (account === undefined) return;
    for (const i of this.#store.issues.open(account)) if (i.standalone_key === ISSUE_KEY) this.#store.issues.resolve(i.id);
  }

  /** Deletes observations older than retention_days; at most once an hour (the first poll always). */
  #prune(): void {
    const now = this.#clock.now();
    if (this.#lastPruneAt !== null && now - this.#lastPruneAt < PRUNE_EVERY_MS) return;
    this.#lastPruneAt = now;
    let days = DEFAULT_RETENTION_DAYS;
    try {
      days = positive(this.#config().policy.retention_days, DEFAULT_RETENTION_DAYS);
    } catch {
      // keep the default
    }
    this.#store.endpoints.pruneObservations(ENDPOINT, now - days * DAY_MS);
  }

  #rebuild(): void {
    if (!this.#router && !this.#status && !this.#modelList) return;   // no read has succeeded: no views yet
    this.#models = buildViews({ models: this.#modelList ?? [], router: this.#router, status: this.#status, cfg: this.#config() });
  }
}
