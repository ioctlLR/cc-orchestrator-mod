// wireFleetd: every fleetd component, in Lifecycle order (STEP-2-PLAN §1 "FleetPorts", "The outbox", §3 9b "main";
// DESIGN §4 Commits and snapshots, Cleanup, §4a, §5 Paused, §11a; G46, G54, G59, G75, G99, G240, G243, G311, G313,
// G328, G353, G400, R22). The seam and rules W1–W8 are pinned in the header of test/daemon/wiring.test.ts, C1 and C2
// in test/daemon/wiring-close.test.ts. main.ts is its thin caller (args, paths, the lock, signals, exit codes).
//
// Startup, one component at a time: config → store → esa (the ESA engine, built once from the config at start) →
// monitor → leases → engine (git, issues, artifacts, FleetPorts, the TemplateEngine) → gate (and its one sweep) →
// egress → backends (EsaBackend, the dev ScriptedBackend, the workers sub-port) → runners (bootstrap, test, integrate,
// land, merge, external checks, cleanup, the script acts, the LaunchSpec builder) → outbox (resumeEffects) →
// cleanup → external (resume, G243) → merge (the forge poll) → socket → startup-cleanup (a closed pipeline's leftovers,
// G46, in the background) → jobs → scheduler. So when the scheduler starts, a pending effect has settled; leftovers
// may still be going, and nothing waits on them (W4).
//
// Shutdown is Lifecycle's reverse: the scheduler is closed first (no tick, no launch); then `jobs` stops every live
// local job with a handoff, /fleet stop's path (5a's stopAttempt: 'model' only on a resident model with no lease
// wait and no swap open), leaving its attempts row running with that handoff for the next start's replacement
// (G59); then the socket, the polls and the rest. R22: the pool's and ESA's shutdowns are each bounded
// (CLOSE_BOUND_MS), since ESA's requeue timer after a forced revoke is not cancelled by close().
//
// The Anthropic half (4k; rules in test/daemon/wiring-anthropic.test.ts): `engine` builds one AnthropicMeter (the
// TemplateEngine's steering, G438) and one AnthropicDowns (G439; each usage fact the meter records calls its up(),
// G468); `backends` checks the realpath of --claude-bin's `--version` once (G442: a refusal is the engineer's
// `claude-version` issue, and the Anthropic tasks of accounts with a token wait with its reason), builds one
// ClaudeBackend and haiku()'s deps (step 3's), and starts the token-expiry checks (G440). The scheduler and `jobs`
// read the ClaudeBackend's launch and live at call time; `jobs` stops each live Claude process with the file handoff
// (never a model turn, G444) beside the local jobs. The socket serves 4f's `token` call.
//
// At each attempt's end (the engine's onAttemptEnded): the gate drops its streak, the attempt is snapshotted under
// refs/fleet/<root>/<task>/<attempt>/<seq> when its root has a worktree (G400; serial() on the worktree's git dir
// orders it before a close's cleanup), and the scheduler ticks. Socket calls that reach the engine or the gate kick
// a tick after them, as do the events the backends, the gate and the runners deliver.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Engine } from 'external-subagents/core';
import { ClaudeBackend, type AnthropicDown, type SpawnFn } from '../anthropic/backend.ts';
import { AnthropicDowns, startTokenExpiryChecks, type DownState } from '../anthropic/down.ts';
import { haiku, type HaikuDeps } from '../anthropic/haiku.ts';
import { tokenStatus } from '../anthropic/token.ts';
import { AnthropicMeter } from '../anthropic/usage.ts';
import { MEASURED_CLAUDE_VERSION, VERSION_ISSUE_KEY, checkClaudeVersion, type ClaudeVersionCheck } from '../anthropic/version.ts';
import { ScriptedBackend } from '../backends/scripted.ts';
import type { AttemptHandle, LaunchSpec } from '../backends/types.ts';
import type { ConfigSource, FleetConfig, TemplateDef } from '../config/types.ts';
import { getentResolver } from '../config/users.ts';
import { watchConfig } from '../config/watch.ts';
import { EgressProxy, type Refusal } from '../egress/proxy.ts';
import { EsaBackend } from '../esa/backend.ts';
import { LeasePool } from '../esa/leases.ts';
import { stopAttempt, workersPort } from '../esa/replace.ts';
import { ensureExchangeDir } from '../exchange/dirs.ts';
import { buildFirstTurn } from '../exchange/first-turn.ts';
import { gitDiffNames } from '../exchange/gate-inputs.ts';
import { GitCommits } from '../git/commits.ts';
import { gitEnv } from '../git/env.ts';
import { git } from '../git/run.ts';
import { gitActive, GitSnapshots } from '../git/snapshots.ts';
import { gateTree, treeAtCall } from '../git/tree-view.ts';
import { GitWorktrees } from '../git/worktrees.ts';
import { createCitationValidator } from '../policy/citations.ts';
import { PolicyGate } from '../policy/gate.ts';
import { ARTIFACT_DIR_MODE, artifactDir, DiskArtifacts } from '../ports/artifacts.ts';
import { closePort, type ClosePort } from '../ports/close.ts';
import { HaikuChooser } from '../ports/haiku-chooser.ts';
import { FleetPorts, type SubPorts } from '../ports/fleet-ports.ts';
import { StoreIssues } from '../ports/issues.ts';
import { makeEngine } from '../router/esa-config.ts';
import { RouterMonitor } from '../router/monitor.ts';
import { readRouterKey } from '../router/router-key.ts';
import { BootstrapPending, Bootstrapper, needsBootstrap } from '../runners/bootstrap/index.ts';
import { ResyncWatcher } from '../runners/bootstrap/resync.ts';
import { Cleanup } from '../runners/cleanup.ts';
import { ExternalChecks } from '../runners/external.ts';
import { startGithubTokenChecks } from '../runners/github-token.ts';
import { Integrate, integrateEvent } from '../runners/integrate.ts';
import { Land } from '../runners/land.ts';
import { Merge, mergeEvent } from '../runners/merge.ts';
import { syncAndReport } from '../runners/forge-sync.ts';
import { CheckReports } from '../runners/check-report.ts';
import { ScriptRunner } from '../runners/run.ts';
import { TestRun, testRunEvent } from '../runners/test-run.ts';
import { bootstrapAsks } from '../runners/bootstrap/asks.ts';
import type { ScriptName } from '../config/refs.ts';
import { Scheduler, type LaunchSpecInput, type ScriptAct } from '../scheduler/loop.ts';
import { buildCalls } from '../socket/handlers/index.ts';
import { gcCall } from '../socket/handlers/gc.ts';
import { guideCall } from '../socket/handlers/guide.ts';
import { parcelImportCall } from '../socket/handlers/parcel-import.ts';
import { parcelCalls, type ParcelDeps } from '../socket/handlers/parcels.ts';
import { pauseCall } from '../socket/handlers/pause.ts';
import { projectAddCall } from '../socket/handlers/project-add.ts';
import { projectRemoveCall } from '../socket/handlers/project-remove.ts';
import { projectMergeJsonCall } from '../socket/handlers/project-merge-json.ts';
import { resultCall } from '../socket/handlers/result.ts';
import { resumeCall } from '../socket/handlers/resume.ts';
import { stopCall } from '../socket/handlers/stop.ts';
import { tokenCall } from '../socket/handlers/token.ts';
import { peerCred } from '../socket/peer.ts';
import { issueCall, issueLinkCall, issueDismissCall, issueOpenCall, issuesCall } from '../socket/handlers/issue.ts';
import { readUplinkConfig, UplinkClient } from '../uplink/client.ts';
import { makeDispatcher } from '../uplink/dispatch.ts';
import { fileCalls, pullUploads, type FilesDeps } from '../uplink/files.ts';
import { ProjectInference } from '../uplink/project.ts';
import { issuePusher } from '../uplink/push.ts';
import { SocketServer } from '../socket/server.ts';
import { Store } from '../store/store.ts';
import { TemplateEngine, type EngineEvent } from '../templates/engine.ts';
import { landingRung } from '../templates/ladder.ts';
import { validateTemplates } from '../templates/validate.ts';
import { WakeQueue } from '../wakes/queue.ts';
import { Digester } from '../wakes/digester.ts';
import { realClock, type Clock, type TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { MOD_DIR, type Args } from './args.ts';
import { Lifecycle, type Component } from './lifecycle.ts';
import type { Paths } from './paths.ts';
import { fleetToolchains, fleetTools, toolDirs } from './tools.ts';
/** How long a pipeline marked stale stays before fleetd cancels it (G246: unspecified; G352: belongs in policy.json). */
const STALE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
/** 6d's external:ci poll and the forge-merge poll (G421: not in policy.json yet). */
export const EXTERNAL_POLL_MS = 60_000;
export const FORGE_POLL_MS = 60_000;
/** R22: the most shutdown waits on the lease pool's close and on ESA's shutdown, each. */
export const CLOSE_BOUND_MS = 3000;
/** The most shutdown waits for cleanups still running (idempotent: startup cleanup retakes what they leave). */
export const CLEANUP_BOUND_MS = 3000;
/** The most shutdown waits for the live jobs' handoff stops. */
export const JOB_STOP_BOUND_MS = 30_000;

/** Config files read only at start (the ESA engine's router URL and profiles, the monitor's cadences). */
const RESTART_FILES = new Set(['endpoints.json', 'esa-profiles.json']);

/** fleetd's own git hooks (git_stream's core.hooksPath): shipped with fleetd, outside every clone. */
const GIT_HOOKS_DIR = path.resolve(import.meta.dirname, '..', '..', 'assets', 'git-hooks');

/** 3j: the digester's tick period (W9: at most 1 s, below digest_quiet_ms). */
const DIGEST_TICK_MS = 1_000;

/** Where G75's refused-egress log goes: <state>/egress/refused.jsonl, one Refusal as JSON per line. */
const EGRESS_LOG = 'refused.jsonl';

export interface WireDeps {
  args: Args; paths: Paths; clock?: Clock;
  /** 4k (tests only): spawns the Anthropic line in place of 4a's spawnSandboxed, for ClaudeBackend and Haiku. */
  claudeSpawn?: SpawnFn;
  /** 3j (tests only): every Haiku caller (the chooser, the digester) calls this in place of haiku(). */
  haikuCall?: typeof haiku;
}

export interface FleetdParts {
  store: Store; engine: TemplateEngine; ports: FleetPorts; subPorts: SubPorts; gate: PolicyGate;
  esa: Engine; leases: LeasePool; monitor: RouterMonitor; esaBackend: EsaBackend; scripted?: ScriptedBackend;
  egress: EgressProxy; cleanup: Cleanup; external: ExternalChecks; merge: Merge;
  scripts: Record<string, ScriptAct>; launchSpec: (i: LaunchSpecInput) => Promise<LaunchSpec>;
  scheduler: Scheduler; server: SocketServer;
  /** 4k (test/daemon/wiring-anthropic.test.ts): the Anthropic half. */
  meter: AnthropicMeter; claude: ClaudeBackend; downs: AnthropicDowns; claudeVersion: ClaudeVersionCheck;
  /** 4i's haiku() deps, bound for step 3 (nothing in step 2 calls it). */
  haikuDeps: HaikuDeps;
  /** 3j: Haiku digests prepared off the poll; poll_wakes renders with it. */
  digester: Digester;
}

export interface Fleetd {
  /** The very objects registered with Lifecycle, in order. */
  readonly components: Component[];
  /** Each part set when its component starts. */
  readonly parts: Partial<FleetdParts>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `p`, or undefined once `ms` passed (the timer unref'd): shutdown never hangs on it. */
async function bounded<T>(what: string, p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => { log('warn', `shutdown: ${what} did not settle in ${ms} ms; not waiting`); resolve(undefined); }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The realpath of `f`, or `f` itself when it cannot be resolved (no file: the version check then refuses). */
function realpathOr(f: string): string {
  try {
    return fs.realpathSync(f);
  } catch {
    return f;
  }
}

/** The engineer account (who gets fleetd's own issues), if one is configured. */
function engineerAccount(cfg: FleetConfig): string | undefined {
  for (const [name, a] of cfg.accounts) if (a.engineer === true) return name;
  return undefined;
}

export function wireFleetd(d: WireDeps): Fleetd {
  const { args, paths: p } = d;
  const clock = d.clock ?? realClock;
  const fleetUid = process.getuid!();
  const parts: Partial<FleetdParts> = {};
  const components: Component[] = [];
  const add = (c: Component): void => { components.push(c); };

  let source!: ConfigSource;
  let store!: Store;
  let esa!: Engine;
  let esaLive = false;
  let monitor!: RouterMonitor;
  let leases!: LeasePool;
  let worktrees!: GitWorktrees;
  let snapshots!: GitSnapshots;
  let ports!: FleetPorts;
  let artifacts!: DiskArtifacts;
  let issues!: StoreIssues;
  let engine!: TemplateEngine;
  let gate!: PolicyGate;
  let egress!: EgressProxy;
  let esaBackend!: EsaBackend;
  /** G422: made with the bootstrapper (the runners part); the backends' events reach it from then on. */
  let resync: ResyncWatcher | undefined;
  let scripted: ScriptedBackend | undefined;
  let close!: ClosePort;
  let cleanup!: Cleanup;
  let external!: ExternalChecks;
  let merge!: Merge;
  let server: SocketServer | undefined;
  let scheduler: Scheduler | undefined;
  let meter!: AnthropicMeter;
  let downs!: AnthropicDowns;
  let claude!: ClaudeBackend;
  let claudeVersion: ClaudeVersionCheck | undefined;
  let expiry: { stop(): void } | undefined;
  let githubExpiry: { stop(): void } | undefined;
  let digester!: Digester;
  let projectInference: ProjectInference | undefined;
  let digestTimer: TimerHandle | undefined;
  const config = (): FleetConfig => source.current();
  const kick = (): void => { scheduler?.kick(); };
  /** The engine's handle for everything outside the scheduler: a tick follows each event. */
  const events = { handle: async (ev: EngineEvent): Promise<void> => { try { await engine.handle(ev); } finally { kick(); } } };
  // The ClaudeBackend's live() read at each call (a test replaces it on the instance once the scheduler starts).
  const live = (): AttemptHandle[] => [...esaBackend.live(), ...(scripted?.live() ?? []), ...(claude?.live() ?? [])];
  /** G442 then G439: why the account's Anthropic launches wait (the version refusal first), or undefined. */
  const anthropicDown = (account: string): string | undefined => {
    if (claudeVersion !== undefined && !claudeVersion.ok) return `Anthropic launches are refused: ${claudeVersion.reason}`;
    return downs.reason(account);
  };
  const anthropicState = (account: string): DownState | undefined => {
    if (claudeVersion !== undefined && !claudeVersion.ok) return { kind: 'config', reason: anthropicDown(account) ?? '', since: clock.now() };
    return downs.state(account);
  };
  const reportDown = (account: string, why: AnthropicDown): void => { downs.report(account, why); };
  /** A token file present but refused by 4f's file checks (link, type, owner, mode): its reason, else undefined. */
  const tokenRefused = (account: string): string | undefined => {
    const r = tokenStatus(p, account, config().policy, clock.now(), { uid: fleetUid }).refused;
    return r === undefined ? undefined : `the token file for ${account} is refused (${r}): fix it or run \`fleet token set ${account}\``;
  };

  add({
    name: 'config',
    start: () => {
      source = watchConfig(p.configDir, { users: getentResolver(), fleetUid, dev: args.dev, validateTemplates, clock });
      const errors = source.current().errors;
      if (errors.length > 0) log('warn', 'config errors', { count: errors.length, files: errors.map((e) => e.file) });
    },
    stop: () => { source.close(); },
  });
  add({
    name: 'store',
    start: () => { store = Store.open(p.db, clock); parts.store = store; },
    stop: () => { store.close(); },
  });
  add({
    name: 'esa',
    start: () => {
      esa = makeEngine(config(), p);
      parts.esa = esa;
      // Built once: an edit to what it (or the monitor's cadences) reads applies only on a restart.
      // ConfigSource has no off(), so a flag silences the listener after stop.
      esaLive = true;
      source.on('change', (_cfg, files) => {
        const needRestart = files.filter((f) => RESTART_FILES.has(f));
        if (esaLive && needRestart.length > 0) log('warn', `restart fleetd to apply ${needRestart.join(', ')}`);
      });
    },
    stop: async () => { esaLive = false; await bounded('the ESA engine\'s shutdown', esa.shutdown(), CLOSE_BOUND_MS); },
  });
  add({
    name: 'monitor',
    start: () => {
      monitor = new RouterMonitor({ reads: esa.router, keyFile: p.routerKey, config, store, clock });
      parts.monitor = monitor;
      monitor.start();
    },
    stop: () => monitor.stop(),
  });
  add({
    name: 'leases',
    start: () => { leases = new LeasePool({ esa, clock }); parts.leases = leases; },
    // R22: a forced revoke leaves ESA's requeue timer pending; shutdown does not wait on the pool.
    stop: async () => { await bounded('the lease pool\'s close', leases.close(), CLOSE_BOUND_MS); },
  });
  add({
    name: 'engine',
    start: () => {
      worktrees = new GitWorktrees({
        paths: p, store, config,
        // `issues` is read at call time (set just below, before any spec can start).
        syncTarget: (key, root) => syncAndReport({ paths: p, config, issues }, key, root),
      });
      snapshots = new GitSnapshots({ paths: p, store, worktrees });
      const commits = new GitCommits({ paths: p, store, worktrees });
      issues = new StoreIssues({ store });
      artifacts = new DiskArtifacts({ store, paths: p });
      ports = new FleetPorts({
        store, paths: p, issues, artifacts,
        git: {
          commitGate: (t, k) => commits.commitGate(t, k),
          snapshotAndReset: (root, to, k) => snapshots.snapshotAndReset(root, to, k),
          ownsRef: (root, ref) => snapshots.ownsRef(root, ref),
        },
      });
      parts.ports = ports;
      downs = new AnthropicDowns({
        clock, config, issues,
        tokenSetAt: (a) => tokenStatus(p, a, config().policy, clock.now(), { uid: fleetUid }).setAt,
      });
      parts.downs = downs;
      // G468: a usage fact is the API answering for the account, so an api down clears and its backoff resets.
      meter = new AnthropicMeter({ store, config, clock, onUsage: (a) => downs.up(a) });
      parts.meter = meter;
      // The gate starts after the engine (it holds the engine); an attempt cannot end before both exist.
      engine = new TemplateEngine({
        store, config, ports, clock, steering: (a) => meter.steering(a),   // G438
        onAttemptEnded: (a) => attemptEnded(a),
      });
      parts.engine = engine;
    },
    stop: () => {},
  });
  /** G400: the gate's streak dropped, the attempt's end snapshotted (when its root has a worktree), a tick. */
  const attemptEnded = (attempt: number): void => {
    resync?.unwatch(attempt);
    try {
      gate.attemptEnded(attempt);
    } catch (e) {
      log('error', 'gate: attemptEnded failed', { attempt, err: errText(e) });
    }
    const row = store.attempts.get(attempt);
    const task = row === undefined ? undefined : store.tasks.get(row.task);
    const root = task === undefined ? undefined : store.tasks.get(task.root);
    if (root?.worktree !== null && root?.worktree !== undefined) {
      snapshots.snapshot(attempt, 'end').catch((e: unknown) => log('warn', 'snapshot at an attempt\'s end failed', { attempt, err: errText(e) }));
    }
    kick();
  };
  add({
    name: 'gate',
    start: () => {
      // The gate's tree is the one fleetd writes at each result-tool call (7a, §4a Out: write-tree, no ref).
      gate = new PolicyGate({
        store, config, clock, engine: events, citations: createCitationValidator(), tree: gateTree({ store, snapshots, worktrees }),
      });
      parts.gate = gate;
      // 4b: asks raise their issue as they are made; this catches any an older fleetd left without one.
      try {
        gate.sweep();
      } catch (error) {
        log('error', 'gate sweep failed', { error });
      }
    },
    stop: () => {},
  });
  add({
    name: 'egress',
    start: () => {
      // G75: refusals persisted as JSONL under <state>/egress/ (kept apart from the proxy's runDir).
      const dir = path.join(p.stateDir, 'egress');
      const file = path.join(dir, EGRESS_LOG);
      egress = new EgressProxy({
        runDir: p.egressRun, clock,
        log: (r: Refusal) => {
          try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
            fs.appendFileSync(file, `${JSON.stringify(r)}\n`, { mode: 0o640 });
          } catch (e) {
            log('error', 'egress: persisting a refusal failed', { sandbox: r.sandbox, reason: r.reason, err: errText(e) });
          }
        },
      });
      parts.egress = egress;
    },
    stop: () => {},
  });
  add({
    name: 'backends',
    start: async () => {
      const claudeBin = realpathOr(args.claudeBin ?? path.join(os.homedir(), '.local', 'bin', 'claude'));
      claudeVersion = await checkClaudeVersion(claudeBin);
      parts.claudeVersion = claudeVersion;
      if (!claudeVersion.ok) {
        log('error', 'claude version check refused: Anthropic launches are refused', { claudeBin, reason: claudeVersion.reason });
        const engineer = engineerAccount(config());
        if (engineer !== undefined) {
          issues.raiseIssue({
            account: engineer, kind: 'claude-version', standalone_key: VERSION_ISSUE_KEY,
            title: 'the claude binary fleetd runs is refused', text: `${claudeVersion.reason}. Anthropic launches wait until fleetd restarts with a good --claude-bin (G442).`,
          });
        }
      } else if (!claudeVersion.measured) {
        log('warn', `claude ${claudeVersion.version} is not ${MEASURED_CLAUDE_VERSION}: re-check DESIGN §13`, { claudeBin, version: claudeVersion.version });
      }
      esaBackend = new EsaBackend({
        esa, leases, gate, engine: events, store, monitor, config, paths: p, clock,
        emit: (e) => resync?.feed(e),   // G422: 6b's ResyncWatcher
        treeHash: (root) => snapshots.treeHash(root),   // G328
      });
      parts.esaBackend = esaBackend;
      if (args.dev) {
        scripted = new ScriptedBackend({ configDir: p.configDir, dev: true, gate, engine: events, store, config, clock });
        parts.scripted = scripted;
      }
      const spawn = d.claudeSpawn !== undefined ? { spawn: d.claudeSpawn } : {};
      claude = new ClaudeBackend({
        gate, engine: events, store, config, paths: p, clock, egress, meter,
        emit: (e) => resync?.feed(e),   // G422, as EsaBackend's
        treeHash: (root) => snapshots.treeHash(root),
        claudeBin, modDir: args.modDir ?? MOD_DIR, down: reportDown, ...spawn,
        ...(args.dev && process.env.FLEET_DEV_CLAUDE_DEBUG === '1' ? { debugFiles: true } : {}),
      });
      parts.claude = claude;
      // 4i's haiku(), bound for step 3 (nothing in step 2 calls it).
      parts.haikuDeps = { paths: p, config, clock, egress, meter, claudeBin, down: reportDown, ...spawn };
      // 3i: the type chooser; the head is agents/haiku.json's prompt, read at each choice (G489).
      const call = d.haikuCall ?? haiku;
      const systemHead = (): string =>
        fs.readFileSync(path.resolve(p.configDir, config().agents.get('haiku')?.system_prompt_file ?? ''), 'utf8').trim();
      ports.set({
        chooser: new HaikuChooser({ call, deps: parts.haikuDeps, config, store, meter, configDir: p.configDir, systemHead }),
      });
      // STEP-5-PLAN item 5: the connector's fleet_assign with no project.
      projectInference = new ProjectInference({ call, deps: parts.haikuDeps, config, store, paths: p, meter, systemHead });
      // 3j: digests prepared off the poll; ticked well inside policy.haiku.digest_quiet_ms (5 s by default).
      digester = new Digester({ store, call, deps: parts.haikuDeps, config, clock, meter, systemHead });
      parts.digester = digester;
      digestTimer = clock.setInterval(() => { void digester.tick(); }, DIGEST_TICK_MS);
      expiry = startTokenExpiryChecks({ paths: p, config, clock, issues, uid: fleetUid });
      githubExpiry = startGithubTokenChecks({ paths: p, config, clock, issues, uid: fleetUid });   // 7f, G541
      // The engine's stop and answers: a cancelled or superseded task's handoff is never read, so its job stops
      // with the session-file handoff, never a model turn (as the loop's stale stop, G294).
      ports.set({
        workers: workersPort({
          store, resident: () => false,
          backend: { live },
          requeue: (task, reason) => { void events.handle({ kind: 'outage', task, reason }).catch((err: unknown) => log('error', 'requeueing an answered task failed', { task, err })); },
        }),
      });
    },
    stop: () => {
      expiry?.stop(); expiry = undefined;
      githubExpiry?.stop(); githubExpiry = undefined;
      if (digestTimer !== undefined) clock.clearInterval(digestTimer);
      digester?.stop();
      digestTimer = undefined;
    },
  });
  add({
    name: 'runners',
    start: () => {
      const runner = new ScriptRunner({ paths: p, worktrees, home: os.homedir(), egress });
      const tools = fleetTools(os.homedir());
      const bootstrap = new Bootstrapper({
        paths: p, store, config, clock, runner, tools, toolchains: fleetToolchains(tools, toolDirs(os.homedir())), home: os.homedir(), issues,
        // G423: asks are the gate's (bootstrapAsks); fleetd's own downloads (uv's sdists) are not built yet.
        asks: bootstrapAsks({ store, gate }),
        download: async (dl) => { throw new Error(`fleetd's own downloads are not wired yet (G423): ${dl.url}`); },
        failRoot: (f) => failRoot(f),
      });
      resync = new ResyncWatcher({ bootstrap, worktree: (root) => store.tasks.get(root)?.worktree ?? '' });
      const testRun = new TestRun({ paths: p, store, config, worktrees, runner, issues, artifacts, tools });
      const integrate = new Integrate({ paths: p, store, config, worktrees, runner, bootstrap, artifacts, issues });
      const land = new Land({ paths: p, store, config, worktrees, runner, artifacts, issues, tools, bootstrap });
      merge = new Merge({
        paths: p, store, config, worktrees, runner, wakes: new WakeQueue(store), artifacts, issues, events, clock, intervalMs: FORGE_POLL_MS,
      });
      parts.merge = merge;
      external = new ExternalChecks({ paths: p, store, config, artifacts, issues, events, clock, intervalMs: EXTERNAL_POLL_MS });
      parts.external = external;
      cleanup = new Cleanup({
        paths: p, store, config, clock, issues, events, staleGraceMs: STALE_GRACE_MS,
        streamOpen: (clone) => server?.streamOpen(clone) ?? false,   // G353
        gitBusy: (clone) => gitActive(clone),                         // G313: fleetd's serial() git acts
      });
      parts.cleanup = cleanup;
      close = closePort({ store, issues, cleanup, worktrees, live, clock });
      ports.set({ external, cleanup: close, reports: new CheckReports({ paths: p, store, config, artifacts }) });
      parts.subPorts = ports.subPorts();
      // W3: the script acts (G380). An outcome with no event (G241, G334, G370) leaves the task running and the
      // runner's issue standing.
      const scripts: Record<ScriptName, ScriptAct> = {
        test: async (t) => testRunEvent(await testRun.run(t)),
        integrate: async (t) => integrateEvent(t, await integrate.run(t)),
        land: (t) => land.run(t),
        build: (t) => land.buildOnly(t),
        deploy: (t) => land.deployOnly(t),
        merge: async (t) => mergeEvent(t, await merge.run(t)),
      };
      parts.scripts = scripts;
      parts.launchSpec = (i) => launchSpec(i, bootstrap);
    },
    stop: () => {},
  });
  /**
   * G423, DESIGN §4 Bootstrap "a failing bootstrap fails the pipeline root before any attempt starts": each running
   * task of the root (the one being launched) has its attempts row ended cancelled (no attempt used) and escalates with
   * a bootstrap trigger, through the engine's own ops; with none running, an issue for the account instead.
   */
  const failRoot = async (f: { root: number; reason: string; report?: string }): Promise<void> => {
    const trigger = { kind: 'bootstrap', root: f.root, reason: f.reason, ...(f.report !== undefined ? { report: f.report } : {}) };
    const running = store.tasks.byRoot(f.root).filter((t) => t.state === 'running'
      && store.attempts.byTask(t.id).some((a) => a.state === 'running'));
    for (const t of running) {
      await engine.execute([
        { op: 'end-attempt', task: t.id, end: { state: 'cancelled', ended_by: 'bootstrap' } },
        { op: 'escalate', task: t.id, trigger, reason: `the bootstrap of its worktree failed: ${f.reason}`, rung: landingRung(trigger) },
      ]).catch((e: unknown) => log('error', 'bootstrap: escalating a failed bootstrap failed', { root: f.root, task: t.id, err: errText(e) }));
    }
    kick();
    if (running.length > 0) return;
    const pl = store.pipelines.get(f.root);
    if (pl === undefined) return;
    issues.raiseIssue({ account: pl.account, kind: 'bootstrap', root: f.root, title: `the bootstrap of pipeline ${f.root} failed`,
      text: `${f.reason}${f.report !== undefined ? ` (report: ${f.report})` : ''}` });
  };
  /** The LaunchSpec for a claimed task (W5): its worktree (bootstrapped once), artifact and exchange dirs, first turn. */
  const launchSpec = async (i: LaunchSpecInput, bootstrap: Bootstrapper): Promise<LaunchSpec> => {
    const t = i.task;
    const pl = store.pipelines.get(t.root);
    if (pl === undefined) throw new Error(`launch: task ${t.id} has no pipeline`);
    if (t.project === null) throw new Error(`launch: task ${t.id} has no project, so no worktree to run in`);
    const card = (pl.template_def as TemplateDef).parent !== undefined;
    const rec = card ? await worktrees.ensureCard(t.root) : await worktrees.ensureSpec(t.root);
    // DESIGN §4 Bootstrap: once per worktree, before the first attempt that depends on it (D-P14(3): a type that runs
    // code; a read-only type launches on the bare worktree). A card's failure fails its root.
    if (needsBootstrap(i.type)) {
      if (card) {
        const spec = pl.parent_task === null ? undefined : store.tasks.get(pl.parent_task)?.root;
        if (spec !== undefined && bootstrap.status(spec) === undefined) await bootstrap.bootstrap({ root: spec, kind: 'spec' });
      }
      // A root whose last bootstrap failed or waited is bootstrapped again (a retry, or the ask now answered; G423).
      let st = bootstrap.status(t.root);
      if (st === undefined || !st.ok) st = await bootstrap.bootstrap({ root: t.root, kind: card ? 'card' : 'spec' });
      // G423: an ask waits on a person: defer the launch (no attempt used); the scheduler skips the root until it is answered.
      if (!st.ok && st.pending === true && st.ask !== undefined) throw new BootstrapPending(t.root, st.ask);
      // A card's failRoot has escalated the task: this launch delivers nothing (the loop's attempt-failed is then refused).
      // Any other root's launch fails as a harness failure, which goes to the user (ladder.ts isHarness).
      if (!st.ok) throw new Error(`the bootstrap of ${card ? 'card' : 'root'} ${t.root}'s worktree failed: ${st.reason ?? 'no reason given'}`);
    }
    const art = artifactDir(p, t.id);
    fs.mkdirSync(art, { recursive: true, mode: ARTIFACT_DIR_MODE });
    const session = i.replacement ? store.attempts.sessions(i.attemptId).length + 1 : 1;
    const exch = ensureExchangeDir(p, t.id, i.attemptId, session);
    const ft = await buildFirstTurn({
      paths: p, store, engine, artifacts, citations: createCitationValidator(),
      current: (revs, cited) => treeAtCall({ store, snapshots, worktrees }, t.id, { revs, paths: cited }),
      gate: { config, diffNames: (root, from, to) => gitDiffNames(worktrees.envFor(root), from, to) },   // 3g
    }, {
      task: t.id, attempt: i.attemptId, worktree: rec.worktree, exchangeDir: exch,
      ...(i.handoff !== undefined ? { handoff: { summary: i.handoff, citations: [] } } : {}),
      role: { type: i.type },   // 3f; local types too since 2026-11-09 (the same task, the same first turn)
    });
    return {
      task: t, attemptId: i.attemptId, attemptN: i.attemptN, type: i.type, account: i.account,
      worktree: rec.worktree, gitDir: rec.gitDir, artifactDir: art, exchangeDir: exch, firstTurn: ft.text,
      replacement: i.replacement, ...(i.handoff !== undefined ? { handoff: i.handoff } : {}), namedPaths: ft.namedPaths,
    };
  };
  add({
    // STEP-2-PLAN §1 "The outbox" (0b): effects a previous process committed but did not settle are re-issued
    // before anything can start work. Never rejects.
    name: 'outbox',
    start: () => engine.resumeEffects(),
    stop: () => {},
  });
  let startupRoots: number[] = [];
  add({
    // Stopped after everything that can close a pipeline. The startup pass is its own component, after the socket;
    // what it may clean is fixed here, before listen and the scheduler: anything closing later has its own effect.
    name: 'cleanup',
    start: () => { startupRoots = store.pipelines.ended().map((pl) => pl.root); },
    stop: async () => { await bounded('pending cleanups', close.settled(), CLEANUP_BOUND_MS); },
  });
  add({
    name: 'external',
    start: () => { external.resume(); },   // G243: poll-external settles when issued, so the polls resume here
    stop: () => { external.stop(); },
  });
  add({
    name: 'merge',
    start: () => { merge.start(); },        // 6d's forge-merge poll
    stop: () => { merge.stop(); },
  });
  add({
    name: 'socket',
    start: async () => {
      const parcelDeps: ParcelDeps = {
        store, config, parcelsDir: p.parcels, projectsDir: p.projects,
        git: { run: (gitDir, a, o) => git(gitEnv(p, { gitDir }), a, o) },
      };
      // A socket call that reaches the engine or the gate is followed by a tick.
      const kicking = {
        assign: (...a: Parameters<TemplateEngine['assign']>) => { try { return engine.assign(...a); } finally { kick(); } },
        handle: events.handle,
        approveAhead: (...a: Parameters<TemplateEngine['approveAhead']>) => { try { engine.approveAhead(...a); } finally { kick(); } },
      };
      const gateCalls = {
        approve: (...a: Parameters<PolicyGate['approve']>) => { try { gate.approve(...a); } finally { scheduler?.retryStalled(); kick(); } },
        deny: (...a: Parameters<PolicyGate['deny']>) => { try { gate.deny(...a); } finally { scheduler?.retryStalled(); kick(); } },
      };
      const sched = {
        pause: () => { scheduler?.pause(); },
        resume: () => { scheduler?.resume(); },
        stop: () => scheduler?.stop() ?? 0,
        state: () => scheduler?.state() ?? 'running',
      };
      const calls = [
        ...buildCalls({ engine: kicking, gate: gateCalls, monitor, keyStatus: () => readRouterKey(p.routerKey), store, config, dev: args.dev, anthropicState }),
        projectAddCall({ paths: p, configDir: p.configDir, config }),
        projectRemoveCall({ paths: p, configDir: p.configDir, config, store, now: () => clock.now() }),
        projectMergeJsonCall({ configDir: p.configDir, config }),
        ...parcelCalls(parcelDeps), parcelImportCall(parcelDeps),
        resultCall({ store, config, paths: p }), guideCall({ store, config }), gcCall({ store, config, cleanup }),
        pauseCall({ config, scheduler: sched }), resumeCall({ config, scheduler: sched }), stopCall({ config, scheduler: sched }),
        tokenCall({
          config,
          tokenStatus: (a) => {
            const down = anthropicDown(a);
            return tokenStatus(p, a, config().policy, clock.now(), { uid: fleetUid, ...(down !== undefined ? { down } : {}) });
          },
        }),
      ];
      server = new SocketServer({
        store, config: source, clock, peerCred, fleetUid, dev: args.dev, calls,
        wakeRenderer: (cs, k) => digester.render(cs, k),
        gitStream: { paths: p, hooksDir: GIT_HOOKS_DIR },
      });
      parts.server = server;
      await server.listen(p.socket);
    },
    stop: async () => { await server?.close(); },
  });
  let uplink: UplinkClient | undefined;
  add({
    // STEP-5-PLAN §3: the outbound socket to the Worker, after the socket server (its route table) and stopped
    // before it. No worker.json: off. A bad worker.json or uplink.key is logged and leaves it off; fleetd still runs.
    name: 'uplink',
    start: () => {
      let cfg;
      try { cfg = readUplinkConfig(p.configDir); } catch (e) { log('error', 'uplink: off', { err: errText(e) }); return; }
      if (cfg === undefined || server === undefined) return;
      const files: FilesDeps = { store, config, paths: { tasks: p.tasks, parcels: p.parcels }, base: cfg.base, key: cfg.key };
      const dispatch = makeDispatcher({
        config, server, now: () => clock.now(),
        own: [issueCall({ store, config }), issueOpenCall({ store, config }), issuesCall({ store, config }), issueLinkCall({ store, config }), issueDismissCall({ store, config }), ...fileCalls(files)],
        ...(projectInference !== undefined ? { project: projectInference } : {}),
      });
      const client = new UplinkClient({ url: cfg.url, key: cfg.key, clock, dispatch, onConnect: () => { void pullUploads(files); } });
      uplink = client;
      store.issues.onChange = issuePusher({ store, config, workerUrl: cfg.base, uplink: client });
      client.start();
    },
    stop: () => { store.issues.onChange = undefined; uplink?.stop(); },
  });
  let startupStopping = false;
  let startupPass: Promise<unknown> = Promise.resolve();
  add({
    // G46: leftovers of pipelines that closed while no cleanup ran (a crash, or a close before 9b), after the
    // resumed effects' own cleanups. In the background, after listen: evidence can take its whole deadline per
    // pipeline, and nothing waits on it (these roots are closed; no new work uses their worktrees, refs or dirs).
    name: 'startup-cleanup',
    start: () => {
      startupPass = close.settled()
        .then(() => cleanup.startup({ roots: startupRoots, stopped: () => startupStopping, busy: (root) => close.closing(root) }))
        .catch((e: unknown) => { log('warn', 'startup cleanup failed; the next start retakes it', { err: errText(e) }); });
    },
    stop: async () => {
      startupStopping = true;
      await bounded('the startup cleanup', startupPass, CLEANUP_BOUND_MS);
    },
  });
  add({
    // W6: started just before the scheduler, so it stops right after the scheduler closed and before anything else:
    // each live local job stopped with a handoff, its attempts row left running with it (G59).
    name: 'jobs',
    start: () => {},
    stop: async () => {
      const resident = (model: string): boolean => monitor.view().models[model]?.resident === true
        && leases.waiting(model) === null && store.endpoints.openSwaps('llama-router').length === 0;
      const stops = esaBackend.live().map((h) => stopAttempt({ store, resident }, h)
        .catch((e: unknown) => log('error', 'shutdown: stopping a job failed', { attempt: h.attemptId, err: errText(e) })));
      // G444: an Anthropic agent dies with fleetd: the file handoff (no model turn), its row left running (§11a).
      for (const h of claude?.live() ?? []) {
        stops.push(stopAttempt({ store, resident: () => false }, h)
          .catch((e: unknown) => log('error', 'shutdown: stopping an Anthropic agent failed', { attempt: h.attemptId, err: errText(e) })));
      }
      await bounded('the live jobs\' stops', Promise.allSettled(stops), JOB_STOP_BOUND_MS);
    },
  });
  add({
    name: 'scheduler',
    start: async () => {
      scheduler = new Scheduler({
        store, engine, monitor, leases, esa: esaBackend, ...(scripted !== undefined ? { scripted } : {}),
        claude, meter, anthropicDown, reportDown, tokenRefused,
        scripts: parts.scripts!, launchSpec: parts.launchSpec!, config, paths: p, clock, dev: args.dev,
        // G422: an attempt in a worktree with bootstrap inputs is watched for edits to them until it ends.
        onLaunched: (spec, handle, kind) => {
          if (resync === undefined || kind === 'scripted') return;
          const root = store.tasks.get(spec.task.root);
          if (root?.worktree === null || root?.worktree === undefined) return;
          resync.watch({ attemptId: spec.attemptId, root: root.id, task: spec.task.id, handle, backend: kind });
        },
      });
      parts.scheduler = scheduler;
      // A stalled script act waits on a person (an issue, an ask, merge.json): any of those changing retries it.
      store.issues.onResolved = () => { scheduler?.retryStalled(); };
      source.on('change', () => { scheduler?.retryStalled(); });
      await scheduler.start();
    },
    stop: async () => { store.issues.onResolved = undefined; await scheduler?.close(); },
  });

  const lc = new Lifecycle();
  for (const c of components) lc.register(c);
  return {
    components,
    parts,
    start: () => lc.start(),
    stop: () => lc.stop(),
  };
}
