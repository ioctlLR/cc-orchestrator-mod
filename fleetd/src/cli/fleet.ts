#!/usr/bin/env -S node --import tsx
// fleet: the operator CLI (DESIGN §2b, §8). router-key set and token set write fleet files directly;
// project add is a client of fleetd's socket.
//
//   fleet router-key set [--config-dir <dir>]
//   fleet token set <account> [--config-dir <dir>]
//   fleet github-token set <account> [--owner <github user or org>] [--config-dir <dir>]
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
// token set: see src/cli/token-set.ts. It stores an account's Anthropic token (`claude setup-token`) at
// <config>/accounts/<account>.token, mode 0600, read from stdin like the router key, and refuses an
// account with no accounts/<account>.json. Exit 0 ok, 2 usage, 1 refusal. github-token set is the same
// command for the account's GitHub token, <config>/accounts/<account>.github (7f).
//
// router-key set:
// Reads the router client key from stdin (a TTY: prompted on stderr with echo off, ended at Enter;
// otherwise read to EOF), trims it and writes <config>/router.key mode 0600 by atomic rename. The config
// dir defaults to $HOME/.config/fleet; a missing one is created, each level 0750 (G32). It makes no
// socket call. The key never reaches stdout, stderr, a log, process.env, an error message or argv.

import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../util/atomic-write.ts';
import { checkKeyFlags, ownerGit, projectKeyFor, readCheckout } from '../git/checkout.ts';
import { ownerBaseGitEnv } from '../git/env.ts';
import { signalLiveGit } from '../git/run.ts';
import { ensureConfigDir, readAll, readTty, Refusal, UsageError } from './secret-io.ts';
import { SocketError, callFleetd, fleetSocket, replyMessage } from './socket-client.ts';
import { tokenSet } from './token-set.ts';
import { DEPLOY_INSTALL_USAGE, DEPLOY_STAGE_USAGE, DEPLOY_USAGE, deploy, deployInstall, deployStage } from '../deploy/cli.ts';

const USAGE = [
  'usage: fleet router-key set [--config-dir <dir>]',
  '       fleet token set <account> [--config-dir <dir>]',
  '       fleet github-token set <account> [--owner <github user or org>] [--config-dir <dir>]',
  `       ${DEPLOY_USAGE}`,
  `       ${DEPLOY_STAGE_USAGE}`,
  `       ${DEPLOY_INSTALL_USAGE}`,
  '       fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]',
].join('\n');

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
    const env = { ...ownerBaseGitEnv(), FLEET_SOCKET: socket, PATH: [HELPER_BIN, process.env.PATH || '/usr/bin:/bin'].join(':') };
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
    if (cmd === 'token' && sub === 'set') {
      await tokenSet(rest);
      return 0;
    }
    if (cmd === 'github-token' && sub === 'set') {
      await tokenSet(rest, { suffix: '.github', what: 'GitHub token', command: 'github-token set', owners: true });
      return 0;
    }
    if (cmd === 'deploy' && sub === 'stage') {
      await deployStage(rest);
      return 0;
    }
    if (cmd === 'deploy' && sub === 'install') {
      await deployInstall(rest);
      return 0;
    }
    if (cmd === 'deploy') {
      // `fleet deploy --allow-dirty`: its flags arrive as `sub`.
      await deploy(sub === undefined ? rest : [sub, ...rest]);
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
