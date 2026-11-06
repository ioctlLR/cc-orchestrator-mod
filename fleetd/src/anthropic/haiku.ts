// Sub-item 4i: the Haiku one-shot (STEP-2-PLAN §2.8 4i, §3 Item 4 → 4i; DESIGN §7 Haiku calls, §11a; SPIKE §14
// items 1, 3, 5; G432, G436, G441, G449, G461, G464). The contract, rule by rule, is the header of
// test/anthropic/haiku.test.ts.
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
// - the line is launch.ts's buildHaikuLine, a sibling of buildLine over the same command, env, bind and mask parts
//   (buildLine's own output unchanged); the call's dir is `<workers>/haiku/<id>/{config/,prompt.md,cwd/}`.

import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { Writable } from 'node:stream';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import type { EgressProxy } from '../egress/proxy.ts';
import { defaultRealpath } from '../policy/paths.ts';
import { spawnSandboxed } from '../sandbox/spawn.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log as defaultLog } from '../util/log.ts';
import { AUTH_TEXT, rateUntil, type AnthropicDown } from './backend.ts';
import { ControlHost, type ControlLog, type HookAnswer, type HookCall, type InitializeResult } from './control.ts';
import type { RateLimit, StreamFact, Usage } from './frames.ts';
import { buildHaikuLine, HAIKU_SUBDIR, type HaikuLine } from './launch.ts';
import { redact, redactValue, secretForms } from './redact.ts';
import { StreamReader } from './stream.ts';
import { readToken } from './token.ts';

/** Default `timeoutMs` (STEP-2-PLAN 4i): SIGTERM this long after the spawn. */
export const HAIKU_TIMEOUT_MS = 60_000;
/** SIGKILL this long after the timeout's SIGTERM (G444's figure). */
export const HAIKU_KILL_AFTER_MS = 5_000;
/** The model when the config has no `haiku` agent type. */
export const HAIKU_MODEL = 'haiku';
/** The agent type whose `model` a call uses. */
export const HAIKU_TYPE = 'haiku';
/** Under `<workers>/`: each call's dir is `<workers>/haiku/<id>/` (G441). */
export const HAIKU_DIR = HAIKU_SUBDIR;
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


/** G458's figure: stderr kept (redacted) for the log line of a call that ended with no result. */
const STDERR_KEEP = 64 * 1024;

/** One Haiku call (see the header). Never rejects. */
export async function haiku(d: HaikuDeps, i: HaikuInput): Promise<HaikuResult> {
  let secrets: readonly string[] = [];
  const sink = d.log ?? defaultLog;
  const logFn: ControlLog = (level, msg, fields) => {
    try {
      sink(level, redact(String(msg), secrets), fields === undefined ? undefined : redactValue(fields, secrets));
    } catch { /* a logger must never break a call */ }
  };
  try {
    return await oneCall(d, i, logFn, (s) => { secrets = s; });
  } catch (e) {
    // Every path below resolves on its own; this is the last guard of "never rejects".
    logFn('error', 'claude.haiku: the call failed inside fleetd', { error: errText(e) });
    return failure('harness', 'the Haiku call failed inside fleetd', secrets);
  }
}

function failure(error: HaikuError, reason: string, secrets: readonly string[], until?: number): HaikuResult {
  return { ok: false, error, reason: redact(reason, secrets), ...(until !== undefined && Number.isFinite(until) ? { until } : {}) };
}

async function oneCall(d: HaikuDeps, i: HaikuInput, log: ControlLog, setSecrets: (s: readonly string[]) => void): Promise<HaikuResult> {
  const account = i.account;
  // The token first: nothing is asked, opened, spawned or written without it (H7).
  let token: string | undefined;
  try {
    token = readToken(d.paths, account);
  } catch (e) {
    // readToken's errors name the account and the check, never the file's content.
    const msg = e instanceof Error ? e.message : `the token file for account ${account} could not be read`;
    return failure('no-token', /fleet token set/.test(msg) ? msg : `${msg}; run \`fleet token set ${account}\``, []);
  }
  if (token === undefined) return failure('no-token', `no Anthropic token for account ${account}: run \`fleet token set ${account}\``, []);
  const secrets = secretForms(token);
  setSecrets(secrets);
  log('info', 'claude.haiku: a call', { account, purpose: i.purpose });

  // Asked exactly once per call, before anything is opened (G460: an ok answer counts a start).
  let can: ReturnType<HaikuMeter['canStart']>;
  try {
    can = d.meter.canStart(account);
  } catch (e) {
    log('error', 'claude.haiku: the meter failed on canStart', { account, error: errText(e) });
    return failure('harness', 'the meter could not answer whether the call may start', secrets);
  }
  if (!can.ok) {
    log('info', 'claude.haiku: the meter refused the call', { account, purpose: i.purpose, reason: can.reason });
    return failure('refused', String(can.reason), secrets, can.until);
  }

  // The `haiku` type's model and effort (its system_prompt_file is not used: the caller assembles `system`).
  let model = HAIKU_MODEL;
  let effort: string | undefined;
  try {
    const t = d.config().agents.get(HAIKU_TYPE);
    if (typeof t?.model === 'string' && t.model !== '') model = t.model;
    if (typeof t?.effort === 'string' && t.effort !== '') effort = t.effort;
  } catch (e) {
    log('warn', 'claude.haiku: the config could not be read; the default model', { error: errText(e) });
  }

  let home = d.home;
  if (home === undefined) {
    home = os.homedir();
    try { home = defaultRealpath(home); } catch { /* the lexical path then */ }
  }
  const id = (d.newId ?? randomUUID)();
  let line: HaikuLine;
  try {
    line = await buildHaikuLine({
      id, model, ...(effort !== undefined ? { effort } : {}), system: i.system, token, paths: d.paths,
      claudeBin: d.claudeBin, egress: d.egress, home,
    });
  } catch (e) {
    log('error', 'claude.haiku: the line could not be built', { account, purpose: i.purpose, error: errText(e) });
    return failure('harness', `the Haiku line could not be built: ${errText(e)}`, secrets);
  }

  const spawn: HaikuSpawn = d.spawn ?? ((argv, payload, o) => spawnSandboxed(argv, payload, o));
  let child: ChildProcess;
  try {
    child = spawn(line.argv, line.payload, { cwd: line.cwd, stdio: 'pipe' });
  } catch (e) {
    log('error', 'claude.haiku: the process could not be spawned', { account, purpose: i.purpose, error: errText(e) });
    await release(line, log);
    return failure('harness', `the Haiku process could not be spawned: ${errText(e)}`, secrets);
  }
  try {
    return await run(d, i, { line, child, secrets, log });
  } catch (e) {
    // Nothing in run() throws today; if it ever does after the spawn, the child and the call's dir and box go too.
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    await release(line, log);
    return failure('harness', `the Haiku call failed: ${errText(e)}`, secrets);
  }
}

/** The call's dir (with the engine's transcript) removed, then its egress box closed. Never throws. */
async function release(line: HaikuLine, log: ControlLog): Promise<void> {
  try { fs.rmSync(line.dir, { recursive: true, force: true }); } catch (e) {
    log('error', 'claude.haiku: removing the call dir failed', { error: errText(e) });
  }
  try { await line.proxy.close(); } catch (e) {
    log('warn', 'claude.haiku: closing the egress box failed', { error: errText(e) });
  }
}

/** The process, from spawn to gone; resolves only once it has exited and everything is released (H5). */
function run(d: HaikuDeps, i: HaikuInput, o: { line: HaikuLine; child: ChildProcess; secrets: readonly string[]; log: ControlLog }): Promise<HaikuResult> {
  const { line, child, secrets, log } = o;
  const account = i.account;
  const timers = new Set<TimerHandle>();
  const hooked = new Set<string>();
  const refused = new Set<string>();
  let ending: HaikuResult | undefined;
  let gone = false;
  let eof = false;
  let termSent = false;
  let retried = false;
  let rejected: RateLimit | undefined;
  let costCharged = 0;
  let stderr = '';
  let stderrCut = false;
  let resolve!: (r: HaikuResult) => void;
  const done = new Promise<HaikuResult>((res) => { resolve = res; });

  const end = (r: HaikuResult): void => { if (ending === undefined) ending = r; };
  const fail = (error: HaikuError, reason: string, until?: number): void => end(failure(error, reason, secrets, until));
  const setTimer = (fn: () => void, ms: number): void => {
    const t = d.clock.setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
  };
  const signal = (sig: NodeJS.Signals): void => {
    try { child.kill(sig); } catch (e) { log('warn', `claude.haiku: sending ${sig} failed`, { error: errText(e) }); }
  };
  /** SIGTERM, then SIGKILL HAIKU_KILL_AFTER_MS later if the process lingers. */
  const terminate = (): void => {
    if (gone || termSent) return;
    termSent = true;
    signal('SIGTERM');
    setTimer(() => { if (!gone) signal('SIGKILL'); }, HAIKU_KILL_AFTER_MS);
  };
  const kill = (): void => { if (!gone) signal('SIGKILL'); };
  const down = (why: AnthropicDown): void => {
    try { d.down(account, why); } catch (e) { log('error', 'claude.haiku: marking the account down failed', { error: errText(e) }); }
  };
  /** G432: the line is not what fleetd launched: down config, killed. */
  const configFault = (why: string): void => {
    log('error', `claude.haiku: ${why}; killing the process`, { account, purpose: i.purpose });
    if (ending === undefined) down({ kind: 'config', reason: why });
    fail('config', `the Haiku line failed a launch check: ${why}`);
    kill();
  };
  /** stdin closed (EOF ends -p); the call's own bound kills a process that lingers (H10). */
  const closeInput = (): void => {
    if (eof || gone) return;
    eof = true;
    host.close();
    try { child.stdin?.end(); } catch (e) { log('warn', 'claude.haiku: closing stdin failed', { error: errText(e) }); }
  };

  const host = new ControlHost({
    stdin: child.stdin as Writable,
    onHook: (c: HookCall): Promise<HookAnswer> => {
      // `--tools ""` offers nothing: any callback is a fault, denied at once (no gate exists for a call).
      log('warn', 'claude.haiku: a hook_callback on a tool-less line; denied', { account, purpose: i.purpose, tool: c.tool });
      return Promise.resolve({ allow: false, reason: HAIKU_DENY });
    },
    delay: () => 0,
    clock: d.clock,
    secrets,
    log,
  });
  const reader = new StreamReader({ attemptId: 0, session: 0, clock: d.clock, secrets });

  const onResult = (r: Extract<StreamFact, { kind: 'result' }>): void => {
    host.turnEnded();
    const v = r.costUsd;
    if (typeof v === 'number' && Number.isFinite(v)) {
      // G464: a cumulative total is charged as its difference from what this call was charged so far.
      const usd = r.costCumulative === true ? v - costCharged : v;
      if (Number.isFinite(usd) && usd > 0) costCharged += usd;
      try { d.meter.cost(account, usd); } catch (e) { log('error', 'claude.haiku: the meter refused a cost', { error: errText(e) }); }
    }
    const wasRejected = rejected;
    const wasRetried = retried;
    rejected = undefined;
    retried = false;
    if (ending === undefined) {
      if (!r.isError) {
        end({ ok: true, text: redact(r.text ?? '', secrets), usage: redactValue(r.usage ?? [], secrets) });
      } else {
        const text = `${r.errorText ?? ''}\n${r.text ?? ''}\n${r.apiError ?? ''}\n${(r.errors ?? []).join('\n')}`;
        if (wasRejected !== undefined) {
          const until = rateUntil(wasRejected, () => d.config(), account, d.clock.now());
          down({ kind: 'rate', until });
          fail('rate', 'the account is rate limited', until);
        } else if (r.syntheticError === 'authentication_failed' || AUTH_TEXT.test(text)) {
          down({ kind: 'auth', reason: 'the API refused the token (authentication); it needs renewing' });
          fail('auth', 'the API refused the token (authentication)');
        } else if (wasRetried || r.syntheticError !== undefined || r.apiError !== undefined || r.terminalReason === 'api_error') {
          down({ kind: 'api', reason: 'the Anthropic API could not be reached' });
          fail('outage', 'the Anthropic API could not be reached');
        } else {
          fail('harness', `the Haiku turn ended in an engine error (${r.subtype})`);
        }
      }
    }
    closeInput();
  };

  const onFact = (f: StreamFact): void => {
    switch (f.kind) {
      case 'control': {
        const fr = f.frame as unknown as Record<string, unknown>;
        const req = isObj(fr) && fr.type === 'control_request' && isObj(fr.request) ? fr.request : undefined;
        if (req !== undefined && req.subtype === 'hook_callback') {
          const input = isObj(req.input) ? req.input : undefined;
          const cid = typeof input?.tool_use_id === 'string' ? input.tool_use_id : typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;
          if (cid !== undefined && hooked.size < 2000) hooked.add(cid);
        }
        host.onControl(f.frame);
        return;
      }
      case 'usage':
        try { d.meter.record(account, f.usage); } catch (e) { log('error', 'claude.haiku: the meter refused a usage record', { error: errText(e) }); }
        return;
      case 'rate':
        try { d.meter.rate(account, f.rate); } catch (e) { log('error', 'claude.haiku: the meter refused a rate limit', { error: errText(e) }); }
        if (f.rate.status === 'rejected') rejected = f.rate;
        return;
      case 'retry':
        retried = true;
        log('info', 'claude.haiku: the engine retries an API request', { retry: f.attempt, error: f.error });
        return;
      case 'refusal':
        if (refused.size < 2000) refused.add(f.callId);
        return;
      case 'event':
        // G432/G467: a tool_result with no hook_callback seen for its call (and not the engine's own input refusal).
        // An empty callId (no tool_use_id) binds to no hooked call, so it trips the guard too (owner, 2026-11-06).
        if (f.event.type === 'result' && !hooked.has(f.event.callId) && !refused.has(f.event.callId)) {
          configFault('a tool_result arrived with no hook_callback seen for its call');
        }
        return;
      case 'result':
        onResult(f);
        return;
      case 'malformed':
        log('warn', 'claude.haiku: a malformed stream line', { line: f.line });
        return;
      default:
        return;
    }
  };
  const onFacts = (facts: StreamFact[]): void => {
    for (const f of facts) {
      try { onFact(f); } catch (e) { log('error', 'claude.haiku: handling a stream fact failed', { kind: f.kind, error: errText(e) }); }
    }
  };

  /** The process is gone (close, or a spawn that failed): once. */
  const onGone = (): void => {
    if (gone) return;
    gone = true;
    try { onFacts(reader.end()); } catch { /* end() never throws */ }
    host.close();
    for (const t of timers) d.clock.clearTimeout(t);
    timers.clear();
    if (ending === undefined) {
      let tail = stderr;
      if (stderrCut) tail = tail.slice(tail.indexOf('\n') + 1);
      tail = redact(tail, secrets).slice(-STDERR_KEEP);
      log('error', 'claude.haiku: the process ended with no result', { account, purpose: i.purpose, code: child.exitCode, signal: child.signalCode, stderr: tail });
      fail('harness', `the Haiku process ended with no result (${child.signalCode !== null ? `signal ${child.signalCode}` : `exit code ${String(child.exitCode)}`})`);
    }
    const r = ending!;
    release(line, log).then(() => resolve(r), () => resolve(r));
  };

  child.on('error', (e: Error) => {
    log('error', 'claude.haiku: the child process failed', { error: errText(e) });
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) onGone();
  });
  child.on('close', onGone);
  child.stdin?.on('error', (e: Error) => log('warn', 'claude.haiku: stdin failed', { error: errText(e) }));
  child.stdout?.on('error', (e: Error) => log('warn', 'claude.haiku: stdout failed', { error: errText(e) }));
  child.stderr?.on('error', (e: Error) => log('warn', 'claude.haiku: stderr failed', { error: errText(e) }));
  child.stdout?.on('data', (chunk: Buffer) => { if (!gone) onFacts(reader.push(chunk)); });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > 2 * STDERR_KEEP) { stderr = stderr.slice(-(STDERR_KEEP + 1024)); stderrCut = true; }
  });

  // H10: the call's bound, from the spawn.
  const ms = typeof i.timeoutMs === 'number' && Number.isFinite(i.timeoutMs) && i.timeoutMs > 0 && i.timeoutMs <= 2_147_483_647 ? i.timeoutMs : HAIKU_TIMEOUT_MS; // setTimeout fires at once past 2^31-1 ms
  setTimer(() => {
    if (gone) return;
    if (ending === undefined) {
      log('warn', 'claude.haiku: the call timed out; ending the process', { account, purpose: i.purpose, ms });
      fail('timeout', `the Haiku call did not finish in ${ms} ms`);
    }
    terminate();
  }, ms);

  let init: Promise<InitializeResult>;
  try { init = host.initialize(); } catch (e) { init = Promise.reject(e); }
  init.then((r) => {
    if (gone || ending !== undefined) return;
    const bad = !r.hooksApplied ? 'hooks_applied is not true'
      : r.tokenSource !== 'CLAUDE_CODE_OAUTH_TOKEN' ? `tokenSource is ${r.tokenSource ?? 'missing'}, not CLAUDE_CODE_OAUTH_TOKEN`
        : r.apiProvider !== 'firstParty' ? `apiProvider is ${r.apiProvider ?? 'missing'}, not firstParty` : undefined;
    if (bad !== undefined) { configFault(`initialize: ${bad}`); return; }
    try { host.turn(i.user, 'next'); } catch (e) {
      log('error', 'claude.haiku: writing the turn failed; killing the process', { error: errText(e) });
      fail('harness', 'the Haiku turn could not be written');
      kill();
    }
  }, (e: unknown) => {
    if (gone || ending !== undefined) return;
    // No answer within INITIALIZE_TIMEOUT_MS, or an error answer: a harness failure (G432 lists only its checks).
    log('error', 'claude.haiku: initialize failed; killing the process', { error: errText(e) });
    fail('harness', 'the Haiku process did not answer initialize');
    kill();
  }).catch((e: unknown) => log('error', 'claude.haiku: the launch checks failed', { error: errText(e) }));

  return done;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An error as short text (never a deep value). */
function errText(e: unknown): string {
  try {
    const s = e instanceof Error ? e.message : typeof e === 'string' ? e : String(e);
    return s.length > 2048 ? s.slice(0, 2048) : s;
  } catch {
    return 'unprintable error';
  }
}
