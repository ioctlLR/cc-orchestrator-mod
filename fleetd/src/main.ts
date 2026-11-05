#!/usr/bin/env -S node --import tsx
// fleetd: the daemon entry (STEP-1-PLAN §1 "Daemon entry, paths and the daemon lock"; STEP-2-PLAN §3 9b).
// A thin caller of src/daemon/wire.ts: parse args → the socket path's length → state dir (0750) → daemon lock
// (held: exit 75) → fleetd's gitconfig → scrub ESA_ROUTER_API_KEY → wireFleetd's components through Lifecycle (their
// order and shutdown are wire.ts's) → log "listening". Shutdown on SIGTERM/SIGINT: stop() (the same components in
// reverse), exit 0; a second signal exits 1 at once.

import os from 'node:os';
import fs from 'node:fs';
import { parseArgs } from './daemon/args.ts';
import { paths } from './daemon/paths.ts';
import { acquireDaemonLock } from './daemon/lock.ts';
import { wireFleetd } from './daemon/wire.ts';
import { ensureGitconfig } from './git/env.ts';
import { log } from './util/log.ts';
import { NewerSchemaError } from './store/migrate.ts';

const EXIT_USAGE = 2;
const EXIT_LOCK_HELD = 75;
const EXIT_NEWER_STORE = 78;   // EX_CONFIG; the unit's RestartPreventExitStatus (G539)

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

  const fleetd = wireFleetd({ args, paths: p });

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
        await fleetd.stop();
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

  starting = fleetd.start();
  try {
    await starting;
  } catch (error) {
    if (error instanceof NewerSchemaError) {
      process.stderr.write(`fleetd: the store at ${p.db} is schema ${error.found}; this fleetd supports ${error.supported}: deploy a newer release\n`);
      return EXIT_NEWER_STORE;
    }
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
