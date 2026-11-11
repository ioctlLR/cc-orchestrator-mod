// Sub-item 4h: ClaudeBackend, Anthropic agents as sandboxed `claude -p` processes (STEP-2-PLAN §1 "Anthropic seams",
// §2.1, §2.8 4h, §3 Item 4 → 4h; DESIGN §4 Loop detection and stopping, §5 Anthropic and Endpoint outage, §6
// Anthropic agents, §11a, §13's 2.1.318 block; G432–G465). The contract, rule by rule, is the header of
// test/anthropic/backend.test.ts (launch, hooks, events, usage, tokens), backend-endings.test.ts (outcomes and
// endings) and backend-stop.test.ts (stop, cancel, hold).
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

import { deliverResult, keepOutputs } from '../backends/ending.ts';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { AgentBackend, AttemptHandle, LaunchSpec, WorkerEvent } from '../backends/types.ts';
import type { AgentType, FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName, AttemptFailure, CitationGroup, Decision, Outcome } from '../domain.ts';
import type { EgressBox, EgressProxy } from '../egress/proxy.ts';
import { DIAGNOSTICS, type RuleId } from '../policy/evaluate.ts';
import type { AttemptRef, PolicyGate } from '../policy/gate.ts';
import { defaultRealpath } from '../policy/paths.ts';
import { spawnSandboxed } from '../sandbox/spawn.ts';
import { LedgerRepo } from '../store/ledger.ts';
import type { Store } from '../store/store.ts';
import type { EngineEvent, TemplateEngine, VerdictNotes } from '../templates/engine.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { activeBudgetMs } from '../watch/active-time.ts';
import { LoopDetector, type LoopTrigger, type TreeHashFn } from '../watch/loops.ts';
import { ControlHost, HOOK_CALLBACK_ID, type ControlLog, type HookAnswer, type HookCall, type InitializeResult } from './control.ts';
import type { RateLimit, StreamFact, Usage } from './frames.ts';
import { LAST_TEXT_WORDS, transcriptHandoff } from './handoff.ts';
import { buildLine, FLEET_PREFIX, LineError, sessionPaths, toolsFor, type ClaudeLine, type Performer } from './launch.ts';
import { redact, redactValue, secretForms } from './redact.ts';
import { StreamReader } from './stream.ts';
import { readToken, tokenStatus } from './token.ts';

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
  /** --dev with FLEET_DEV_CLAUDE_DEBUG=1 only (G443): each session writes the engine's --debug-file to
   * <configDir>/debug.log, for diagnosing the engine (3l L2's lost-hook fault). Never in production. */
  debugFiles?: boolean;
}

/** G435: after the outcome's turn ends and stdin is closed, SIGTERM this long after, SIGKILL KILL_AFTER_TERM_MS later. */
export const OUTCOME_TERM_MS = 10_000;
/** G444: SIGKILL this long after SIGTERM. */
export const KILL_AFTER_TERM_MS = 5_000;
/** G458: stream frames kept per session for G445's fallback. */
export const MAX_FRAMES = 2000;
/** G458: stderr kept per session (redacted) for the attempt's log on a crash. */
export const STDERR_KEEP = 64 * 1024;
/** G435, D-P19(2): the nudge turn's text, naming the run's offered tools that end a task (or ask), in this order. */
const NUDGE_ORDER = ['fleet_handoff', 'fleet_verdict', 'fleet_answer', 'fleet_ask', 'fleet_escalate'];
export function nudgeText(tools: Iterable<string>): string {
  const offered = new Set(tools);
  const names = NUDGE_ORDER.map((n) => FLEET_PREFIX + n).filter((n) => offered.has(n));
  const [first, ...rest] = names;
  return `End with ${first ?? 'your outcome tool'}${rest.length > 0 ? ` (or ${rest.join(' or ')})` : ''}: your turn ended with no outcome.`;
}
/** G444: the handoff request written at priority "now", and the reason a pending call is denied with. */
export const STOP_TURN = 'Stop now and call mcp__fleet__fleet_handoff with what you have done and what is left.';
export const STOP_DENY = 'stop now and call mcp__fleet__fleet_handoff';

/** The deny a stop writes for a pending call (G444), naming its rule. */
const STOP_REASON = `fleet: ${STOP_DENY} (claude.stop)`;
/** G466(3): what a model stop keeps pending (the handoff it asks for). */
const KEPT_BY_STOP: ReadonlySet<string> = new Set(['fleet_handoff', 'fleet_escalate']);
/** The stubs whose allowed call is an outcome at its tool_result (G435, G448). */
const RESULT_TOOLS: ReadonlySet<string> = new Set(['fleet_verdict', 'fleet_handoff', 'fleet_escalate', 'fleet_ask', 'fleet_answer']);
/** The engine's file-write tools (policy/classify.ts' file-write kind on 'claude'): frozen around a result tool (3c). */
const FILE_WRITES: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const REASON_ENDED = 'fleet: this attempt has ended; stop now (claude.unknown-callback)';
const REASON_NOT_OFFERED = 'fleet: this tool was not offered to this agent; denied (claude.unknown-callback)';
const REASON_INTERNAL = 'fleet: internal error checking this call; denied (claude.internal)';
/** A joined text frame longer than this is cut back to its last LAST_TEXT_WORDS words. */
const FRAME_TEXT_CHECK = 16 * 1024;
const REASON_UNKNOWN_CB = 'fleet: hook callback not known to fleetd; denied (claude.unknown-callback)';
/** G436: a failed turn whose text names authentication (4i reads it too). */
export const AUTH_TEXT = /\b401\b|oauth|authentication|invalid x-api-key/i;
/** The request id in a control_response line fleetd wrote (JSON.stringify's shape). */
const REQUEST_ID = /"request_id":"((?:[^"\\]|\\.)*)"/;

/** G457: why a type declaring MCP servers is not launched (the scheduler's state_reason too, 4k). */
export const mcpRefusal = (type: string): string =>
  `agent type ${type} declares MCP servers; fleetd writes no MCP config yet (G457)`;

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
  readonly #d: ClaudeBackendDeps;
  readonly #runs = new Set<Run>();
  readonly #ledger: LedgerRepo;
  readonly #home: string;
  readonly #spawn: SpawnFn;

  constructor(d: ClaudeBackendDeps) {
    this.#d = d;
    this.#ledger = new LedgerRepo(d.store);
    let home = d.home;
    if (home === undefined) {
      home = os.homedir();
      try { home = defaultRealpath(home); } catch { /* the lexical path then */ }
    }
    this.#home = home;
    this.#spawn = d.spawn ?? ((argv, payload, o) => spawnSandboxed(argv, payload, o));
  }

  /** Reads the token (refusing launch without it), builds the line, spawns, initializes (G432), writes the first
   *  turn at `next`, and resolves the handle; a G432 failure resolves an ended handle after the engine's `outage`. */
  async launch(spec: LaunchSpec): Promise<AttemptHandle> {
    const account = spec.account;
    const type = spec.type;
    // The token first: nothing is opened, spawned or written without it (B10).
    let token: string | undefined;
    try {
      token = readToken(this.#d.paths, account);
    } catch (e) {
      // readToken's errors name the account and the check, never the file's content.
      const msg = e instanceof Error ? e.message : `the token file for account ${account} could not be read`;
      throw new ClaudeLaunchError('token-file', account, /fleet token set/.test(msg) ? msg : `${msg}; run \`fleet token set ${account}\``);
    }
    if (token === undefined) {
      throw new ClaudeLaunchError('no-token', account, `no Anthropic token for account ${account}: run \`fleet token set ${account}\``);
    }
    const secrets = secretForms(token);
    if (Array.isArray(type.mcp) && type.mcp.length > 0) {
      throw new ClaudeLaunchError('mcp', account, mcpRefusal(type.name));
    }
    const cfg = this.#d.config();
    let prompt: string;
    try {
      prompt = this.#prompt(cfg, type);
    } catch (e) {
      throw new ClaudeLaunchError('line', account, redact(`agent type ${type.name}: its prompt or a skill could not be read (${errCode(e)})`, secrets));
    }
    const performer: Performer = spec.task.fn === 'check' ? 'check' : 'produce';
    const tools = toolsFor(type, spec.task);
    const seq = this.#nextSeq(spec.attemptId);

    let line: ClaudeLine;
    try {
      line = await buildLine({
        spec, tools, prompt, token, paths: this.#d.paths, claudeBin: this.#d.claudeBin, modDir: this.#d.modDir,
        egress: this.#d.egress, session: seq, ...(type.max_turns !== undefined ? { maxTurns: type.max_turns } : {}), home: this.#home,
        ...(this.#d.debugFiles === true
          ? { debugFile: path.join(sessionPaths(this.#d.paths, spec.task.id, spec.attemptN, seq).configDir, 'debug.log') } : {}),
      });
    } catch (e) {
      const code = e instanceof LineError && e.code === 'mcp' ? 'mcp' : 'line';
      const msg = e instanceof Error ? e.message : 'the line could not be built';
      throw new ClaudeLaunchError(code, account, redact(`the Anthropic line for attempt ${spec.attemptId} could not be built: ${msg}`, secrets));
    }

    let child: ChildProcess;
    try {
      child = this.#spawn(line.argv, line.payload, { cwd: spec.worktree, stdio: 'pipe' });
    } catch (e) {
      this.#closeBox(line.proxy, secrets);
      const msg = e instanceof Error ? e.message : 'spawn failed';
      throw new ClaudeLaunchError('line', account, redact(`the Anthropic line for attempt ${spec.attemptId} could not be spawned: ${msg}`, secrets));
    }

    const run = this.#run(spec, { secrets, performer, tools, seq, line, child });
    this.#runs.add(run);
    this.#wire(run);
    try {
      run.sessionRow = this.#d.store.attempts.addSession(spec.attemptId, {});
    } catch (e) {
      run.log('error', 'claude: writing the sessions row failed', { attempt: spec.attemptId, error: errText(e) });
    }
    this.#baseline(run);

    let init: InitializeResult;
    try {
      init = await run.host.initialize();
    } catch (e) {
      if (!run.gone) {
        // No answer within INITIALIZE_TIMEOUT_MS, or an error answer: a harness failure (G432 lists only its three
        // checks as config faults).
        run.log('error', 'claude: initialize failed; killing the process', { attempt: spec.attemptId, error: errText(e) });
        this.#conclude(run, this.#failed(run, 'harness', undefined));
        this.#kill(run);
      }
      await run.goneP;
      return run.handle;
    }
    const bad = !init.hooksApplied ? 'hooks_applied is not true'
      : init.tokenSource !== 'CLAUDE_CODE_OAUTH_TOKEN' ? `tokenSource is ${init.tokenSource ?? 'missing'}, not CLAUDE_CODE_OAUTH_TOKEN`
        : init.apiProvider !== 'firstParty' ? `apiProvider is ${init.apiProvider ?? 'missing'}, not firstParty` : undefined;
    if (bad !== undefined) {
      this.#configFault(run, `initialize: ${bad}`);
      await run.goneP;
      return run.handle;
    }
    if (run.gone) return run.handle;
    const first = spec.replacement && typeof spec.handoff === 'string' && spec.handoff !== ''
      ? `${spec.firstTurn}\n\n${spec.handoff}` : spec.firstTurn;
    try {
      run.host.turn(first, 'next');
    } catch (e) {
      run.log('error', 'claude: writing the first turn failed', { attempt: spec.attemptId, error: errText(e) });
    }
    return run.handle;
  }

  live(): AttemptHandle[] {
    return [...this.#runs].filter((r) => !r.ended).map((r) => r.handle);
  }

  /** The account's token file is present and passes 4f's checks (its content is read at launch). */
  hasToken(account: AccountName): boolean {
    try {
      return tokenStatus(this.#d.paths, account, this.#d.config().policy, this.#d.clock.now()).present;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------------------
  // Launch helpers.

  #prompt(cfg: FleetConfig, type: AgentType): string {
    const parts = [fs.readFileSync(path.resolve(this.#d.paths.configDir, type.system_prompt_file), 'utf8')];
    for (const name of type.skills) {
      const file = cfg.skills.get(name);
      if (file === undefined) throw new Error(`unknown skill ${name}`);
      parts.push(fs.readFileSync(file, 'utf8'));
    }
    return parts.join('\n\n');
  }

  /** The next session seq of the attempt (G441). */
  #nextSeq(attempt: number): number {
    let top = 0;
    try {
      for (const s of this.#d.store.attempts.sessions(attempt)) top = Math.max(top, s.seq);
    } catch { /* none readable: the first */ }
    return top + 1;
  }

  #closeBox(box: EgressBox, secrets: readonly string[]): void {
    try {
      box.close().catch((e: unknown) => this.#logWith(secrets)('warn', 'claude: closing the egress box failed', { error: errText(e) }));
    } catch (e) {
      this.#logWith(secrets)('warn', 'claude: closing the egress box failed', { error: errText(e) });
    }
  }

  /** The `log` dep (default util/log.ts's) behind redaction with the account's token forms; never throws. */
  #logWith(secrets: readonly string[]): ControlLog {
    const sink = this.#d.log ?? log;
    return (level, msg, fields) => {
      try {
        sink(level, redact(String(msg), secrets), fields === undefined ? undefined : redactValue(fields, secrets));
      } catch { /* a logger must never break the backend */ }
    };
  }

  #run(spec: LaunchSpec, o: { secrets: string[]; performer: Performer; tools: string[]; seq: number; line: ClaudeLine; child: ChildProcess }): Run {
    let goneResolve!: () => void;
    const goneP = new Promise<void>((res) => { goneResolve = res; });
    const logFn = this.#logWith(o.secrets);
    const stdin = o.child.stdin;
    // The host writes through this: the time each hook answer is written is the start of its tool's span (G446).
    const wrapped = {
      get writable(): boolean { return stdin !== null && stdin.writable && !stdin.destroyed; },
      write: (chunk: string): boolean => {
        noteAnswer(chunk);
        return stdin !== null ? stdin.write(chunk) : false;
      },
    } as unknown as Writable;
    const noteAnswer = (chunk: unknown): void => {
      if (typeof chunk !== 'string' || !chunk.startsWith('{"type":"control_response"') || !chunk.includes('"hookSpecificOutput"')) return;
      const m = REQUEST_ID.exec(chunk);
      if (m === null) return;
      let id: unknown;
      try { id = JSON.parse(`"${m[1]!}"`); } catch { return; }
      if (typeof id !== 'string') return;
      const callId = run.byRequest.get(id);
      run.byRequest.delete(id);
      const c = callId === undefined ? undefined : run.calls.get(callId);
      if (c !== undefined && c.answeredAt === undefined) c.answeredAt = this.#d.clock.now();
    };
    const run: Run = {
      spec, account: spec.account, secrets: o.secrets, performer: o.performer, tools: new Set(o.tools), seq: o.seq,
      line: o.line, child: o.child, sessionRow: undefined, sessionId: undefined, log: logFn,
      reader: new StreamReader({ attemptId: spec.attemptId, session: o.seq, clock: this.#d.clock, secrets: o.secrets }),
      host: undefined as unknown as ControlHost,
      loops: this.#detector(spec),
      calls: new Map(), byRequest: new Map(), hooked: new Map(), refused: new Set(), results: new Map(), writes: new Map(), endingSent: false, stoppedCalls: new Set(), frames: [],
      stderr: '', stderrCut: false, costCharged: 0, turnRetried: false, turnRejected: undefined,
      outcomeTool: undefined, concluded: false, question: 'none', waiting: false, nudged: false, held: false,
      ended: false, gone: false, goneP, goneResolve, eof: false, killedByUs: false, termSent: false, cancelled: false,
      stop: undefined, trip: undefined, progressed: false, timers: new Set(),
      handle: undefined as unknown as AttemptHandle,
    };
    run.host = new ControlHost({
      stdin: wrapped,
      onHook: (c, signal) => this.#onHook(run, c, signal),
      delay: () => this.#d.meter.pacingMs(run.account),
      clock: this.#d.clock,
      secrets: o.secrets,
      log: logFn,
    });
    run.handle = this.#handle(run);
    return run;
  }

  /** Listeners on the child and its stdio: every one has an 'error' listener (EPIPE never crashes fleetd). */
  #wire(run: Run): void {
    const c = run.child;
    c.on('error', (e: Error) => {
      run.log('error', 'claude: the child process failed', { attempt: run.spec.attemptId, error: errText(e) });
      if (c.pid === undefined || c.exitCode !== null || c.signalCode !== null) this.#gone(run);
    });
    c.on('close', () => this.#gone(run));
    c.stdin?.on('error', (e: Error) => {
      run.log('warn', 'claude: stdin failed', { attempt: run.spec.attemptId, error: errText(e) });
      // A dead stdin while stopping ends the stop sequence (G444).
      if (run.stop !== undefined && !run.stop.done) this.#terminate(run);
    });
    c.stdout?.on('error', (e: Error) => run.log('warn', 'claude: stdout failed', { attempt: run.spec.attemptId, error: errText(e) }));
    c.stderr?.on('error', (e: Error) => run.log('warn', 'claude: stderr failed', { attempt: run.spec.attemptId, error: errText(e) }));
    c.stdout?.on('data', (chunk: Buffer) => {
      if (run.gone) return;
      this.#facts(run, run.reader.push(chunk));
    });
    c.stderr?.on('data', (chunk: Buffer) => {
      run.stderr += chunk.toString('utf8');
      if (run.stderr.length > 2 * STDERR_KEEP) {
        run.stderr = run.stderr.slice(-(STDERR_KEEP + 1024));
        run.stderrCut = true;
      }
    });
  }

  #baseline(run: Run): void {
    let p: Promise<string>;
    try { p = this.#d.treeHash(run.spec.task.root); } catch (e) { p = Promise.reject(e); }
    p.then((h) => { try { run.loops.baseline(h); } catch { /* no baseline */ } },
      (e: unknown) => run.log('warn', 'claude: the tree hash at launch failed; no baseline', { attempt: run.spec.attemptId, error: errText(e) }));
  }

  #detector(spec: LaunchSpec): LoopDetector {
    return new LoopDetector(this.#d.config().loops, { artifactDir: spec.artifactDir, worktree: spec.worktree, activeMs: this.#activeMs(spec.attemptId) });
  }

  // -------------------------------------------------------------------------------------
  // The handle.

  #handle(run: Run): AttemptHandle {
    return {
      attemptId: run.spec.attemptId,
      hold: async () => {
        if (run.ended || run.held) return;
        run.held = true;
        run.host.hold();
        this.#emitBase(run, { type: 'held' });
      },
      release: async () => {
        if (run.ended || !run.held) return;
        run.held = false;
        run.host.release();
        this.#emitBase(run, { type: 'released' });
      },
      stop: (o) => this.#stop(run, o.handoff),
      reply: async (text) => {
        if (run.ended || run.gone) return;
        run.question = 'none';
        run.waiting = false;
        // A question is no outcome: its write freeze ends with the answer (3c, the ruling amending G513).
        for (const [callId, tool] of run.results) if (tool === 'fleet_ask') run.results.delete(callId);
        try {
          run.host.turn(typeof text === 'string' ? text : String(text), 'next');
        } catch (e) {
          run.log('warn', 'claude: a reply could not be written', { attempt: run.spec.attemptId, error: errText(e) });
        }
      },
      cancel: async () => {
        if (run.ended) return;
        run.cancelled = true;
        run.concluded = true;   // fleetd's own act moved the task: no engine event from here
        this.#terminate(run);
        await run.goneP;
      },
      state: () => {
        if (run.ended) return 'ended';
        if (run.held) return 'held';
        if (run.waiting) return 'waiting';
        return 'running';
      },
    };
  }

  // -------------------------------------------------------------------------------------
  // The policy hook (B4, B6, G435, G459).

  #ref(run: Run): AttemptRef {
    const s = run.spec;
    return {
      task: s.task.id,
      attempt: s.attemptId,
      ctx: {
        backend: 'claude',
        type: s.type,
        readOnly: s.type.read_only,
        task: { id: s.task.id, worktree: s.worktree, exchangeDir: s.exchangeDir, artifactDir: s.artifactDir, namedPaths: s.namedPaths ?? [],
          ...(s.task.out_artifacts.length > 0 ? { outArtifacts: s.task.out_artifacts } : {}) },
        diagnosticsPrefixes: s.type.diagnostics === true ? [...DIAGNOSTICS] : [],
        executableConfig: this.#d.config().policy.executable_config,
        stopping: (run.stop !== undefined && run.stop.mode === 'model') || run.trip !== undefined,
        realpath: defaultRealpath,
        home: this.#home,
      },
    };
  }

  async #onHook(run: Run, call: HookCall, signal: AbortSignal): Promise<HookAnswer> {
    const id = call.toolUseId;
    const name = bareName(call.tool);
    const rec: CallRec = { tool: call.tool, name, input: call.input, hookAt: this.#d.clock.now() };
    run.calls.set(id, rec);
    capMap(run.calls);
    run.byRequest.set(call.requestId, id);
    capMap(run.byRequest);
    /** A denied call neither freezes writes nor holds a result tool back (3c). */
    const forget = (): void => { run.results.delete(id); run.writes.delete(id); };
    const deny = (rule: RuleId, reason: string): HookAnswer => {
      rec.denied = true;
      this.#denyRow(run, id, rec, rule, reason);
      this.#ignored(run);
      return { allow: false, reason };
    };
    try {
      if (run.ended || run.gone || run.eof) return deny('claude.unknown-callback', REASON_ENDED);
      if (!run.tools.has(call.tool)) return deny('claude.unknown-callback', REASON_NOT_OFFERED);
      if (run.outcomeTool !== undefined) {
        return deny('claude.outcome-recorded', `fleet: your ${run.outcomeTool} was recorded; end the turn (claude.outcome-recorded)`);
      }
      if (!this.#current(run)) return deny('claude.unknown-callback', REASON_ENDED);
      // 3c (G513, G514): the file the gate checks at a result tool cannot change under it or after it.
      const frozenBy = run.results.values().next().value;
      if (FILE_WRITES.has(name) && frozenBy !== undefined) {
        return deny('claude.outcome-recorded', `fleet: your ${frozenBy} is being recorded; no file is written after it (claude.outcome-recorded)`);
      }
      if (name === 'fleet_ask' && run.question !== 'none') {
        return deny('claude.outcome-recorded', 'fleet: a question is already open; end the turn and wait for its answer (claude.outcome-recorded)');
      }
      if (name === 'fleet_ask') run.question = 'asking';
      if (RESULT_TOOLS.has(name)) {
        // Recorded first, so a write arriving from here on is frozen; then the writes still at the gate are decided
        // (a denied one never holds this back), and any allowed one without its tool_result refuses this call (G514).
        run.results.set(id, name);
        const undecided = [...run.writes.values()].filter((p) => p !== undefined);
        if (undecided.length > 0) await Promise.allSettled(undecided);
        if (run.writes.size > 0) {
          forget();
          if (name === 'fleet_ask' && run.question === 'asking') run.question = 'none';
          return deny('claude.write-in-flight', `fleet: a file write is still running; call ${name} again once it has finished (claude.write-in-flight)`);
        }
      }
      const checked = this.#d.gate.check(this.#ref(run), { tool: call.tool, input: call.input }, { signal, callId: id });
      if (FILE_WRITES.has(name)) run.writes.set(id, checked);
      const r = await checked;
      if (r.allow && run.writes.has(id)) run.writes.set(id, undefined);   // decided: in flight until its tool_result
      if (run.stoppedCalls.has(id)) {
        // Denied by a stop while the gate decided: its row is the stop's (one row, G466(2)); the host drops this.
        this.#markStopped(run, id, rec);
        forget();
        if (name === 'fleet_ask' && run.question === 'asking') run.question = 'none';
        return { allow: false, reason: STOP_REASON };
      }
      if (!r.allow) {
        forget();
        if (name === 'fleet_ask' && run.question === 'asking') run.question = 'none';
        rec.denied = true;
        this.#ignored(run);
        return { allow: false, reason: r.reason };
      }
      rec.allowed = true;
      rec.pinned = r.pinned ?? [];
      return { allow: true };
    } catch (e) {
      run.log('error', 'claude: the policy hook failed; denying', { attempt: run.spec.attemptId, rule: 'claude.internal', error: errText(e) });
      forget();
      if (name === 'fleet_ask' && run.question === 'asking') run.question = 'none';
      return deny('claude.internal', REASON_INTERNAL);
    }
  }

  /** A deny the gate did not record: its tool_calls row (10a), unless the call has an open one. Never throws. */
  #denyRow(run: Run, callId: string, rec: CallRec, rule: RuleId, reason: string): void {
    try {
      const attempts = this.#d.store.attempts;
      if (attempts.hasToolCall(run.spec.attemptId, callId, { open: true })) return;
      attempts.recordToolCall({
        attempt: run.spec.attemptId, ...(run.sessionRow !== undefined ? { session: run.sessionRow } : {}), tool: rec.name,
        input: rec.input, verdict: 'deny', rule, reason, call_id: callId,
      });
    } catch (e) {
      run.log('error', 'claude: recording a denied call failed', { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  #markStopped(run: Run, callId: string, rec: { name: string; input: unknown }): void {
    try {
      this.#d.store.attempts.markStopped(run.spec.attemptId, callId, {
        reason: STOP_REASON, tool: rec.name, input: rec.input, ...(run.sessionRow !== undefined ? { session: run.sessionRow } : {}),
      });
    } catch (e) {
      run.log('error', 'claude: recording a stopped call failed', { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  /** A deny after the stop's request reached the worker (its turn ended since): G444's ignored denies. */
  #ignored(run: Run): void {
    const s = run.stop;
    if (s === undefined || s.done || s.mode !== 'model' || !s.turnEndedSinceRequest) return;
    s.ignored += 1;
    if (s.ignored >= this.#d.config().policy.stop_ignored_denies) {
      run.log('warn', 'claude: the stop request was ignored; ending the process', { attempt: run.spec.attemptId, denies: s.ignored });
      this.#terminate(run);
    }
  }

  // -------------------------------------------------------------------------------------
  // Stream facts.

  #facts(run: Run, facts: StreamFact[]): void {
    for (const f of facts) {
      try {
        this.#fact(run, f);
      } catch (e) {
        run.log('error', 'claude: handling a stream fact failed', { attempt: run.spec.attemptId, kind: f.kind, error: errText(e) });
      }
    }
  }

  #fact(run: Run, f: StreamFact): void {
    switch (f.kind) {
      case 'control': {
        const req = isObj(f.frame) && f.frame.type === 'control_request' && isObj(f.frame.request) ? f.frame.request : undefined;
        if (req !== undefined && req.subtype === 'hook_callback') {
          const input = isObj(req.input) ? req.input : undefined;
          const id = typeof input?.tool_use_id === 'string' ? input.tool_use_id : typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;
          if (id !== undefined) { run.hooked.set(id, typeof req.callback_id === 'string' ? req.callback_id : ''); capMap(run.hooked); }
        }
        run.host.onControl(f.frame);
        return;
      }
      case 'init':
        if (run.sessionId === undefined) {
          run.sessionId = f.sessionId;
          if (run.sessionRow !== undefined) {
            try { this.#d.store.attempts.setEngineSession(run.sessionRow, f.sessionId); } catch (e) {
              run.log('error', 'claude: writing the engine session id failed', { attempt: run.spec.attemptId, error: errText(e) });
            }
          }
          this.#out(run, { ...this.#base(run), type: 'session', phase: 'start', conversationId: f.sessionId });
        }
        return;
      case 'event':
        this.#event(run, f.event);
        return;
      case 'usage':
        try { this.#d.meter.record(run.account, f.usage); } catch (e) {
          run.log('error', 'claude: the meter refused a usage record', { attempt: run.spec.attemptId, error: errText(e) });
        }
        return;
      case 'rate':
        try { this.#d.meter.rate(run.account, f.rate); } catch (e) {
          run.log('error', 'claude: the meter refused a rate limit', { attempt: run.spec.attemptId, error: errText(e) });
        }
        if (f.rate.status === 'rejected') run.turnRejected = f.rate;
        return;
      case 'retry':
        run.turnRetried = true;
        run.log('info', 'claude: the engine retries an API request', { attempt: run.spec.attemptId, retry: f.attempt, error: f.error });
        return;
      case 'result':
        this.#turnEnd(run, f);
        return;
      case 'malformed':
        run.log('warn', 'claude: a malformed stream line', { attempt: run.spec.attemptId, line: f.line });
        return;
      case 'refusal':
        // An unknown-tool refusal counts only for a name not on the line, so no real tool's output can pass for one.
        if (f.reason === 'unknown-tool' && run.tools.has(f.tool)) return;
        run.refused.add(f.callId);
        capSet(run.refused);
        return;
      default:
        return;
    }
  }

  #event(run: Run, e: WorkerEvent): void {
    switch (e.type) {
      case 'call':
        this.#frame(run, { type: 'tool_use', name: e.tool, input: e.input });
        this.#out(run, e);
        return;
      case 'result':
        this.#toolResult(run, e);
        return;
      case 'text':
        this.#frame(run, { type: 'text', text: e.delta });
        this.#progress(run);
        this.#out(run, e);
        return;
      case 'request': {
        if (Number.isFinite(e.ms) && e.ms >= 0) {
          this.#span(run, 'request', e.at - e.ms, e.at, undefined, { purpose: e.purpose });
        }
        const activeMs = this.#activeMs(run.spec.attemptId);
        this.#out(run, e, activeMs);
        this.#checkBudget(run, activeMs);
        return;
      }
      default:
        this.#out(run, e);
    }
  }

  /** A tool_result: the lost-hook guard (G432), the row's result, the tool span (G446), recordResult, the outcome (G435). */
  #toolResult(run: Run, e: Extract<WorkerEvent, { type: 'result' }>): void {
    const id = e.callId;
    // An empty id (no tool_use_id) binds to no hooked call, so it trips the guard too (owner, 2026-11-05).
    if (!run.hooked.has(id)) {
      if (!run.refused.has(id)) {
        this.#configFault(run, 'a tool_result arrived with no hook_callback seen for its call', { callId: id, tool: e.tool, isError: e.isError });
        return;
      }
      // The engine refused the call itself before any hook (measured on 2.1.318: its input schema, or a tool name not
      // on the line): the call never ran, so the hook was not lost. Logged and recorded as an `engine` row; the attempt goes on.
      run.log('info', 'claude: the engine refused a call before the hook', { attempt: run.spec.attemptId, tool: e.tool, callId: id });
    }
    run.refused.delete(id);
    run.writes.delete(id);
    const c = run.calls.get(id);
    run.calls.delete(id);
    const allowed = c?.allowed === true && !run.stoppedCalls.has(id);
    const now = this.#d.clock.now();
    this.#fillRow(run, id, e.tool, e.isError, now);
    if (allowed && c !== undefined) this.#span(run, 'tool', c.answeredAt ?? c.hookAt, now, id, { tool: c.name });
    if (run.stop === undefined && run.trip === undefined && this.#current(run)) {
      try {
        this.#d.gate.recordResult(this.#ref(run), { tool: e.tool, isError: e.isError, denied: !allowed });
      } catch (err) {
        run.log('error', 'claude: recordResult failed', { attempt: run.spec.attemptId, error: errText(err) });
      }
    }
    if (run.stop !== undefined) run.stop.boundary = true;
    this.#progress(run);
    if (allowed && c !== undefined && RESULT_TOOLS.has(c.name)) this.#outcome(run, c);
    const activeMs = this.#activeMs(run.spec.attemptId);
    this.#out(run, e, activeMs);
    this.#checkBudget(run, activeMs);
  }

  /** The tool_result's columns on the call's row. With none: a call the host denied alone (its hook seen, never
   *  reaching onHook) gets verdict deny with its rule; a call no hook was seen for (the engine's own refusal) an
   *  'engine' row, as the ESA recorder writes. */
  #fillRow(run: Run, callId: string, tool: string, isError: boolean, at: number): void {
    if (callId === '') return;
    try {
      const attempts = this.#d.store.attempts;
      const n = attempts.fillToolResult(run.spec.attemptId, callId, { result: null, is_error: isError, ended_at: at, session: run.sessionRow ?? null });
      if (n === 0 && !attempts.hasToolCall(run.spec.attemptId, callId)) {
        const cb = run.hooked.get(callId);
        const base = {
          attempt: run.spec.attemptId, ...(run.sessionRow !== undefined ? { session: run.sessionRow } : {}), tool: bareName(tool),
          input: null, is_error: isError, call_id: callId, started_at: at, ended_at: at,
        };
        if (cb === undefined) attempts.recordToolCall({ ...base, verdict: 'engine' });
        else {
          const unknown = cb !== HOOK_CALLBACK_ID;
          attempts.recordToolCall({ ...base, verdict: 'deny', rule: unknown ? 'claude.unknown-callback' : 'claude.internal',
            reason: unknown ? REASON_UNKNOWN_CB : REASON_INTERNAL });
        }
      }
    } catch (err) {
      run.log('error', 'claude: recording a tool result failed', { attempt: run.spec.attemptId, error: errText(err) });
    }
  }

  /** An allowed result tool at its tool_result (G435): the engine's event, or the stop's handoff while stopping. */
  #outcome(run: Run, c: CallRec): void {
    const task = run.spec.task.id;
    const x = c.input;
    const cites = c.pinned ?? [];
    if (run.stop !== undefined || run.trip !== undefined) {
      if (c.name !== 'fleet_handoff' && c.name !== 'fleet_escalate') return;
      const text = c.name === 'fleet_handoff' ? x.summary : x.reason;
      run.outcomeTool = c.name;
      this.#stopDone(run, typeof text === 'string' ? text : '');
      return;
    }
    let ev: EngineEvent | undefined;
    switch (c.name) {
      case 'fleet_ask':
        run.question = 'open';
        this.#toEngine(run, { kind: 'question', task, question: typeof x.question === 'string' ? x.question : '', citations: cites });
        return;
      case 'fleet_verdict':
        ev = {
          kind: 'verdict', task, decision: x.decision as Decision, notes: (x.notes ?? '') as VerdictNotes, citations: cites,
          ...(typeof x.target === 'string' ? { target: x.target } : {}),
          ...(Array.isArray(x.revised) ? { revised: x.revised as CitationGroup[] } : {}),
          ...(typeof x.carry_snapshot === 'boolean' ? { carry_snapshot: x.carry_snapshot } : {}),
          ...(typeof x.rollback_to === 'string' ? { rollback_to: x.rollback_to } : {}),
          ...(typeof x.user_only === 'boolean' ? { user_only: x.user_only } : {}),
        };
        break;
      case 'fleet_handoff':
        ev = {
          kind: 'handoff', task, outcome: x.outcome as Outcome, summary: typeof x.summary === 'string' ? x.summary : '', citations: cites,
          ...(x.review === 'accept' || x.review === 'changes' ? { review: x.review } : {}),
        };
        break;
      case 'fleet_escalate':
        ev = {
          kind: 'escalate', task, reason: typeof x.reason === 'string' ? x.reason : '', citations: cites,
          ...(x.to === 'fable' || x.to === 'user' ? { to: x.to } : {}),
        };
        break;
      case 'fleet_answer': {
        const trigger = run.spec.task.trigger as Record<string, unknown> | null | undefined;
        const q = isObj(trigger) ? trigger.question : undefined;
        // D-P19(7): who answered is the question's stored rung, never guessed. A rung that cannot answer fails the
        // attempt as harness (to the user), never a dropped call that leaves the task running.
        const rung = typeof q === 'number' ? this.#d.store.questions.get(q)?.rung : undefined;
        if (typeof q !== 'number' || (rung !== 'judge' && rung !== 'fable')) {
          const why = typeof q !== 'number' ? 'its task answers no question' : `question ${q}'s rung is ${rung ?? 'unknown'}, not a model rung`;
          run.log('error', `claude: a fleet_answer fleetd cannot take: ${why}`, { attempt: run.spec.attemptId });
          ev = this.#failed(run, 'harness', `fleetd could not take this fleet_answer: ${why}`);
          break;
        }
        ev = { kind: 'answer', question: q, answer: x.answer, by: rung };
        break;
      }
      default:
        return;
    }
    run.outcomeTool = c.name;
    this.#conclude(run, ev);
  }

  /** A turn's `result` (G435, G436, G461). */
  #turnEnd(run: Run, r: Extract<StreamFact, { kind: 'result' }>): void {
    run.host.turnEnded();
    this.#cost(run, r);
    const rejected = run.turnRejected;
    const retried = run.turnRetried;
    run.turnRejected = undefined;
    run.turnRetried = false;
    const s = run.stop;
    if (s !== undefined) {
      s.boundary = true;
      if (s.requestedAt !== undefined) s.turnEndedSinceRequest = true;
      if (run.outcomeTool !== undefined || s.done) this.#closeInput(run);
      return;
    }
    if (run.concluded) { this.#closeInput(run); return; }
    const task = run.spec.task.id;
    if (r.isError) {
      const text = `${r.errorText ?? ''}\n${r.text ?? ''}\n${r.apiError ?? ''}\n${(r.errors ?? []).join('\n')}`;
      if (rejected !== undefined) {
        const until = this.#rateUntil(run, rejected);
        this.#down(run, { kind: 'rate', until });
        this.#outage(run, 'rate limited');
      } else if (r.syntheticError === 'authentication_failed' || AUTH_TEXT.test(text)) {
        this.#down(run, { kind: 'auth', reason: 'the API refused the token (authentication); it needs renewing' });
        this.#outage(run, 'the API refused the token');
      } else if (retried || r.syntheticError !== undefined || r.apiError !== undefined || r.terminalReason === 'api_error') {
        this.#down(run, { kind: 'api', reason: 'the Anthropic API could not be reached' });
        this.#outage(run, 'the Anthropic API could not be reached');
      } else if (r.terminalReason === 'max_turns' || r.subtype === 'error_max_turns') {
        this.#conclude(run, this.#failed(run, 'turns', this.#built(run, 'the session reached its turn budget (--max-turns)')));
      } else {
        this.#conclude(run, this.#failed(run, 'harness', this.#built(run, 'the turn ended in an engine error')));
      }
      this.#closeInput(run);
      return;
    }
    if (run.question === 'open') { run.waiting = true; return; }
    if (run.question === 'asking') return;   // an ask still at the gate: its answer settles it
    if (!run.nudged) {
      run.nudged = true;
      try { this.#d.store.attempts.addNudge(run.spec.attemptId); } catch (e) {
        run.log('error', 'claude: counting the nudge failed', { attempt: run.spec.attemptId, error: errText(e) });
      }
      try { run.host.turn(nudgeText(run.tools), 'next'); } catch (e) {
        run.log('error', 'claude: writing the nudge failed', { attempt: run.spec.attemptId, error: errText(e) });
      }
      return;
    }
    this.#conclude(run, { kind: 'attempt-failed', task, failure: 'no_result',
      ...withHandoff(this.#built(run, 'the session ended its turns with no outcome after a nudge')) });
    this.#closeInput(run);
  }

  /** G461, G464: this turn's own cost to the meter. */
  #cost(run: Run, r: Extract<StreamFact, { kind: 'result' }>): void {
    const v = r.costUsd;
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    // G464: a cumulative total is charged as its difference from what this session was charged so far.
    const usd = r.costCumulative === true ? v - run.costCharged : v;
    if (Number.isFinite(usd) && usd > 0) run.costCharged += usd;
    try { this.#d.meter.cost(run.account, usd); } catch (e) {
      run.log('error', 'claude: the meter refused a cost', { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  /** G460 (rateUntil). */
  #rateUntil(run: Run, r: RateLimit): number {
    return rateUntil(r, () => this.#d.config(), run.account, this.#d.clock.now());
  }

  /** An outage (G436): no attempt used; the row's handoff from the transcript (or the replacement's carried note). */
  #outage(run: Run, why: string): void {
    const h = this.#built(run, why);
    if (h !== undefined) {
      try { this.#d.store.attempts.setHandoff(run.spec.attemptId, h); } catch (e) {
        run.log('error', 'claude: writing the outage handoff failed', { attempt: run.spec.attemptId, error: errText(e) });
      }
    }
    this.#conclude(run, { kind: 'outage', task: run.spec.task.id });
  }

  /** G432: the line is not what fleetd launched (hooks, token source, provider, a lost hook): killed, down config, outage.
   *  During a trip the fault wins (the owner's ruling, 2026-11-04 14:23): the cause is fleetd's line, so the ending is
   *  outage, sent here through #send; #conclude then resolves the trip's stop and the trip's #send finds it taken. */
  #configFault(run: Run, why: string, detail: Record<string, unknown> = {}): void {
    run.log('error', `claude: ${why}; killing the process`, { attempt: run.spec.attemptId, account: run.account, ...detail });
    this.#down(run, { kind: 'config', reason: why });
    const outage: EngineEvent = { kind: 'outage', task: run.spec.task.id };
    if (run.trip !== undefined && !run.concluded) this.#send(run, outage);
    this.#conclude(run, outage);
    this.#kill(run);
  }

  #down(run: Run, why: AnthropicDown): void {
    try { this.#d.down(run.account, why); } catch (e) {
      run.log('error', 'claude: marking the account down failed', { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  // -------------------------------------------------------------------------------------
  // Stop, cancel, the end of the process.

  #stop(run: Run, handoff: 'model' | 'file'): Promise<{ handoff?: string }> {
    if (run.ended) return Promise.resolve({});
    if (run.stop !== undefined) return run.stop.promise;
    let resolve!: (v: { handoff?: string }) => void;
    const promise = new Promise<{ handoff?: string }>((res) => { resolve = res; });
    const mode: StopMode = run.concluded ? 'quit' : run.performer !== 'produce' ? 'judge' : handoff;
    const s: StopState = { mode, promise, resolve, done: false, requestedAt: undefined, boundary: false, turnEndedSinceRequest: false, ignored: 0, timers: [] };
    run.stop = s;
    run.waiting = false;
    if (mode === 'model') this.#stopModel(run, s);
    else this.#quit(run);
    return promise;
  }

  /** G444 on a producer: deny what is pending (keeping its fleet_handoff and fleet_escalate), ask for the handoff at
   *  `now`, interrupt at the grace, SIGTERM at the deadline or after the ignored denies. */
  #stopModel(run: Run, s: StopState): void {
    const policy = this.#d.config().policy;
    const keep = (c: HookCall): boolean => KEPT_BY_STOP.has(bareName(c.tool));
    for (const c of run.host.pending()) {
      if (keep(c)) continue;
      run.stoppedCalls.add(c.toolUseId);
      run.writes.delete(c.toolUseId);
      run.results.delete(c.toolUseId);
      this.#markStopped(run, c.toolUseId, { name: bareName(c.tool), input: c.input });
    }
    run.host.denyPending(STOP_REASON, keep);
    this.#requestHandoff(run, s);
    s.timers.push(this.#d.clock.setTimeout(() => {
      if (s.done || s.boundary || run.gone) return;
      run.log('info', 'claude: no tool boundary or result within the stop grace; interrupting', { attempt: run.spec.attemptId });
      run.host.interrupt().then(
        () => { if (!s.done && !run.gone) this.#requestHandoff(run, s); },
        (e: unknown) => run.log('warn', 'claude: the stop interrupt failed', { attempt: run.spec.attemptId, error: errText(e) }),
      );
    }, policy.stop_turn_grace_ms));
    s.timers.push(this.#d.clock.setTimeout(() => {
      if (s.done || run.gone) return;
      run.log('warn', 'claude: no handoff by the stop deadline; ending the process', { attempt: run.spec.attemptId });
      this.#terminate(run);
    }, policy.handoff_deadline_ms));
  }

  #requestHandoff(run: Run, s: StopState): void {
    try {
      run.host.turn(STOP_TURN, 'now');
      s.requestedAt = this.#d.clock.now();
      s.turnEndedSinceRequest = false;
    } catch (e) {
      run.log('warn', 'claude: the handoff request could not be written', { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  /** stop `file`, a check's stop, a stop after the outcome: interrupt (answered, or the clock's bound), then SIGTERM. */
  #quit(run: Run): void {
    if (run.gone) return;
    let fired = false;
    const go = (): void => {
      if (fired) return;
      fired = true;
      this.#terminate(run);
    };
    const t = this.#d.clock.setTimeout(go, KILL_AFTER_TERM_MS);
    run.timers.add(t);
    let p: Promise<void>;
    try { p = run.host.interrupt(); } catch (e) { p = Promise.reject(e); }
    p.then(go, go);
  }

  /** The stop's answer (once); the stop's caller acts, so nothing more goes to the engine from this launch. */
  #stopDone(run: Run, handoff: string | undefined): void {
    const s = run.stop;
    if (s === undefined || s.done) return;
    s.done = true;
    for (const t of s.timers) this.#d.clock.clearTimeout(t);
    s.timers = [];
    run.concluded = true;
    s.resolve(handoff === undefined ? {} : { handoff });
  }

  /** stdin closed (EOF ends -p, G435); SIGTERM OUTCOME_TERM_MS later if the process lingers. */
  #closeInput(run: Run): void {
    if (run.eof || run.gone) return;
    run.eof = true;
    run.host.close();
    try { run.child.stdin?.end(); } catch (e) {
      run.log('warn', 'claude: closing stdin failed', { attempt: run.spec.attemptId, error: errText(e) });
    }
    run.timers.add(this.#d.clock.setTimeout(() => { if (!run.gone) this.#terminate(run); }, OUTCOME_TERM_MS));
  }

  /** SIGTERM, then SIGKILL KILL_AFTER_TERM_MS later (G444). */
  #terminate(run: Run): void {
    if (run.gone || run.termSent) return;
    run.termSent = true;
    run.killedByUs = true;
    this.#signal(run, 'SIGTERM');
    run.timers.add(this.#d.clock.setTimeout(() => { if (!run.gone) this.#signal(run, 'SIGKILL'); }, KILL_AFTER_TERM_MS));
  }

  #kill(run: Run): void {
    if (run.gone) return;
    run.killedByUs = true;
    this.#signal(run, 'SIGKILL');
  }

  #signal(run: Run, sig: NodeJS.Signals): void {
    try { run.child.kill(sig); } catch (e) {
      run.log('warn', `claude: sending ${sig} failed`, { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  /** The process is gone (exit, close, or a spawn that failed): once. */
  #gone(run: Run): void {
    if (run.gone) return;
    run.gone = true;
    try { this.#facts(run, run.reader.end()); } catch { /* end() never throws */ }
    run.host.close();
    for (const t of run.timers) this.#d.clock.clearTimeout(t);
    run.timers.clear();
    const s = run.stop;
    if (s !== undefined && !s.done) {
      const h = s.mode === 'model' || s.mode === 'file' ? this.#built(run, 'stopped by fleetd before the worker wrote a handoff') : undefined;
      this.#stopDone(run, h);
    }
    if (!run.concluded && !run.cancelled) {
      const c = run.child;
      let tail = run.stderr;
      if (run.stderrCut) tail = tail.slice(tail.indexOf('\n') + 1);
      tail = redact(tail, run.secrets).slice(-STDERR_KEEP);
      run.log('error', 'claude: the process ended with no result', {
        attempt: run.spec.attemptId, code: c.exitCode, signal: c.signalCode, stderr: tail,
      });
      this.#conclude(run, this.#failed(run, 'harness', this.#built(run, 'the claude process ended with no result')));
    }
    if (run.sessionRow !== undefined) {
      try { this.#d.store.attempts.endSession(run.sessionRow); } catch (e) {
        run.log('warn', 'claude: ending the sessions row failed', { attempt: run.spec.attemptId, error: errText(e) });
      }
    }
    this.#emit(run, { ...this.#base(run), type: 'session', phase: 'end', how: run.cancelled ? 'cancel' : run.killedByUs ? 'killed' : 'exit' });
    this.#closeBox(run.line.proxy, run.secrets);
    run.log('info', 'claude: attempt cost', { attempt: run.spec.attemptId, costUSD: run.costCharged });   // G596
    run.ended = true;
    this.#runs.delete(run);
    run.frames = [];
    run.calls.clear();
    run.byRequest.clear();
    run.goneResolve();
  }

  // -------------------------------------------------------------------------------------
  // Endings, events, loops and active time.

  /**
   * The launch's ending, decided once (G435: at most one outcome event per attempt). While a stop is pending its caller
   * acts (the handle's caller, or a trip's failure): the stop resolves, with G445's handoff for a producer, and the
   * backend sends nothing itself. Otherwise `ev`, when given, goes through #send.
   */
  #conclude(run: Run, ev: EngineEvent | undefined): void {
    if (run.concluded) return;
    run.concluded = true;
    const s = run.stop;
    if (s !== undefined && !s.done) {
      this.#stopDone(run, s.mode === 'model' || s.mode === 'file' ? this.#built(run, 'stopped by fleetd before the worker wrote a handoff') : undefined);
      return;
    }
    if (ev !== undefined) this.#send(run, ev);
  }

  /** The one path an ending takes to the engine: at most one per launch, whoever sends it. */
  #send(run: Run, ev: EngineEvent): boolean {
    if (run.endingSent) return false;
    run.endingSent = true;
    this.#toEngine(run, ev);
    return true;
  }

  #failed(run: Run, failure: AttemptFailure, handoff: string | undefined): EngineEvent {
    return { kind: 'attempt-failed', task: run.spec.task.id, failure, ...withHandoff(handoff) };
  }

  /** G445's handoff, or a replacement's carried note when this session made no progress. */
  #built(run: Run, why: string): string | undefined {
    const s = run.spec;
    if (s.replacement && !run.progressed && typeof s.handoff === 'string' && s.handoff !== '') return s.handoff;
    return transcriptHandoff(run.line.configDir, why, {
      frames: run.frames, ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}), secrets: run.secrets,
    });
  }

  #toEngine(run: Run, ev: EngineEvent): void {
    // A refused result fails the attempt (harness) rather than leaving it running (backends/ending.ts).
    if (ev.kind === 'handoff' && ev.outcome === 'done') keepOutputs(this.#d.store.artifacts, run.spec.task.id, run.spec.artifactDir);
    deliverResult(this.#d.engine, ev, (stage, e) => run.log('error', stage === 'event' ? 'claude: engine event failed'
      : 'claude: failing the attempt after a refused result failed too', { kind: ev.kind, attempt: run.spec.attemptId, error: errText(e) }));
  }

  #base(run: Run): { attemptId: number; session: number; at: number } {
    return { attemptId: run.spec.attemptId, session: run.seq, at: this.#d.clock.now() };
  }

  #emitBase(run: Run, e: { type: 'held' | 'released' }): void {
    this.#emit(run, { ...this.#base(run), ...e });
  }

  #emit(run: Run, e: WorkerEvent): void {
    try { this.#d.emit(e); } catch (err) {
      run.log('error', 'claude: a worker event listener threw', { type: e.type, attempt: run.spec.attemptId, error: errText(err) });
    }
  }

  /** Emit, then feed the loop detector (7b) with the active time when given. */
  #out(run: Run, e: WorkerEvent, activeMs?: number): void {
    this.#emit(run, e);
    if (run.trip !== undefined || run.stop !== undefined || run.concluded) return;
    let t: LoopTrigger | null;
    try {
      t = run.loops.feed(e, activeMs !== undefined ? { activeMs } : {});
    } catch (err) {
      // A deep input (G464) overflows the detector's identity: no observation.
      run.log('warn', 'claude: the loop detector failed on an event', { attempt: run.spec.attemptId, type: e.type, error: errText(err) });
      return;
    }
    if (t !== null) this.#trip(run, 'loop', t);
  }

  #checkBudget(run: Run, activeMs: number): void {
    if (run.trip !== undefined || run.stop !== undefined || run.concluded) return;
    let budget: number;
    try { budget = activeBudgetMs(run.spec.task, run.spec.type, this.#d.config().policy); } catch { return; }
    if (activeMs > budget) this.#trip(run, 'active-time', { activeMs, budget });
  }

  /** §4: a trip stops with 'model' and fails the attempt with the trigger and the stop's handoff. */
  #trip(run: Run, failure: 'loop' | 'active-time', why: unknown): void {
    if (run.trip !== undefined || run.stop !== undefined || run.concluded || run.endingSent || !this.#current(run)) return;
    run.trip = failure;
    const task = run.spec.task.id;
    run.log('warn', `claude: ${failure === 'loop' ? 'a loop' : 'past the active-time budget'}; stopping for the handoff`,
      { attempt: run.spec.attemptId, task, why: safeText(why) });
    this.#stop(run, 'model').then((r) => {
      if (!this.#current(run)) return;   // the row ended meanwhile (a cancel): nothing to fail
      this.#send(run, { kind: 'attempt-failed', task, failure, ...withHandoff(r.handoff) });
    }, (e: unknown) => run.log('error', 'claude: stopping a tripped attempt failed', { attempt: run.spec.attemptId, error: errText(e) }));
  }

  /** A replacement's first sign of work: its carried handoff has been handed on (as EsaBackend). */
  #progress(run: Run): void {
    if (run.progressed) return;
    run.progressed = true;
    const s = run.spec;
    if (!s.replacement || !this.#current(run)) return;
    try {
      const cur = this.#d.store.attempts.get(s.attemptId)?.handoff;
      if (cur !== null && cur !== undefined && cur === s.handoff) this.#d.store.attempts.setHandoff(s.attemptId, null);
    } catch (e) {
      run.log('error', 'claude: clearing the carried handoff failed', { attempt: s.attemptId, error: errText(e) });
    }
  }

  #current(run: Run): boolean {
    try { return this.#d.store.attempts.get(run.spec.attemptId)?.state === 'running'; } catch { return false; }
  }

  #activeMs(attempt: number): number {
    try { return this.#ledger.activeMs(attempt); } catch { return 0; }
  }

  #span(run: Run, kind: 'request' | 'tool', start: number, end: number, callId: string | undefined, detail: Record<string, unknown>): void {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    try {
      this.#ledger.add({
        attempt: run.spec.attemptId, session: run.sessionRow ?? null, kind, started_at: Math.min(start, end), ended_at: end,
        ...(callId !== undefined ? { call_id: callId } : {}), detail,
      });
    } catch (e) {
      run.log('error', 'claude: writing a ledger span failed', { attempt: run.spec.attemptId, error: errText(e) });
    }
  }

  /** G445's in-memory frames (the last MAX_FRAMES, G458); consecutive text deltas join one frame. */
  #frame(run: Run, block: Record<string, unknown>): void {
    const last = run.frames.at(-1) as { message?: { content?: Record<string, unknown>[] } } | undefined;
    const lb = last?.message?.content?.[0];
    if (block.type === 'text' && lb?.type === 'text' && typeof lb.text === 'string' && typeof block.text === 'string') {
      lb.text += block.text;
      // Only the last LAST_TEXT_WORDS words are ever used (G445): keep a joined run near that.
      if (lb.text.length > FRAME_TEXT_CHECK) {
        const words = lb.text.split(/\s+/).filter(Boolean);
        if (words.length > LAST_TEXT_WORDS) lb.text = words.slice(-LAST_TEXT_WORDS).join(' ');
        // Text without whitespace (base64, say) is never cut by words: a character bound keeps the run finite.
        const t = lb.text as string;
        if (t.length > FRAME_TEXT_CHECK) lb.text = t.slice(-FRAME_TEXT_CHECK);
      }
      return;
    }
    run.frames.push({ type: 'assistant', message: { role: 'assistant', content: [block] } });
    if (run.frames.length > MAX_FRAMES) run.frames.splice(0, run.frames.length - MAX_FRAMES);
  }
}

// -------------------------------------------------------------------------------------
// The launch record.

type StopMode = 'model' | 'file' | 'judge' | 'quit';

interface StopState {
  mode: StopMode;
  promise: Promise<{ handoff?: string }>;
  resolve: (v: { handoff?: string }) => void;
  done: boolean;
  /** When the handoff request was last written. */
  requestedAt: number | undefined;
  /** A tool_result or result since the stop (G444's "tool boundary"). */
  boundary: boolean;
  /** A turn ended since the request was written: the worker has seen it, so later denies are ignored ones. */
  turnEndedSinceRequest: boolean;
  ignored: number;
  timers: TimerHandle[];
}

interface CallRec {
  /** As the engine names it. */
  tool: string;
  /** Without the `mcp__fleet__` prefix. */
  name: string;
  input: Record<string, unknown>;
  hookAt: number;
  /** When fleetd's answer was written (pacing and holds excluded from the tool's span, G446). */
  answeredAt?: number;
  allowed?: boolean;
  denied?: boolean;
  pinned?: CitationGroup[];
}

interface Run {
  spec: LaunchSpec;
  account: AccountName;
  secrets: string[];
  performer: Performer;
  tools: Set<string>;
  seq: number;
  line: ClaudeLine;
  child: ChildProcess;
  sessionRow: number | undefined;
  sessionId: string | undefined;
  log: ControlLog;
  reader: StreamReader;
  host: ControlHost;
  loops: LoopDetector;
  /** tool_use id → its callback. */
  calls: Map<string, CallRec>;
  /** request_id → tool_use id, until the answer is written. */
  byRequest: Map<string, string>;
  /** tool_use id → the callback id of the hook_callback seen for it (G432's stream-side guard). */
  hooked: Map<string, string>;
  /** tool_use ids the engine refused on their input before any hook (the `refusal` fact). */
  refused: Set<string>;
  /** 3c (G513): result-tool calls from their hook's arrival, unless denied; a fleet_ask's until its answer. While any
   *  is here every file-write callback is denied claude.outcome-recorded. */
  results: Map<string, string>;
  /** 3c (G514): file-write calls from their hook's arrival to their tool_result, unless denied; the value is the gate's
   *  pending check until it is decided. A result-tool callback waits for the pending checks, then is denied
   *  claude.write-in-flight while any is still here. */
  writes: Map<string, Promise<unknown> | undefined>;
  /** An ending went to the engine (at most one per launch, G435). */
  endingSent: boolean;
  /** Calls a stop denied (their row is the stop's, G466(2)). */
  stoppedCalls: Set<string>;
  frames: unknown[];
  stderr: string;
  stderrCut: boolean;
  /** The session's cost charged to the meter so far (G461, G464). */
  costCharged: number;
  turnRetried: boolean;
  turnRejected: RateLimit | undefined;
  /** The result tool recorded as the outcome (G435). */
  outcomeTool: string | undefined;
  /** The launch's one ending is decided (sent, or the stop's or cancel's caller acts). */
  concluded: boolean;
  /** G448: none; a fleet_ask at the gate; a question sent and not yet answered. */
  question: 'none' | 'asking' | 'open';
  waiting: boolean;
  nudged: boolean;
  held: boolean;
  ended: boolean;
  gone: boolean;
  goneP: Promise<void>;
  goneResolve: () => void;
  eof: boolean;
  killedByUs: boolean;
  termSent: boolean;
  cancelled: boolean;
  stop: StopState | undefined;
  trip: AttemptFailure | undefined;
  progressed: boolean;
  timers: Set<TimerHandle>;
  handle: AttemptHandle;
}

/** G460: a rejection's end: the top-level resetsAt, else the latest among its windows, else the end of the
 *  account's longest local window at `now`, else Infinity (down with no end). Never throws. Shared with 4i. */
export function rateUntil(r: RateLimit, config: () => FleetConfig, account: AccountName, now: number): number {
  const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  if (fin(r.resetsAt)) return r.resetsAt * 1000;
  let c: number | undefined;
  for (const w of Object.values(r.windows ?? {})) {
    if (w !== null && typeof w === 'object' && fin(w.resetsAt) && (c === undefined || w.resetsAt * 1000 > c)) c = w.resetsAt * 1000;
  }
  if (c !== undefined) return c;
  try {
    let span = 0;
    for (const w of config().accounts.get(account)?.anthropic?.budget.windows ?? []) if (fin(w.span_s) && w.span_s > span) span = w.span_s;
    if (span > 0) {
      const nowS = Math.floor(now / 1000);
      return (Math.floor(nowS / span) * span + span) * 1000;
    }
  } catch { /* no windows readable */ }
  return Infinity;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bareName = (tool: string): string => (tool.startsWith(FLEET_PREFIX) ? tool.slice(FLEET_PREFIX.length) : tool);
const withHandoff = (h: string | undefined): { handoff?: string } => (h === undefined ? {} : { handoff: h });

function errCode(e: unknown): string {
  const c = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === 'string' ? c : 'error';
}

/** An error as short text (never a deep value). */
function errText(e: unknown): string {
  try {
    const s = e instanceof Error ? e.message : typeof e === 'string' ? e : String(e);
    return s.length > 2048 ? s.slice(0, 2048) : s;
  } catch {
    return 'unprintable error';
  }
}

function safeText(v: unknown): string {
  try { return (JSON.stringify(v) ?? '').slice(0, 512); } catch { return 'unprintable'; }
}

function capMap<K, V>(m: Map<K, V>): void {
  while (m.size > MAX_FRAMES) {
    const k = m.keys().next();
    if (k.done) return;
    m.delete(k.value);
  }
}

function capSet<K>(s: Set<K>): void {
  while (s.size > MAX_FRAMES) {
    const k = s.keys().next();
    if (k.done) return;
    s.delete(k.value);
  }
}
