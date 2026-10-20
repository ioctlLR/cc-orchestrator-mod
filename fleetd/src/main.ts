#!/usr/bin/env -S node --import tsx
// fleetd: the daemon entry (STEP-1-PLAN §1 "Daemon entry, paths and the daemon lock").
// Startup order: parse args → state dir (0750) → daemon lock (held: exit 75) → scrub
// ESA_ROUTER_API_KEY → components through Lifecycle (config, store, ESA engine, monitors,
// socket server) → log "listening". Shutdown on SIGTERM/SIGINT: Lifecycle.stop(), exit 0.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from './daemon/args.ts';
import { paths, type Paths } from './daemon/paths.ts';
import { acquireDaemonLock } from './daemon/lock.ts';
import { Lifecycle, type Component } from './daemon/lifecycle.ts';
import { log } from './util/log.ts';

const EXIT_USAGE = 2;
const EXIT_LOCK_HELD = 75;

/**
 * The socket server component: socket dir 0750, a stale socket unlinked (only after the daemon
 * lock is held, so a live daemon's socket is never removed), listen, chmod 0660 (DESIGN §2b
 * Service). Until item 6b supplies the handler, every request gets a 404 JSON answer.
 */
function socketComponent(p: Paths, handler: http.RequestListener = notFound): Component {
  const server = http.createServer(handler);
  let listening = false;
  const close = async (): Promise<void> => {
    if (listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      listening = false;
    }
    fs.rmSync(p.socket, { force: true });
  };
  return {
    name: 'socket',
    start: async () => {
      makeSocketDir(p.socketDir);
      removeStaleSocket(p.socket);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(p.socket, () => { server.off('error', reject); resolve(); });
      });
      listening = true;
      try {
        fs.chmodSync(p.socket, 0o660);
      } catch (error) {
        await close().catch(() => undefined);
        throw error;
      }
    },
    stop: close,
  };
}

/**
 * Create the socket dir 0750 (umask-proof), chmodding only the dirs this call created; an
 * existing dir (e.g. $XDG_RUNTIME_DIR at 0700, /tmp, the cwd) keeps its mode, with a warning
 * if it is wider than 0750.
 */
function makeSocketDir(dir: string): void {
  const first = fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  if (first === undefined) {
    const m = fs.statSync(dir).mode & 0o777;
    if (m & ~0o750) log('warn', 'socket dir is wider than 0750', { dir, mode: m.toString(8) });
    return;
  }
  const created: string[] = [];
  for (let d = dir; ; d = path.dirname(d)) {
    created.push(d);
    if (d === first || d === path.dirname(d)) break;
  }
  for (const d of created.reverse()) fs.chmodSync(d, 0o750);
}

function notFound(_req: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
}

function removeStaleSocket(socket: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(socket);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (!st.isSocket()) throw new Error(`${socket} exists and is not a socket; not removing it`);
  fs.unlinkSync(socket);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), { home: os.homedir() });
  if ('error' in args) {
    process.stderr.write(`fleetd: ${args.error}\n${args.usage}\n`);
    return EXIT_USAGE;
  }
  const p = paths(args);

  fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o750 });
  fs.chmodSync(p.stateDir, 0o750);

  if (!acquireDaemonLock(p.lock).ok) {
    process.stderr.write(`fleetd already running (lock ${p.lock})\n`);
    return EXIT_LOCK_HELD;
  }

  // ESA's engine must read the router key from fleetd's own file, and this variable would win.
  delete process.env.ESA_ROUTER_API_KEY;
  if (args.dev) log('debug', `env-keys: ${Object.keys(process.env).sort().join(',')}`);

  const lc = new Lifecycle();
  // Later items register here, in this order (STEP-1-PLAN §1 "Startup order"):
  //   item 2:  config (load and watch p.configDir; invalid files reported, never fatal)
  //   item 3:  store (open and migrate p.db)
  //   item 7a: ESA engine (config built from the loaded config, state p.esaState)
  //   item 7b: monitors (router monitor, sweepers)
  //   item 6b: the socket server's handler (replaces notFound below)
  lc.register(socketComponent(p));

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
