// checkout: the owner's side of `fleet project add` (2a rework, G133 ruling; DESIGN §2b Projects and
// "Git through fleetd"; G33, G76). Run by the owner, on the owner's own checkout only.
//
// It reads what the project needs from the checkout (its top, branch, origin, object format and any
// `fleet` remote) with plain git under an isolated env that runs nothing: no system or global config
// (env.ts ownerBaseGitEnv), no hooks, no fsmonitor, no prompts (run.ts DEPTH_CONFIG), and decides the
// project key. fleetd creates the clone and the project file (project-create.ts); nothing here touches
// a `fleet` directory.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownerBaseGitEnv } from './env.ts';
import { SOURCES, checkPart, checkRepo, type Source } from './names.ts';
import { DEPTH_CONFIG, GIT_TIMEOUT_MS, spawnCollect } from './run.ts';

export interface Checkout {
  /** The realpath of the checkout's top (G33). */
  top: string;
  branch: string;
  format: 'sha1' | 'sha256';
  origin?: string;
  /** remote.fleet.url and remote.fleet.pushurl, as the checkout's config holds them. */
  fleetUrls: string[];
  fleetPushUrls: string[];
}

export interface ProjectKeyParts { source: Source; org: string; repo: string; forgeRemote?: string }

/** `<org>/<repo>` from a github.com URL (https, ssh:// or scp form, `.git` optional), else undefined. */
export function githubRepo(url: string): { org: string; repo: string } | undefined {
  const m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url)
    ?? /^(?:[^@/:]+@)?github\.com:\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  return m ? { org: m[1]!, repo: m[2]! } : undefined;
}

interface Run { stdout: string; stderr: string; code: number | null }

/** Plain git as the owner under an isolated env: no system or global config, no hooks, no fsmonitor, no prompts. */
export function ownerGit(cwd: string, args: string[], o: { env?: Record<string, string>; timeoutMs?: number; extraConfig?: string[] } = {}): Promise<Run> {
  const config = [...DEPTH_CONFIG, ...(o.extraConfig ?? [])];
  return spawnCollect([...config.flatMap((kv) => ['-c', kv]), ...args], {
    cwd, env: o.env ?? ownerBaseGitEnv(), timeoutMs: o.timeoutMs ?? GIT_TIMEOUT_MS, label: args.join(' '),
  });
}

async function ownerGitOk(cwd: string, args: string[]): Promise<string> {
  const r = await ownerGit(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} in ${cwd} exited ${r.code}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Reads the checkout at `given` (resolved against the cwd); rejects with an Error naming the problem. */
export async function readCheckout(given: string): Promise<Checkout> {
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(given));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(`${given} does not exist`);
    throw new Error(`cannot use ${given} as a checkout (${code ?? 'error'})`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`${given} is not a directory`);

  const bare = await ownerGit(real, ['rev-parse', '--is-bare-repository']);
  if (bare.code !== 0) throw new Error(`${given} is not a git checkout: ${bare.stderr.trim()}`);
  if (bare.stdout.trim() === 'true') throw new Error(`${given} is a bare repository, not a checkout`);
  const topRun = await ownerGit(real, ['rev-parse', '--show-toplevel']);
  if (topRun.code !== 0 || topRun.stdout.trim() === '') {
    throw new Error(`${given} is not a git checkout's work tree: ${topRun.stderr.trim()}`);
  }
  const top = fs.realpathSync(topRun.stdout.trim());
  if (top !== real) throw new Error(`${given} is inside the checkout at ${top}; give the checkout's top`);

  const head = await ownerGit(top, ['symbolic-ref', '-q', 'HEAD']);
  if (head.code === 1) throw new Error(`the checkout at ${top} has a detached HEAD; check out a branch first`);
  if (head.code !== 0) throw new Error(`cannot read the checkout's branch: ${head.stderr.trim()}`);
  const ref = head.stdout.trim();
  if (!ref.startsWith('refs/heads/')) throw new Error(`the checkout's HEAD (${ref}) is not a branch`);
  const branch = ref.slice('refs/heads/'.length);

  const format = await ownerGitOk(top, ['rev-parse', '--show-object-format']);
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`the checkout's object format ${format} is not sha1 or sha256`);

  const origin = await ownerGit(top, ['config', '--get', 'remote.origin.url']);
  if (origin.code !== 0 && origin.code !== 1) throw new Error(`cannot read the checkout's origin: ${origin.stderr.trim()}`);
  const fleet = await ownerGit(top, ['config', '--get-all', 'remote.fleet.url']);
  if (fleet.code !== 0 && fleet.code !== 1) throw new Error(`cannot read the checkout's fleet remote: ${fleet.stderr.trim()}`);
  const push = await ownerGit(top, ['config', '--get-all', 'remote.fleet.pushurl']);
  if (push.code !== 0 && push.code !== 1) throw new Error(`cannot read the checkout's fleet remote: ${push.stderr.trim()}`);
  return {
    top, branch, format,
    ...(origin.code === 0 && origin.stdout.trim() !== '' ? { origin: origin.stdout.trim() } : {}),
    fleetUrls: fleet.code === 0 ? fleet.stdout.split('\n').filter(Boolean) : [],
    fleetPushUrls: push.code === 0 ? push.stdout.split('\n').filter(Boolean) : [],
  };
}

/** Checks --source/--org on their own (before anything touches the checkout); throws an Error naming the problem. */
export function checkKeyFlags(flags: { source?: string; org?: string }): void {
  if (flags.source !== undefined && !(SOURCES as readonly string[]).includes(flags.source)) {
    throw new Error(`--source must be local or GitHub, not ${JSON.stringify(flags.source)}`);
  }
  if (flags.source !== undefined && flags.org === undefined) throw new Error('--source needs --org');
  if (flags.org !== undefined && flags.source === undefined) throw new Error('--org needs --source (local or GitHub)');
  if (flags.org !== undefined) checkPart('--org', flags.org);
}

/**
 * The project key: `--source`/`--org` when both are given; else a github.com origin's `GitHub/<org>/<repo>`
 * with an https forge remote; else `local/<os user>/<the checkout's basename>`. Throws on a bad part.
 */
export function projectKeyFor(flags: { source?: string; org?: string }, co: Checkout): ProjectKeyParts {
  checkKeyFlags(flags);
  const repo = path.basename(co.top);
  checkRepo('the repo name', repo);
  const gh = co.origin === undefined ? undefined : githubRepo(co.origin);
  if (gh !== undefined) {
    checkPart('the org in the origin URL', gh.org);
    checkRepo('the repo in the origin URL', gh.repo);
  }
  if (flags.source !== undefined && flags.org !== undefined) {
    const source = flags.source as Source;
    const forge = source === 'GitHub' && gh !== undefined ? `https://github.com/${gh.org}/${gh.repo}.git` : undefined;
    return { source, org: flags.org, repo, ...(forge !== undefined ? { forgeRemote: forge } : {}) };
  }
  if (gh !== undefined) {
    return { source: 'GitHub', org: gh.org, repo: gh.repo, forgeRemote: `https://github.com/${gh.org}/${gh.repo}.git` };
  }
  const user = os.userInfo().username;
  checkPart('the user name', user);
  return { source: 'local', org: user, repo };
}
