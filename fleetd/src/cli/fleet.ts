#!/usr/bin/env -S node --import tsx
// fleet: the operator CLI (DESIGN §2b, §8). router-key set and token set write fleet files directly;
// project add is a client of fleetd's socket.
//
//   fleet router-key set [--config-dir <dir>]
//   fleet token set <account> [--config-dir <dir>]
//   fleet github-token set <account> [--owner <github user or org>] [--config-dir <dir>]
//   fleet cloudflare-token set <account> [--config-dir <dir>]   (D-P15: accounts/<account>.cloudflare)
//   fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]
//   fleet project remove <key> [--purge] [--socket <path>]
//   fleet project merge-json <key> get [<field>] | set <field> <value> | clear <field> [--socket <path>]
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../util/atomic-write.ts';
import { draftMerge } from './merge-starter.ts';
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
  '       fleet cloudflare-token set <account> [--config-dir <dir>]',
  `       ${DEPLOY_USAGE}`,
  `       ${DEPLOY_STAGE_USAGE}`,
  `       ${DEPLOY_INSTALL_USAGE}`,
  '       fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]',
  '       fleet project remove <source>/<org>/<repo> [--purge] [--socket <path>]',
  '       fleet project merge-json <source>/<org>/<repo> get [<field>] | set <field> <value> | clear <field> [--socket <path>]',
  '       fleet pause | resume | stop | gc [--socket <path>]',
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

  // ---- the starter merge.json, drafted here (fleetd never reads the checkout) ----
  const head = k.forgeRemote === undefined ? undefined : await ownerGit(co.top, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const defaultBranch = head?.code === 0 && head.stdout.trim().startsWith('origin/') ? head.stdout.trim().slice('origin/'.length) : undefined;
  const merge = draftMerge({
    top: co.top, branch: co.branch, forge: k.forgeRemote !== undefined, mergeName: `projects/${key}.merge.json`,
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
  });

  // ---- fleetd creates the project ----
  let reply;
  try {
    reply = await callFleetd(socket, 'project_add', {
      source: k.source, org: k.org, repo: k.repo, account, checkout: co.top, object_format: co.format, branch: co.branch,
      ...(k.forgeRemote !== undefined ? { forge_remote: k.forgeRemote } : {}),
      merge,
    });
  } catch (error) {
    if (error instanceof SocketError) throw new Refusal(error.message);
    throw error;
  }
  if (reply.status !== 200 || reply.json?.ok !== true) throw new Refusal(replyMessage(reply));
  const data = reply.json.data as { key?: unknown; remote?: unknown; branch_exists?: unknown; merge?: unknown };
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
  if (data.merge === 'written') {
    process.stdout.write(`wrote a starter projects/${key}.merge.json in fleet's config; check it (sudo -u fleet) before the first task:\n${JSON.stringify(merge, null, 2)}\n`);
  } else if (data.merge === 'kept') {
    process.stdout.write(`kept the existing projects/${key}.merge.json\n`);
  }
}

// project remove (owner, 2026-11-06; archive by default, 2026-11-08): fleetd archives (or with --purge deletes) the
// project's clone and config and deletes its caches (src/git/project-remove.ts), refusing while a pipeline is open.
// Then the checkout's remote `fleet` is removed when it is exactly `fleet::<key>`; the checkout is otherwise untouched.
async function projectRemoveCmd(args: string[]): Promise<void> {
  let purge = false;
  let socketFlag: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--purge') purge = true;
    else if (a === '--socket' || a.startsWith('--socket=')) {
      const v = a === '--socket' ? args[++i] : a.slice('--socket='.length);
      if (v === undefined || v === '') throw new UsageError('--socket needs a value');
      socketFlag = v;
    } else if (a.startsWith('-')) throw new UsageError(`unknown flag ${a}`);
    else positional.push(a);
  }
  if (positional.length !== 1) throw new UsageError('project remove takes one project key (<source>/<org>/<repo>)');
  const key = positional[0]!;
  const socket = socketFlag !== undefined ? path.resolve(socketFlag) : fleetSocket();
  let reply;
  try {
    reply = await callFleetd(socket, 'project_remove', { key, ...(purge ? { purge } : {}) });
  } catch (error) {
    if (error instanceof SocketError) throw new Refusal(error.message);
    throw error;
  }
  if (reply.status !== 200 || reply.json?.ok !== true) throw new Refusal(replyMessage(reply));
  const data = reply.json.data as { archived?: unknown; checkout?: unknown };
  process.stdout.write(typeof data.archived === 'string'
    ? `project ${key} removed; its clone and config are archived in ${data.archived}\n` : `project ${key} removed and deleted\n`);
  if (typeof data.checkout !== 'string' || !fs.existsSync(data.checkout)) return;
  const url = await ownerGit(data.checkout, ['config', '--get', 'remote.fleet.url']);
  if (url.code !== 0 || url.stdout.trim() !== `fleet::${key}`) return;
  const r = await ownerGit(data.checkout, ['remote', 'remove', 'fleet']);
  process.stdout.write(r.code === 0 ? `removed the remote fleet from ${data.checkout}\n`
    : `the remote fleet in ${data.checkout} is left (${r.stderr.trim()}); remove it with git remote remove fleet\n`);
}

// project merge-json (owner, 2026-11-11): reads or edits the project's merge.json through fleetd (`project_merge_json`,
// which checks the whole result against MergeSchema before writing). A field is a key or dotted keys (`deploy.hosts`);
// a value is JSON when it parses (`'["npm"]'`, `true`), else the plain string (`main`).
async function projectMergeJsonCmd(args: string[]): Promise<void> {
  let socketFlag: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--socket' || a.startsWith('--socket=')) {
      const v = a === '--socket' ? args[++i] : a.slice('--socket='.length);
      if (v === undefined || v === '') throw new UsageError('--socket needs a value');
      socketFlag = v;
    } else if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    } else positional.push(a);   // a value may start with '-' (a negative number)
  }
  const [key, op, field, value, ...extra] = positional;
  const arity = { get: [2, 3], set: [4, 4], clear: [3, 3] }[op as 'get' | 'set' | 'clear'];
  if (key === undefined || arity === undefined || positional.length < arity[0]! || positional.length > arity[1]! || extra.length > 0) {
    throw new UsageError('project merge-json takes <key> get [<field>] | set <field> <value> | clear <field>');
  }
  let parsed: unknown = value;
  if (value !== undefined) try { parsed = JSON.parse(value); } catch { /* a plain string */ }
  const socket = socketFlag !== undefined ? path.resolve(socketFlag) : fleetSocket();
  let reply;
  try {
    reply = await callFleetd(socket, 'project_merge_json', {
      key, op, ...(field !== undefined ? { field } : {}), ...(op === 'set' ? { value: parsed } : {}),
    });
  } catch (error) {
    if (error instanceof SocketError) throw new Refusal(error.message);
    throw error;
  }
  if (reply.status !== 200 || reply.json?.ok !== true) throw new Refusal(replyMessage(reply));
  const data = reply.json.data as { file?: unknown; value?: unknown };
  const what = field === undefined ? 'merge.json' : field;
  if (op === 'get') {
    if (!('value' in data)) throw new Refusal(field === undefined ? `project ${key} has no merge.json` : `${field} is not set in ${key}'s merge.json`);
    process.stdout.write(`${JSON.stringify(data.value, null, 2)}\n`);
  } else {
    process.stdout.write(op === 'set' ? `${what} = ${JSON.stringify(data.value)} in ${String(data.file)}\n` : `${what} cleared in ${String(data.file)}\n`);
  }
}

// pause, resume, stop, gc (2026-11-15; DESIGN §5 Paused, §4 Cleanup): the engineer's household-wide levers, by peer uid.
const OWNER_CALLS = ['pause', 'resume', 'stop', 'gc'] as const;

function ownerCallText(call: string, d: Record<string, any>): string {
  // G385 (owner, 2026-11-15): a pause is in memory, so a restart (and `fleet deploy`) ends it; a stop is stored and lasts.
  const lasts = 'until fleet resume or a fleetd restart (fleet deploy restarts it)';
  if (call === 'pause') return d.state === 'stopped' ? 'fleet is stopped; pause changes nothing (fleet resume to run again)'
    : `fleet paused: no new launches, local jobs hold at their next tool boundary, ${lasts}`;
  if (call === 'resume') return `fleet ${d.state === 'running' ? 'running' : String(d.state)}`;
  if (call === 'stop') return `fleet stopped: no new launches; stopping ${Number(d.stopping)} local job(s) with a handoff, until fleet resume (a fleetd restart, fleet deploy too, keeps it)`;
  return `gc: ${Number(d.retention)} artifact dir(s) past retention removed; ${Number(d.stale?.marked)} pipeline(s) marked stale, `
    + `${Number(d.stale?.cancelled)} cancelled; ${Number(d.incoming)} push quarantine dir(s) pruned`;
}

async function ownerCallCmd(call: string, args: string[]): Promise<void> {
  let socketFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--socket' || a.startsWith('--socket=')) {
      const v = a === '--socket' ? args[++i] : a.slice('--socket='.length);
      if (v === undefined || v === '') throw new UsageError('--socket needs a value');
      socketFlag = v;
    } else throw new UsageError(`unknown argument ${a}`);
  }
  const socket = socketFlag !== undefined ? path.resolve(socketFlag) : fleetSocket();
  let reply;
  try {
    reply = await callFleetd(socket, call, {});
  } catch (error) {
    if (error instanceof SocketError) throw new Refusal(error.message);
    throw error;
  }
  if (reply.status !== 200 || reply.json?.ok !== true) throw new Refusal(replyMessage(reply));
  process.stdout.write(`${ownerCallText(call, reply.json.data as Record<string, any>)}\n`);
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
    if (cmd === 'cloudflare-token' && sub === 'set') {
      await tokenSet(rest, { suffix: '.cloudflare', what: 'Cloudflare API token', command: 'cloudflare-token set' });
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
    if (cmd === 'project' && sub === 'merge-json') {
      await projectMergeJsonCmd(rest);
      return 0;
    }
    if (cmd === 'project' && sub === 'remove') {
      await projectRemoveCmd(rest);
      return 0;
    }
    if ((OWNER_CALLS as readonly string[]).includes(cmd ?? '')) {
      await ownerCallCmd(cmd!, sub === undefined ? rest : [sub, ...rest]);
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
