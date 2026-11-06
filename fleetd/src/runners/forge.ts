// forge: what 6d's land, merge and external checks share (STEP-2-PLAN §3 6d; DESIGN §2b "GitHub", "Git
// through fleetd"; G130). Not a seam of its own: land.ts re-exports githubTokenFile.
//
// - The GitHub token of an account is `<configDir>/accounts/<account>.github`, read (trimmed) at each use. A project
//   whose org has its own file, `accounts/<account>@<org>.github` (org lowercased; owner's ruling 2026-11-05: a
//   fine-grained token reaches one user or org), uses that one; `<account>.github` serves every org without one.
// - The token reaches git only through a credential helper given per command (`-c credential.*`), which
//   reads that file when git asks; the token itself is in no argv and no env of git's. gh gets it as
//   GH_TOKEN, in an env built from nothing (fleetd's own env never reaches gh).
// - Reports fleetd writes itself go to `<tasks>/<task>/reports/<name>-<n>.log` like 6a's, created
//   O_EXCL|O_NOFOLLOW; any token text is redacted before writing.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName, ProjectKey, TaskId } from '../domain.ts';
import { readTokenFile, type TokenFileKind } from '../anthropic/token.ts';
import { gitEnv } from '../git/env.ts';
import type { GitEnv } from '../git/run.ts';

/** The account's GitHub token file (DESIGN §12 accounts/<name>.github), or with `owner` the one for that GitHub
 * user or org, accounts/<name>@<owner>.github. Pure. */
export function githubTokenFile(p: Paths, account: AccountName, owner?: string): string {
  return path.join(p.configDir, 'accounts', `${account}${owner !== undefined ? `@${owner}` : ''}.github`);
}

/** The GitHub owner (user or org) of a `<source>/<org>/<repo>` key, lowercased. */
export function ownerOf(key: ProjectKey): string {
  return (key.split('/')[1] ?? '').toLowerCase();
}

/** Which file serves `key`'s project: its org's own when present (whatever it is: a bad one is refused when read,
 * never passed over), else the account's. Without a key, the account's. */
export function githubTokenFor(p: Paths, account: AccountName, key?: ProjectKey): { file: string; owner?: string } {
  if (key !== undefined) {
    const owner = ownerOf(key);
    const file = githubTokenFile(p, account, owner);
    try {
      fs.lstatSync(file);
      return { file, owner };
    } catch (e) {
      // Only a missing file falls back; any other error (EACCES) goes to the read, which refuses it (review).
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { file, owner };
    }
  }
  return { file: githubTokenFile(p, account) };
}

const GITHUB: TokenFileKind = { suffix: '.github', issue: 'github-file', what: 'the GitHub token file', command: 'github-token set', trim: true };

/** The token, trimmed, or undefined when the file is missing. readToken's file rules (7f): a link, a non-regular
 * file, another owner, a mode wider than 0600, an empty or malformed file throw TokenFileError (`github-file:<a>`,
 * `github-file:<a>@<owner>`). */
export function readGithubToken(p: Paths, account: AccountName, o: { uid?: number; owner?: string } = {}): string | undefined {
  return readTokenFile(p, account, o.uid !== undefined ? { uid: o.uid } : {}, o.owner !== undefined ? { ...GITHUB, owner: o.owner } : GITHUB);
}

/** The token for `key`'s project (githubTokenFor), or why there is none, as text for an issue or a log line (never
 * the token). The reason names the files tried. */
export function githubToken(p: Paths, account: AccountName, key?: ProjectKey): { token: string } | { why: string } {
  const src = githubTokenFor(p, account, key);
  const name = (owner?: string): string => `accounts/${account}${owner !== undefined ? `@${owner}` : ''}.github`;
  const file = `${name(src.owner)} (${src.file})`;
  try {
    const token = readGithubToken(p, account, src.owner !== undefined ? { owner: src.owner } : {});
    if (token !== undefined) return { token };
    const tried = key !== undefined && src.owner === undefined ? `neither ${name(ownerOf(key))} nor ${name()} exists or holds a token` : `${file} is missing or empty`;
    return { why: tried };
  } catch (e) {
    return { why: `${file} is refused: ${errText(e)}` };
  }
}

/** The engineer account (§3 Accounts: who gets the owner's issues). */
export function engineerOf(cfg: FleetConfig): AccountName {
  for (const [name, a] of cfg.accounts) if (a.engineer === true) return name;
  throw new Error('no engineer account is configured');
}

/** `<org>/<repo>` of a `<source>/<org>/<repo>` key (gh's --repo). */
export function repoOf(key: ProjectKey): string {
  return key.split('/').slice(1).join('/');
}

/** The project's bare clone and fleetd's git env on it (no work tree). */
export function cloneOf(p: Paths, key: ProjectKey): { clone: string; env: GitEnv } {
  const clone = path.join(p.projects, ...key.split('/'));
  return { clone, env: gitEnv(p, { gitDir: clone }) };
}

const shq = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * The `-c` pairs that give one git command the account's token (for `key`'s org: githubTokenFor) through a credential helper: the helper
 * list reset, then a shell helper for `base` (https://github.com unless a test forge) that answers `get` from the token file, read at
 * that moment (a rotated file answers the new token). Only the file's path is in argv.
 */
export function credentialArgs(p: Paths, account: AccountName, base = 'https://github.com', key?: ProjectKey): string[] {
  const { file } = githubTokenFor(p, account, key);
  const helper = `!f() { [ "$1" = get ] || exit 0; t=$(tr -d '[:space:]' < ${shq(file)}) || exit 1; [ -n "$t" ] || exit 1; `
    + `printf 'username=x-access-token\\npassword=%s\\n' "$t"; }; f`;
  return ['-c', 'credential.helper=', '-c', `credential.${base}.helper=${helper}`];
}

/** gh's own dirs under the state dir: nothing of a person's gh config is read. */
function ghHome(p: Paths): { home: string; config: string } {
  const home = path.join(p.stateDir, 'gh-home');
  const config = path.join(home, 'config');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  return { home, config };
}

export interface GhResult { code: number | null; stdout: string; stderr: string }

/** The default limit on one gh run. */
export const GH_TIMEOUT_MS = 60_000;

/**
 * Runs `gh <args>` with GH_TOKEN = token in an env built from nothing; never rejects on gh's own failure
 * (code non-zero, or null when killed or not started). stderr has the token redacted.
 */
export function gh(p: Paths, args: string[], token: string, o: { timeoutMs?: number } = {}): Promise<GhResult> {
  const { home, config } = ghHome(p);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    GH_CONFIG_DIR: config,
    GH_TOKEN: token,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    NO_COLOR: '1',
    LC_ALL: 'C',
  };
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: GhResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: r.code, stdout: redact(r.stdout, token), stderr: redact(r.stderr, token) });
    };
    const child = spawn('gh', args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish({ code: null, stdout: '', stderr: `gh ${args.slice(0, 2).join(' ')} timed out after ${o.timeoutMs ?? GH_TIMEOUT_MS} ms` });
    }, o.timeoutMs ?? GH_TIMEOUT_MS);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => finish({ code: null, stdout: '', stderr: `gh could not be run: ${e.message}` }));
    child.on('close', (code) => finish({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

/** `s` with every occurrence of each secret replaced. */
export function redact(s: string, ...secrets: (string | undefined)[]): string {
  let out = s;
  for (const x of secrets) if (x !== undefined && x !== '') out = out.split(x).join('[redacted]');
  return out;
}

/** Writes `text` to a new `<tasks>/<task>/reports/<name>-<n>.log` (n one past the highest); returns its path. */
export function writeReport(p: Paths, task: TaskId, name: string, text: string): string {
  const dir = path.join(p.tasks, String(task), 'reports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`report: ${dir} is not a directory`);
  const re = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-([0-9]+)\\.log$`);
  let n = 0;
  for (const e of fs.readdirSync(dir)) {
    const m = re.exec(e);
    if (m) n = Math.max(n, Number(m[1]));
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  for (let tries = 0; ; tries++) {
    n += 1;
    const file = path.join(dir, `${name}-${n}.log`);
    let fd: number;
    try {
      fd = fs.openSync(file, flags, 0o640);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 1000) throw error;
      continue;
    }
    try {
      fs.writeSync(fd, text.endsWith('\n') ? text : `${text}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return file;
  }
}

/** An Error's message, or the value as text. */
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
