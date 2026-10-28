#!/usr/bin/env -S node --import tsx
// fleet: the operator CLI that writes fleet files directly (DESIGN §2b, §8).
//
//   fleet router-key set [--config-dir <dir>]
//   fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]
//
// project add (2a, reworked for the G133 ruling; DESIGN §2b Projects and "Git through fleetd"): run by
// the owner, a client of fleetd. It reads the checkout (src/git/checkout.ts) and decides the key,
// refuses a `fleet` remote other than `fleet::<key>` before any call, asks fleetd to create the project
// (`project_add`), then in the checkout adds the remote `fleet` = `fleet::<key>` if missing and, when
// fleetd's clone lacks the branch, pushes it through bin/git-remote-fleet. The owner's git never runs
// in a `fleet` directory. The socket: --socket, else FLEET_SOCKET, else the fleet user's
// (`getent passwd fleet`). Exit 0 ok, 2 usage, 1 refusal.
//
// router-key set:
// Reads the router client key from stdin (a TTY: prompted on stderr with echo off, ended at Enter;
// otherwise read to EOF), trims it and writes <config>/router.key mode 0600 by atomic rename. The config
// dir defaults to $HOME/.config/fleet; a missing one is created, each level 0750 (G32). It makes no
// socket call. The key never reaches stdout, stderr, a log, process.env, an error message or argv.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../util/atomic-write.ts';
import { checkKeyFlags, ownerGit, projectKeyFor, readCheckout } from '../git/checkout.ts';
import { ownerBaseGitEnv } from '../git/env.ts';
import { signalLiveGit } from '../git/run.ts';
import { SocketError, callFleetd, fleetSocket, replyMessage } from './socket-client.ts';

const USAGE = [
  'usage: fleet router-key set [--config-dir <dir>]',
  '       fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]',
].join('\n');
const MAX_KEY_BYTES = 64 * 1024;

class UsageError extends Error {}
class Refusal extends Error {}

function readAll(stream: NodeJS.ReadableStream & { destroy(): unknown }): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (d: Buffer | string): void => {
      const b = typeof d === 'string' ? Buffer.from(d) : d;
      size += b.length;
      if (size > MAX_KEY_BYTES) {
        // Stop reading: an endless stream must not keep the process alive.
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('error', onError);
        stream.on('error', () => {});
        stream.destroy();
        reject(new Refusal('input is too long to be a key'));
        return;
      }
      chunks.push(b);
    };
    const onEnd = (): void => resolve(Buffer.concat(chunks).toString('utf8'));
    const onError = (e: Error): void => reject(e);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

/**
 * Prompts on stderr and reads one line from the TTY with echo off (raw mode, so the terminal echoes
 * nothing). The terminal mode is restored on every exit path: Enter, Ctrl-D, Ctrl-C, SIGINT, SIGTERM,
 * SIGHUP, an error and process exit.
 */
function readTty(prompt: string): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let restored = false;
    const restore = (): void => {
      if (restored) return;
      restored = true;
      try {
        stdin.setRawMode(false);
      } catch {
        // the terminal may be gone
      }
      stdin.pause();
    };
    const onExit = (): void => restore();
    const signalExit = (code: number) => (): void => {
      restore();
      try {
        process.stderr.write('\n');
      } catch {
        // nothing to tell
      }
      process.exit(code);
    };
    const onInt = signalExit(130);
    const onTerm = signalExit(143);
    const onHup = signalExit(129);
    const cleanup = (): void => {
      restore();
      stdin.removeListener('data', onData);
      stdin.removeListener('error', onError);
      stdin.removeListener('end', onEnd);
      process.removeListener('exit', onExit);
      process.removeListener('SIGINT', onInt);
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGHUP', onHup);
    };
    let bytes: number[] = [];
    const finish = (): void => {
      cleanup();
      try {
        process.stderr.write('\n');
      } catch {
        // nothing to tell
      }
      resolve(Buffer.from(bytes).toString('utf8'));
    };
    const onData = (d: Buffer): void => {
      for (const b of d) {
        if (b === 0x0d || b === 0x0a || b === 0x04) return finish(); // Enter, or Ctrl-D
        if (b === 0x03) return signalExit(130)(); // Ctrl-C arrives as a byte in raw mode
        if (b === 0x7f || b === 0x08) bytes.pop();
        else if (b === 0x15) bytes = []; // Ctrl-U
        else if (b >= 0x20) bytes.push(b);
        if (bytes.length > MAX_KEY_BYTES) {
          cleanup();
          return reject(new Refusal('input is too long to be a key'));
        }
      }
    };
    const onError = (e: Error): void => {
      cleanup();
      reject(e);
    };
    const onEnd = (): void => finish();
    process.on('exit', onExit);
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    try {
      stdin.setRawMode(true); // echo is off before the prompt is written
      process.stderr.write(prompt);
    } catch (e) {
      cleanup();
      reject(e);
      return;
    }
    stdin.on('data', onData);
    stdin.on('error', onError);
    stdin.on('end', onEnd);
    stdin.resume();
  });
}

/** Creates a missing config dir recursively, each level it creates 0750 whatever the umask; dirs that exist keep their mode. */
function ensureConfigDir(dir: string): void {
  const missing: string[] = [];
  let cur = dir;
  for (;;) {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(cur);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw new Refusal(`cannot use ${dir} as the config dir (${code ?? 'error'} at ${cur})`);
    }
    if (st) {
      if (!st.isDirectory()) throw new Refusal(`cannot use ${dir} as the config dir: ${cur} is not a directory`);
      break;
    }
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) throw new Refusal(`cannot use ${dir} as the config dir`);
    cur = parent;
  }
  for (const d of missing.reverse()) {
    fs.mkdirSync(d, { mode: 0o750 });
    fs.chmodSync(d, 0o750);
  }
}

async function routerKeySet(args: string[]): Promise<void> {
  let configDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--config-dir') {
      const v = args[++i];
      if (v === undefined || v === '') throw new UsageError('--config-dir needs a directory');
      configDir = v;
    } else if (a.startsWith('--config-dir=')) {
      configDir = a.slice('--config-dir='.length);
      if (configDir === '') throw new UsageError('--config-dir needs a directory');
    } else {
      throw new UsageError(`unknown argument ${a}`);
    }
  }
  const dir = path.resolve(configDir ?? path.join(os.homedir(), '.config', 'fleet'));

  const raw = process.stdin.isTTY ? await readTty('Router client key (input hidden): ') : await readAll(process.stdin);
  const key = raw.trim();
  if (key === '') throw new Refusal('no key given; nothing written');
  // A key is printable ASCII with no space: anything else would break the Authorization header.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new Refusal('the key must be printable ASCII with no spaces or control characters; nothing written');
  }

  ensureConfigDir(dir);
  const file = path.join(dir, 'router.key');
  atomicWrite(file, key + '\n', 0o600);
  process.stdout.write(`router key written to ${file}\n`);
}

const PROJECT_ADD_FLAGS = ['--account', '--source', '--org', '--socket'] as const;
type ProjectAddFlag = typeof PROJECT_ADD_FLAGS[number];
/** Flags of the pre-rework command, gone now that fleetd owns its dirs. */
const GONE_FLAGS = ['--state-dir', '--config-dir'];

/** The helper's shim dir (bin/git-remote-fleet), first on the push's PATH. */
const HELPER_BIN = path.resolve(import.meta.dirname, '..', '..', 'bin');
/** The first push of a project can be big: its own limit, not git()'s two minutes. */
const PUSH_TIMEOUT_MS = 60 * 60_000;

async function projectAddCmd(args: string[]): Promise<void> {
  const values: Partial<Record<ProjectAddFlag, string>> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if ((PROJECT_ADD_FLAGS as readonly string[]).includes(name)) {
      const v = name !== a ? a.slice(eq + 1) : args[++i];
      if (v === undefined || v === '') throw new UsageError(`${name} needs a value`);
      if (values[name as ProjectAddFlag] !== undefined) throw new UsageError(`${name} given twice`);
      values[name as ProjectAddFlag] = v;
    } else if (GONE_FLAGS.includes(name)) {
      throw new UsageError(`${name} is gone: fleetd owns its dirs (give --socket to reach another fleetd)`);
    } else if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    } else if (a.startsWith('-') && a !== '-') {
      throw new UsageError(`unknown flag ${a}`);
    } else {
      positional.push(a);
    }
  }
  if (positional.length === 0) throw new UsageError('project add needs a checkout');
  if (positional.length > 1) throw new UsageError(`project add takes one checkout, got ${positional.length} arguments`);
  const account = values['--account'];
  if (account === undefined) throw new UsageError('project add needs --account <name>');
  const flags = {
    ...(values['--source'] !== undefined ? { source: values['--source'] } : {}),
    ...(values['--org'] !== undefined ? { org: values['--org'] } : {}),
  };

  // Each git runs in its own process group (run.ts spawnCollect), so the terminal's Ctrl-C reaches only
  // this process: pass it on, then exit as the shell expects (128 + the signal number).
  const SIGNALS: Record<string, number> = { SIGINT: 2, SIGHUP: 1, SIGTERM: 15 };
  for (const sig of Object.keys(SIGNALS)) {
    process.once(sig as NodeJS.Signals, () => {
      signalLiveGit(sig as NodeJS.Signals);
      process.exit(128 + SIGNALS[sig]!);
    });
  }

  // ---- decided on the owner's side, before any call to fleetd ----
  let socket: string;
  let co: Awaited<ReturnType<typeof readCheckout>>;
  let k: ReturnType<typeof projectKeyFor>;
  try {
    checkKeyFlags(flags);
    socket = values['--socket'] !== undefined ? path.resolve(values['--socket']) : fleetSocket();
    co = await readCheckout(path.resolve(positional[0]!));
    k = projectKeyFor(flags, co);
  } catch (error) {
    if (error instanceof Error && !(error as NodeJS.ErrnoException).code) throw new Refusal(error.message);
    throw error;
  }
  const key = `${k.source}/${k.org}/${k.repo}`;
  const remote = `fleet::${key}`;
  const other = [...co.fleetUrls, ...co.fleetPushUrls].filter((u) => u !== remote);
  if (other.length > 0) {
    throw new Refusal(`the checkout already has a remote fleet with URL ${other.join(', ')}, not ${remote}; fix or remove it first`);
  }
  if (co.fleetUrls.length === 0 && co.fleetPushUrls.length > 0) {
    throw new Refusal('the checkout already has a remote fleet with a pushurl but no url; fix or remove it first');
  }

  // ---- fleetd creates the project ----
  let reply;
  try {
    reply = await callFleetd(socket, 'project_add', {
      source: k.source, org: k.org, repo: k.repo, account, checkout: co.top, object_format: co.format, branch: co.branch,
      ...(k.forgeRemote !== undefined ? { forge_remote: k.forgeRemote } : {}),
    });
  } catch (error) {
    if (error instanceof SocketError) throw new Refusal(error.message);
    throw error;
  }
  if (reply.status !== 200 || reply.json?.ok !== true) throw new Refusal(replyMessage(reply));
  const data = reply.json.data as { key?: unknown; remote?: unknown; branch_exists?: unknown };
  if (data?.key !== key || data.remote !== remote || typeof data.branch_exists !== 'boolean') {
    throw new Refusal(`fleetd's answer to project_add is not for ${key}: ${JSON.stringify(data)}`);
  }

  // ---- the checkout's remote, then the branch through the helper ----
  if (co.fleetUrls.length === 0) {
    const r = await ownerGit(co.top, ['remote', 'add', 'fleet', remote]);
    if (r.code !== 0) {
      throw new Refusal(`project ${key} exists, but adding the remote fleet failed: ${r.stderr.trim()}; add it with git remote add fleet ${remote}`);
    }
  }
  if (!data.branch_exists) {
    const ref = `refs/heads/${co.branch}`;
    const env = { ...ownerBaseGitEnv(), FLEET_SOCKET: socket, PATH: [HELPER_BIN, process.env.PATH ?? '/usr/bin:/bin'].join(':') };
    // The helper is a transport of its own (`fleet`), which the depth set's protocol.allow=never refuses.
    const r = await ownerGit(co.top, ['push', '--porcelain', 'fleet', `${ref}:${ref}`], {
      env, timeoutMs: PUSH_TIMEOUT_MS, extraConfig: ['protocol.fleet.allow=always'],
    });
    if (r.code !== 0) {
      const why = r.stderr.trim().split('\n').filter(Boolean).slice(-3).join('; ');
      throw new Refusal(`project ${key} exists and the checkout's remote fleet is ${remote}, but pushing ${co.branch} failed (${why}); push it with git push fleet ${co.branch}`);
    }
  }
  process.stdout.write(`project ${key}: remote fleet = ${remote}, ${co.branch} ${data.branch_exists ? 'already there' : 'pushed'}\n`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  try {
    if (cmd === 'router-key' && sub === 'set') {
      await routerKeySet(rest);
      return 0;
    }
    if (cmd === 'project' && sub === 'add') {
      await projectAddCmd(rest);
      return 0;
    }
    throw new UsageError(cmd === undefined ? 'no command' : `unknown command ${[cmd, sub].filter(Boolean).join(' ')}`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`fleet: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    // Only the command's own messages and fs error codes: never input, so never the key.
    const code = (error as NodeJS.ErrnoException).code;
    const msg = error instanceof Refusal ? error.message : `${code ?? 'error'}: ${(error as Error).message}`;
    process.stderr.write(`fleet: ${msg}\n`);
    return 1;
  }
}

process.exit(await main(process.argv.slice(2)));
