// fleet token set <account> [--config-dir <dir>] (DESIGN §8, §2b "Service", §12 accounts/); also
// fleet github-token set <account> [--owner <github user or org>] [--config-dir <dir>] (7f; --owner: owner's ruling 2026-11-05);
// fleet cloudflare-token set <account> [--config-dir <dir>] (D-P15: the token a merge.json `deploy` gets).
//
// Stores an account's Anthropic token, the one-year OAuth token `claude setup-token` prints, at
// <config>/accounts/<account>.token, mode 0600 whatever the umask, by atomic rename (a replaced file gets a
// new inode). Run as `fleet` (`sudo -u fleet`) on the fleet host; fleetd re-reads the file on change. The
// token is read from stdin exactly like the router key (src/cli/secret-io.ts): a TTY is prompted on stderr
// with echo off and ends at Enter; anything else is read to EOF, at most 64 KiB. It makes no socket call.
// The token never reaches stdout, stderr, a log, process.env, an error message or argv.
//
// Rules this command pins (DESIGN leaves them open):
//   - The account name follows the config loader's rule for entity files (config/load.ts: STEM, and its
//     listing skips names that start with '.'): letters, digits, '.', '_' and '-', not starting with '.'.
//     So no '/', no '..' and nothing the loader would never see. A bad name is exit 2.
//   - The account must already exist: <config>/accounts/<account>.json a regular file, and accounts/ a
//     directory, neither a symbolic link (the loader follows no links). Otherwise exit 1, naming the
//     accounts that do exist. A token is never written for an account fleetd cannot load, so a typo in
//     the name cannot leave a stray token file. As a consequence the command creates no directory: the
//     config dir and accounts/ exist whenever the account file does. Both checks run before stdin is read.
//   - A name is echoed (in the prompt and the success line) only once it has passed both checks: someone
//     who pastes the token as the argument must not see it printed back. An unexpected extra argument is
//     never echoed either.
//   - The token is trimmed; empty, or anything other than printable ASCII with no spaces (an inner
//     newline, space, control or non-ASCII character), is exit 1 with nothing written and an existing
//     file unchanged. No prefix is required: `sk-ant-oat01-` is what setup-token prints today.
//   - The file holds the token followed by one "\n". The config loader never opens it (config/load.ts).
//   - The config dir defaults to $HOME/.config/fleet, as for router-key set ($HOME is `fleet`'s under
//     `sudo -u fleet`).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../util/atomic-write.ts';
import { GITHUB_OWNER } from '../anthropic/token.ts';
import { readAll, readTty, Refusal, UsageError } from './secret-io.ts';

/** The loader's entity-name rule (config/load.ts STEM) minus the hidden names its listing skips. */
const ACCOUNT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const FLAG = /^--?[A-Za-z][A-Za-z-]{0,30}$/;

/** True when `p` is a `kind` and not a symbolic link; false when missing. Other errors are a Refusal. */
function isPlain(p: string, kind: 'file' | 'dir'): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw new Refusal(`cannot read ${p} (${code ?? 'error'})`);
  }
  return kind === 'file' ? st.isFile() : st.isDirectory();
}

/** The names of the accounts the loader would see: visible regular `*.json` files in accounts/. */
function knownAccounts(accountsDir: string): string[] {
  try {
    return fs.readdirSync(accountsDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.json') && ACCOUNT_NAME.test(d.name.slice(0, -'.json'.length)))
      .map((d) => d.name.slice(0, -'.json'.length))
      .sort();
  } catch {
    return [];
  }
}

/** What tokenSet stores: the Anthropic token (the default) or, for `fleet github-token set`, the GitHub token. */
export interface TokenKind { suffix: '.token' | '.github' | '.cloudflare'; what: string; command: string; owners?: boolean }
const ANTHROPIC: TokenKind = { suffix: '.token', what: 'Anthropic token', command: 'token set' };

export async function tokenSet(args: string[], kind: TokenKind = ANTHROPIC): Promise<void> {
  let configDir: string | undefined;
  let account: string | undefined;
  let owner: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (kind.owners === true && (a === '--owner' || a.startsWith('--owner='))) {
      // A GitHub user or org with a token of its own (owner's ruling, 2026-11-05): accounts/<account>@<owner>.github.
      const v = a === '--owner' ? args[++i] : a.slice('--owner='.length);
      if (v === undefined || !GITHUB_OWNER.test(v.toLowerCase())) throw new UsageError('--owner needs a GitHub user or org name');
      owner = v.toLowerCase();
    } else if (a === '--config-dir') {
      const v = args[++i];
      if (v === undefined || v === '') throw new UsageError('--config-dir needs a directory');
      configDir = v;
    } else if (a.startsWith('--config-dir=')) {
      configDir = a.slice('--config-dir='.length);
      if (configDir === '') throw new UsageError('--config-dir needs a directory');
    } else if (a.startsWith('-') && a !== '-') {
      throw new UsageError(FLAG.test(a) ? `unknown flag ${a}` : 'unknown flag');
    } else if (account === undefined) {
      account = a;
    } else {
      throw new UsageError(`${kind.command} takes one account name; the token is read from stdin, never given as an argument`);
    }
  }
  if (account === undefined) throw new UsageError(`${kind.command} needs an account name`);
  if (!ACCOUNT_NAME.test(account)) {
    throw new UsageError("the account name may hold only letters, digits, '.', '_' and '-', and may not start with '.'");
  }

  const dir = path.resolve(configDir ?? path.join(os.homedir(), '.config', 'fleet'));
  const accountsDir = path.join(dir, 'accounts');
  if (!isPlain(accountsDir, 'dir') || !isPlain(path.join(accountsDir, `${account}.json`), 'file')) {
    const known = knownAccounts(accountsDir);
    throw new Refusal(`no such account in ${accountsDir} (write accounts/<name>.json first; ` +
      `${known.length > 0 ? `accounts there: ${known.join(', ')}` : 'there are none'}); nothing written`);
  }

  const raw = process.stdin.isTTY
    ? await readTty(`${kind.what} for ${account} (input hidden): `, 'token')
    : await readAll(process.stdin, 'token');
  const token = raw.trim();
  if (token === '') throw new Refusal('no token given; nothing written');
  // A token is printable ASCII with no space: anything else is not a token and would break the header.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Refusal('the token must be printable ASCII with no spaces or control characters; nothing written');
  }

  const file = path.join(accountsDir, `${account}${owner !== undefined ? `@${owner}` : ''}${kind.suffix}`);
  atomicWrite(file, token + '\n', 0o600);
  process.stdout.write(`${kind === ANTHROPIC ? 'token' : kind.what} for ${account}${owner !== undefined ? ` (${owner})` : ''} written to ${file}\n`);
}
