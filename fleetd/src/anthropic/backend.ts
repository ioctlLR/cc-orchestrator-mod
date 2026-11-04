// Sub-item 4h: ClaudeBackend, Anthropic agents as sandboxed `claude -p` processes (STEP-2-PLAN §1 "Anthropic seams",
// §2.1, §2.8 4h, §3 Item 4 → 4h; DESIGN §4 Loop detection and stopping, §5 Anthropic and Endpoint outage, §6
// Anthropic agents, §11a, §13's 2.1.318 block; G432–G465). The contract, rule by rule, is the header of
// test/anthropic/backend.test.ts (launch, hooks, events, usage, tokens), backend-endings.test.ts (outcomes and
// endings) and backend-stop.test.ts (stop, cancel, hold). Stub: the implementer fills it in.
//
// It composes: readToken (4f) per launch; launch.ts's buildLine (the line, the egress box, the session dirs); the
// spawn seam (4a's spawnSandboxed in production, 4c's fakeClaudeSpawn in tests); 4b's StreamReader over stdout;
// 4e's ControlHost over stdin (initialize first, every hook_callback to the gate, pacing from the meter); the gate
// (4d maps the `mcp__fleet__` names); 4g's meter; its own LoopDetector per launch and the ledger's active time, as
// EsaBackend does.
//
// Seams changed from §2.8's sketch (gaps listed in the test headers):
// - `egress` is `Pick<EgressProxy, 'open'>` and `meter` is ClaudeMeter: 4g's AnthropicMeter plus `cost` (G461, added
//   to usage.ts by 4h's implementer);
// - `log` added (every line redacted with the account's token forms), `home` added (passed to buildLine);
// - `spawn` is typed by its signature (spawnSandboxed's without the `bwrap` option).

import type { ChildProcess } from 'node:child_process';
import type { AgentBackend, AttemptHandle, LaunchSpec, WorkerEvent } from '../backends/types.ts';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import type { EgressProxy } from '../egress/proxy.ts';
import type { PolicyGate } from '../policy/gate.ts';
import type { Store } from '../store/store.ts';
import type { TemplateEngine } from '../templates/engine.ts';
import type { Clock } from '../util/clock.ts';
import type { TreeHashFn } from '../watch/loops.ts';
import type { ControlLog } from './control.ts';
import type { RateLimit, Usage } from './frames.ts';

export type AnthropicDown = { kind: 'api' | 'auth' | 'config'; reason: string } | { kind: 'rate'; until: number };

/** What the backend needs of 4g's AnthropicMeter; `cost` is G461's (added in 4h). */
export interface ClaudeMeter {
  record(account: AccountName, u: Usage): void;
  rate(account: AccountName, r: RateLimit): void;
  pacingMs(account: AccountName): number;
  /** One turn's cost in USD, added to the account's day total (G461). */
  cost(account: AccountName, usd: number): void;
}

export type SpawnFn = (argv: string[], payload: Buffer, o: { cwd: string; stdio: 'pipe' }) => ChildProcess;

export interface ClaudeBackendDeps {
  gate: PolicyGate;
  engine: Pick<TemplateEngine, 'handle'>;
  store: Store;
  config: () => FleetConfig;
  paths: Paths;
  /** Every timer of the backend and its ControlHost is this clock's (G435, G444). */
  clock: Clock;
  egress: Pick<EgressProxy, 'open'>;
  meter: ClaudeMeter;
  emit: (e: WorkerEvent) => void;
  treeHash: TreeHashFn;
  claudeBin: string;
  modDir: string;
  /** The account's Anthropic down state (G439): api, auth, config, or rate until a time. */
  down: (account: AccountName, why: AnthropicDown) => void;
  /** Default 4a's spawnSandboxed; tests: 4c's fakeClaudeSpawn (no bwrap). */
  spawn?: SpawnFn;
  /** Default util/log.ts's `log`; every line passes redact() with the account's token forms first. */
  log?: ControlLog;
  /** The sandbox's $HOME (buildLine's `home`). */
  home?: string;
}

/** G435: after the outcome's turn ends and stdin is closed, SIGTERM this long after, SIGKILL KILL_AFTER_TERM_MS later. */
export const OUTCOME_TERM_MS = 10_000;
/** G444: SIGKILL this long after SIGTERM. */
export const KILL_AFTER_TERM_MS = 5_000;
/** G458: stream frames kept per session for G445's fallback. */
export const MAX_FRAMES = 2000;
/** G458: stderr kept per session (redacted) for the attempt's log on a crash. */
export const STDERR_KEEP = 64 * 1024;
/** G435: the nudge turn's text for a producer and for a check. */
export const NUDGE_PRODUCE = 'End with fleet_handoff (or fleet_ask or fleet_escalate): your turn ended with no outcome.';
export const NUDGE_CHECK = 'End with fleet_verdict (or fleet_answer or fleet_escalate): your turn ended with no outcome.';
/** G444: the handoff request written at priority "now", and the reason a pending call is denied with. */
export const STOP_TURN = 'Stop now and call fleet_handoff with what you have done and what is left.';
export const STOP_DENY = 'stop now and call fleet_handoff';

/** launch() refused before anything ran: no token, a refused token file, or a type it cannot launch (G457). Never
 *  carries the token. */
export class ClaudeLaunchError extends Error {
  readonly code: 'no-token' | 'token-file' | 'mcp' | 'line';
  readonly account: AccountName;
  constructor(code: 'no-token' | 'token-file' | 'mcp' | 'line', account: AccountName, message: string) {
    super(message);
    this.name = 'ClaudeLaunchError';
    this.code = code;
    this.account = account;
  }
}

export class ClaudeBackend implements AgentBackend {
  readonly kind = 'claude' as const;

  constructor(d: ClaudeBackendDeps) {
    void d;
  }

  /** Reads the token (refusing launch without it), builds the line, spawns, initializes (G432), writes the first
   *  turn at `next`, and resolves the handle; a G432 failure resolves an ended handle after the engine's `outage`. */
  launch(spec: LaunchSpec): Promise<AttemptHandle> {
    void spec;
    throw new Error('not implemented');
  }

  live(): AttemptHandle[] {
    throw new Error('not implemented');
  }

  /** The account's token file is present and passes 4f's checks (its content is read at launch). */
  hasToken(account: AccountName): boolean {
    void account;
    throw new Error('not implemented');
  }
}
