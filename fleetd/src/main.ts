#!/usr/bin/env -S node --import tsx
// fleetd: the daemon entry (STEP-1-PLAN §1 "Daemon entry, paths and the daemon lock").
// Startup order: parse args → state dir (0750) → daemon lock (held: exit 75) → scrub
// ESA_ROUTER_API_KEY → components through Lifecycle (config, store, ESA engine, router monitor,
// template engine, policy gate and its sweep, socket server) → log "listening". Shutdown on
// SIGTERM/SIGINT: Lifecycle.stop() (the same components in reverse), exit 0.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Engine } from 'external-subagents/core';
import { parseArgs } from './daemon/args.ts';
import { paths } from './daemon/paths.ts';
import { acquireDaemonLock } from './daemon/lock.ts';
import { Lifecycle } from './daemon/lifecycle.ts';
import type { ConfigSource } from './config/types.ts';
import { getentResolver } from './config/users.ts';
import { ensureGitconfig, gitEnv } from './git/env.ts';
import { git } from './git/run.ts';
import { GitSnapshots } from './git/snapshots.ts';
import { gateTree } from './git/tree-view.ts';
import { GitWorktrees } from './git/worktrees.ts';
import { watchConfig } from './config/watch.ts';
import { createCitationValidator } from './policy/citations.ts';
import { PolicyGate } from './policy/gate.ts';
import { makeEngine } from './router/esa-config.ts';
import { RouterMonitor } from './router/monitor.ts';
import { readRouterKey } from './router/router-key.ts';
import { StoreIssues } from './ports/issues.ts';
import { Cleanup } from './runners/cleanup.ts';
import { buildCalls } from './socket/handlers/index.ts';
import { gcCall } from './socket/handlers/gc.ts';
import { guideCall } from './socket/handlers/guide.ts';
import { parcelImportCall } from './socket/handlers/parcel-import.ts';
import { parcelCalls, type ParcelDeps } from './socket/handlers/parcels.ts';
import { projectAddCall } from './socket/handlers/project-add.ts';
import { resultCall } from './socket/handlers/result.ts';
import { peerCred } from './socket/peer.ts';
import { SocketServer } from './socket/server.ts';
import { Store } from './store/store.ts';
import { TemplateEngine } from './templates/engine.ts';
import { StepOnePorts } from './templates/step1-ports.ts';
import { validateTemplates } from './templates/validate.ts';
import { realClock, type TimerHandle } from './util/clock.ts';
import { log } from './util/log.ts';

const EXIT_USAGE = 2;
const EXIT_LOCK_HELD = 75;
/** The gate's sweep (aged asks → issues): how often it runs. */
const SWEEP_MS = 10_000;
/** How long a pipeline marked stale stays before fleetd cancels it (G246: unspecified; G352: belongs in policy.json). */
const STALE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** Config files read only at start (the ESA engine's router URL and profiles, the monitor's cadences). */
const RESTART_FILES = new Set(['endpoints.json', 'esa-profiles.json']);

/** fleetd's own git hooks (git_stream's core.hooksPath): shipped with fleetd, outside every clone. */
const GIT_HOOKS_DIR = path.resolve(import.meta.dirname, '..', 'assets', 'git-hooks');

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), { home: os.homedir() });
  if ('error' in args) {
    process.stderr.write(`fleetd: ${args.error}\n${args.usage}\n`);
    return EXIT_USAGE;
  }
  const p = paths(args);
  // A Unix socket path is limited to 107 bytes (sun_path); past that, bind fails with an unclear error.
  if (Buffer.byteLength(p.socket) > 107) {
    process.stderr.write(`fleetd: socket path is longer than 107 bytes: ${p.socket}\n`);
    return EXIT_USAGE;
  }

  fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o750 });
  fs.chmodSync(p.stateDir, 0o750);

  if (!acquireDaemonLock(p.lock).ok) {
    process.stderr.write(`fleetd already running (lock ${p.lock})\n`);
    return EXIT_LOCK_HELD;
  }

  // GIT_CONFIG_GLOBAL for every git fleetd runs (G43); nothing else writes it.
  ensureGitconfig(p);

  // ESA's engine must read the router key from fleetd's own file, and this variable would win.
  delete process.env.ESA_ROUTER_API_KEY;
  if (args.dev) log('debug', `env-keys: ${Object.keys(process.env).sort().join(',')}`);

  // Components through Lifecycle, in STEP-1-PLAN §1's startup order; stop() runs them in reverse.
  // Each start assigns its binding, which only later starts read. Config reloads: components read
  // source.current() at use, nothing restarts; the ESA engine alone is built once from the config
  // at start (its router URL and profiles change only on a restart).
  const lc = new Lifecycle();
  const clock = realClock;
  const fleetUid = process.getuid!();
  let source!: ConfigSource;
  let store!: Store;
  let esa!: Engine;
  let esaLive = false;
  let monitor!: RouterMonitor;
  let engine!: TemplateEngine;
  let gate!: PolicyGate;
  let sweeper: TimerHandle | undefined;
  let server: SocketServer | undefined;
  const config = () => source.current();

  lc.register({
    name: 'config',
    start: () => {
      source = watchConfig(p.configDir, { users: getentResolver(), fleetUid, dev: args.dev, validateTemplates, clock });
      const errors = source.current().errors;
      if (errors.length > 0) log('warn', 'config errors', { count: errors.length, files: errors.map((e) => e.file) });
    },
    stop: () => { source.close(); },
  });
  lc.register({
    name: 'store',
    start: () => { store = Store.open(p.db, clock); },
    stop: () => { store.close(); },
  });
  lc.register({
    name: 'esa',
    start: () => {
      esa = makeEngine(config(), p);
      // Built once: an edit to what it (or the monitor's cadences) reads applies only on a restart.
      // ConfigSource has no off(), so a flag silences the listener after stop.
      esaLive = true;
      source.on('change', (_cfg, files) => {
        const needRestart = files.filter((f) => RESTART_FILES.has(f));
        if (esaLive && needRestart.length > 0) log('warn', `restart fleetd to apply ${needRestart.join(', ')}`);
      });
    },
    stop: () => { esaLive = false; return esa.shutdown(); },
  });
  lc.register({
    name: 'monitor',
    start: () => {
      monitor = new RouterMonitor({ reads: esa.router, keyFile: p.routerKey, config, store, clock });
      monitor.start();
    },
    stop: () => monitor.stop(),
  });
  lc.register({
    name: 'engine',
    start: () => {
      // The gate starts after the engine (it holds the engine); an attempt cannot end before both exist.
      engine = new TemplateEngine({
        store, config, ports: new StepOnePorts({ store }), clock, steering: () => false,
        onAttemptEnded: (a) => gate.attemptEnded(a),
      });
    },
    stop: () => {},
  });
  lc.register({
    name: 'gate',
    start: () => {
      // The gate's tree is the one fleetd writes at each result-tool call (7a, §4a Out: write-tree, no ref).
      const worktrees = new GitWorktrees({ paths: p, store, config });
      const snapshots = new GitSnapshots({ paths: p, store, worktrees });
      gate = new PolicyGate({
        store, config, clock, engine, citations: createCitationValidator(), tree: gateTree({ store, snapshots, worktrees }),
      });
      sweeper = clock.setInterval(() => {
        try {
          gate.sweep(clock.now());
        } catch (error) {
          log('error', 'gate sweep failed', { error });
        }
      }, SWEEP_MS);
    },
    stop: () => {
      if (sweeper !== undefined) clock.clearInterval(sweeper);
      sweeper = undefined;
    },
  });
  lc.register({
    // STEP-2-PLAN §1 "The outbox" (0b): effects a previous process committed but did not settle are
    // re-issued before anything can start work (the socket here; the scheduler when it lands). After
    // the gate, since a follow-up may end an attempt (onAttemptEnded). Never rejects.
    name: 'outbox',
    start: () => engine.resumeEffects(),
    stop: () => {},
  });
  lc.register({
    name: 'socket',
    start: async () => {
      // F3's parcel calls; import runs fleetd's own git (G98's check) in the project's clone.
      const parcelDeps: ParcelDeps = {
        store, config, parcelsDir: p.parcels, projectsDir: p.projects,
        git: { run: (gitDir, a, o) => git(gitEnv(p, { gitDir }), a, o) },
      };
      // 8c's gc runs 6d's passes. GitStreams has no per-clone query yet (9b wires streamOpen and gitBusy):
      // until then no clone counts as streaming, which pruneIncoming tolerates, since a quarantine dir it
      // removes is untouched for an hour and a live stream's idle timer is 2 minutes (G353).
      const cleanup = new Cleanup({
        paths: p, store, config, clock, issues: new StoreIssues({ store }), events: engine,
        streamOpen: () => false, staleGraceMs: STALE_GRACE_MS,
      });
      const calls = [
        ...buildCalls({ engine, gate, monitor, keyStatus: () => readRouterKey(p.routerKey), store, config, dev: args.dev }),
        projectAddCall({ paths: p, configDir: p.configDir, config }),
        ...parcelCalls(parcelDeps), parcelImportCall(parcelDeps),
        resultCall({ store, config, paths: p }), guideCall({ store, config }), gcCall({ store, config, cleanup }),
      ];
      server = new SocketServer({
        store, config: source, clock, peerCred, fleetUid, dev: args.dev, calls,
        gitStream: { paths: p, hooksDir: GIT_HOOKS_DIR },
      });
      await server.listen(p.socket);
    },
    stop: async () => { await server?.close(); },
  });

  let shutdown: Promise<number> | undefined;
  let starting: Promise<void> = Promise.resolve();
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shutdown) {
      log('warn', 'second signal during shutdown: exiting now', { signal });
      process.exit(1);
    }
    shutdown = (async () => {
      log('info', 'stopping', { signal });
      await starting.catch(() => undefined);
      try {
        await lc.stop();
        log('info', 'stopped');
        return 0;
      } catch (error) {
        log('error', 'shutdown failed', { error });
        return 1;
      }
    })();
    void shutdown.then((code) => process.exit(code));
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  starting = lc.start();
  try {
    await starting;
  } catch (error) {
    log('error', 'startup failed', { error });
    return 1;
  }
  if (shutdown) return shutdown;
  log('info', 'listening', { socket: p.socket, stateDir: p.stateDir, configDir: p.configDir, dev: args.dev });
  return new Promise<number>(() => {}); // runs until a signal
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    log('error', 'fleetd failed', { error });
    process.exit(1);
  },
);
