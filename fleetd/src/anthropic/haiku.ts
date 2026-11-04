// Sub-item 4i: the Haiku one-shot (STEP-2-PLAN §2.8 4i, §3 Item 4 → 4i; DESIGN §7 Haiku calls, §11a; SPIKE §14
// items 1, 3, 5; G432, G436, G441, G449, G461, G464). The contract, rule by rule, is the header of
// test/anthropic/haiku.test.ts. STUB: the types are the seam; haiku() is not implemented.
//
// haiku(): one tool-less `claude -p` process on DESIGN §11a's line minus `--plugin-dir`, `pluginConfigs` and the git
// env (G449), with `--tools ""`, `--max-turns 1`, `--model` from the `haiku` agent type (else "haiku"), the
// assembled input (`system`) as the system prompt file and `user` as the one turn. The token reaches the process
// only through netLineSecret's fd-3 payload. It is not an attempt: no attempts or sessions row, no engine event, no
// WorkerEvent; usage, rate and cost go to the meter only. Every failure resolves a typed HaikuResult; haiku() never
// rejects and nothing it returns or logs carries the token. The call's dir, `<workers>/haiku/<id>/` (G441), is
// removed when the call ends, whatever the ending, with the engine's transcript inside it.
//
// Seams changed from §2.8's sketch (gaps listed in the test header):
// - HaikuDeps is new here (§2.8 names it only): paths, config, clock, egress (`Pick<EgressProxy, 'open'>`), meter
//   (HaikuMeter: 4g's record/rate/canStart plus 4h's cost), claudeBin, down, and test seams spawn, log, home, newId;
//   no gate, engine, store, modDir or treeHash (a call is not an attempt and has no mod);
// - HaikuResult's error gains 'no-token' (no or a refused token file), 'refused' (the meter's canStart, with its
//   `until`) and 'config' (a G432 initialize check failed), beside §2.8's outage, auth, rate, harness, timeout;
// - launch.ts's buildLine cannot build this line as committed (it always adds `--plugin-dir`, `pluginConfigs`, the
//   mod dir bind, and lays out G441's attempt paths from a LaunchSpec); the implementer extends buildLine or adds a
//   sibling builder in launch.ts (proposed: extend, one line builder).

import type { ChildProcess } from 'node:child_process';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import type { EgressProxy } from '../egress/proxy.ts';
import type { Clock } from '../util/clock.ts';
import type { AnthropicDown } from './backend.ts';
import type { ControlLog } from './control.ts';
import type { RateLimit, Usage } from './frames.ts';

/** Default `timeoutMs` (STEP-2-PLAN 4i): SIGTERM this long after the spawn. */
export const HAIKU_TIMEOUT_MS = 60_000;
/** SIGKILL this long after the timeout's SIGTERM (G444's figure). */
export const HAIKU_KILL_AFTER_MS = 5_000;
/** The model when the config has no `haiku` agent type. */
export const HAIKU_MODEL = 'haiku';
/** The agent type whose `model` a call uses. */
export const HAIKU_TYPE = 'haiku';
/** Under `<workers>/`: each call's dir is `<workers>/haiku/<id>/` (G441). */
export const HAIKU_DIR = 'haiku';
/** The deny every hook_callback gets (`--tools ""` offers nothing; any callback is a fault). */
export const HAIKU_DENY = 'fleet: a Haiku call has no tools; denied (claude.haiku)';

/** What a call needs of 4g's AnthropicMeter (and 4h's `cost`, G461). */
export interface HaikuMeter {
  record(account: AccountName, u: Usage): void;
  rate(account: AccountName, r: RateLimit): void;
  cost(account: AccountName, usd: number): void;
  canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number };
}

export type HaikuSpawn = (argv: string[], payload: Buffer, o: { cwd: string; stdio: 'pipe' }) => ChildProcess;

export interface HaikuDeps {
  paths: Paths;
  config: () => FleetConfig;
  /** Every timer of the call (the timeout, the kill, initialize's 30 s) is this clock's. */
  clock: Clock;
  egress: Pick<EgressProxy, 'open'>;
  meter: HaikuMeter;
  claudeBin: string;
  /** The account's Anthropic down state (G439), as 4h reports it: api, auth, config, or rate until a time. */
  down: (account: AccountName, why: AnthropicDown) => void;
  /** Default 4a's spawnSandboxed; tests: 4c's fakeClaudeSpawn (no bwrap). */
  spawn?: HaikuSpawn;
  /** Default util/log.ts's `log`; every line passes redact() with the account's token forms first. */
  log?: ControlLog;
  /** The sandbox's $HOME (buildLine's `home`). */
  home?: string;
  /** The call's id (its dir and egress box name); default crypto.randomUUID(). */
  newId?: () => string;
}

export interface HaikuInput {
  account: AccountName;
  purpose: 'digest' | 'choose' | 'summarize';
  /** The assembled input (DESIGN §7), written as the system prompt file exactly as given. */
  system: string;
  /** The one user turn. */
  user: string;
  /** Default HAIKU_TIMEOUT_MS. */
  timeoutMs?: number;
}

export type HaikuError = 'outage' | 'auth' | 'rate' | 'harness' | 'timeout' | 'no-token' | 'refused' | 'config';

export type HaikuResult =
  | { ok: true; text: string; usage: Usage[] }
  | { ok: false; error: HaikuError; reason: string; until?: number };

/** One Haiku call (see the header). Never rejects. */
export async function haiku(_d: HaikuDeps, _i: HaikuInput): Promise<HaikuResult> {
  throw new Error('haiku: not implemented (4i stub)');
}
