// token (STEP-2-PLAN §2.8 4f, §3 Item 4 4f; G440; DESIGN §8, §12): an account's Anthropic token file,
// <config>/accounts/<account>.token, read at each launch, and its status. The rules are pinned in
// test/anthropic/token.test.ts's header. The token is never cached, logged or put in an error: an error
// names the account and the check that failed, never what the file holds.

import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, type Stats } from 'node:fs';
import { join } from 'node:path';

import type { AccountName } from '../domain.ts';
import type { PolicyConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';

/** setup-token's one-year life: expiresAt = the file's mtime + this (G440). */
export const TOKEN_LIFE_MS = 365 * 24 * 60 * 60 * 1000;

export interface TokenStatus {
  account: AccountName;
  /** The file passes the file checks (link, type, owner, mode); its content is checked at launch. */
  present: boolean;
  setAt?: number;
  expiresAt?: number;
  expiring: boolean;
  down?: string;
  /** Why the file is refused; present is then false. A file that exists and fails a file check (link, type,
   * owner, mode) gives that check; an account name outside the stem rule gives 'malformed'. Content is not
   * checked here (readToken does, at launch). Proposed in 4f's tests. */
  refused?: TokenRefusal;
}

export type TokenRefusal = 'symlink' | 'not-regular' | 'owner' | 'mode' | 'empty' | 'malformed';

/** A token file larger than this is refused 'malformed' (a real token is about 100 bytes). */
export const TOKEN_FILE_MAX_BYTES = 4096;

/** A token file fleetd will not use: the owner issue `token-file:<account>`, and no launch. Never holds the token. */
export class TokenFileError extends Error {
  readonly account: AccountName;
  readonly reason: TokenRefusal;
  readonly issue: string;

  /** `issue` defaults to `token-file:<account>`; a name that is not an account stem passes its own. */
  constructor(account: AccountName, reason: TokenRefusal, message: string, issue = `token-file:${account}`) {
    super(message);
    this.name = 'TokenFileError';
    this.account = account;
    this.reason = reason;
    this.issue = issue;
  }
}

export interface TokenOpts {
  /** fleetd's uid, the file's required owner (default process.getuid()). */
  uid?: number;
}

/** The loader's entity-name rule minus hidden names (as cli/token-set.ts): no '/', no leading '.'. */
const ACCOUNT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
/** What token-set writes: printable ASCII with no space (the one trailing newline is removed first). */
const TOKEN = /^[\x21-\x7e]+$/;

/** Which account secret a file holds: the Anthropic token (readToken) or the GitHub token (7f, forge.ts's
 * readGithubToken). The file rules are the same; the file, the issue and the remedy differ. */
export interface TokenFileKind {
  /** accounts/<account><suffix> */
  suffix: '.token' | '.github' | '.cloudflare';
  /** The issue is `<issue>:<account>`. */
  issue: string;
  /** How a message names the file: `<what> for account <a>`. */
  what: string;
  /** The remedy, `fleet <command> <account>`. */
  command: string;
  /** C-locale whitespace around the token is dropped, as the credential helper's `tr -d '[:space:]'` does (so gh
   * and git never read different tokens); otherwise one trailing "\n". */
  trim?: boolean;
  /** 3l follow-up (owner, 2026-11-05): a GitHub token for one resource owner, accounts/<account>@<owner><suffix>
   * (a fine-grained token reaches one user or org). Lowercase; GITHUB_OWNER's rule. */
  owner?: string;
}

/** A GitHub user or org name, lowercased: letters, digits and single inner hyphens, at most 39 characters. */
export const GITHUB_OWNER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;

/** The file stem and how messages name it: `<account>` or `<account>@<owner>`. */
const stemOf = (account: AccountName, k: TokenFileKind): string => (k.owner !== undefined ? `${account}@${k.owner}` : account);

const ANTHROPIC: TokenFileKind = { suffix: '.token', issue: 'token-file', what: 'the token file', command: 'token set' };

const REASON_TEXT: Record<TokenRefusal, string> = {
  symlink: 'is a symbolic link, or accounts/ is one',
  'not-regular': 'is not a regular file',
  owner: "is not owned by fleetd's user",
  mode: 'is readable or writable by others (it must be 0600 or narrower)',
  empty: 'is empty',
  malformed: 'does not hold a token in the form `fleet %s` writes',
};

function refuse(account: AccountName, reason: TokenRefusal, k: TokenFileKind = ANTHROPIC): TokenFileError {
  const remedy = `fleet ${k.command} ${account}${k.owner !== undefined ? ` --owner ${k.owner}` : ''}`;
  const whose = k.owner !== undefined ? `account ${account} (GitHub owner ${k.owner})` : `account ${account}`;
  return new TokenFileError(account, reason,
    `${k.what} for ${whose} ${REASON_TEXT[reason].replace('%s', k.command)}; run \`${remedy}\``,
    `${k.issue}:${stemOf(account, k)}`);
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

/** The file checks (type, owner, mode) on a stat of the file itself. */
function fileCheck(st: Stats, uid: number): TokenRefusal | undefined {
  if (st.isSymbolicLink()) return 'symlink';
  if (!st.isFile()) return 'not-regular';
  if (st.uid !== uid) return 'owner';
  if ((st.mode & 0o7177) !== 0) return 'mode';
  return undefined;
}

/**
 * accounts/ and the token file's path, after the name and accounts/ checks; undefined when accounts/ is
 * missing. Throws TokenFileError for a bad name or accounts/ that is a link or not a directory.
 */
function tokenPath(p: Pick<Paths, 'configDir'>, account: AccountName, k: TokenFileKind = ANTHROPIC): string | undefined {
  // The name is never echoed (not in the message, account or issue): it failed the rule, so it is not
  // known to be a name and might be something pasted in its place.
  if (!ACCOUNT_NAME.test(account) || (k.owner !== undefined && !GITHUB_OWNER.test(k.owner))) {
    throw new TokenFileError('', 'malformed', 'the account or owner name is not a token file stem; no token file read',
      `${k.issue}:invalid-name`);
  }
  const dir = join(p.configDir, 'accounts');
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch (e) {
    const code = errCode(e);
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new Error(`cannot stat the accounts directory (${code ?? 'error'})`);
  }
  if (st.isSymbolicLink()) throw refuse(account, 'symlink', k);
  if (!st.isDirectory()) throw refuse(account, 'not-regular', k);
  return join(dir, `${stemOf(account, k)}${k.suffix}`);
}

/** The token, read now (never cached, never logged); undefined when the file is missing; TokenFileError when refused. */
export function readToken(p: Pick<Paths, 'configDir'>, account: AccountName, o: TokenOpts = {}): string | undefined {
  return readTokenFile(p, account, o, ANTHROPIC);
}

/** readToken's file rules for another kind of account secret (7f: the GitHub token). */
export function readTokenFile(p: Pick<Paths, 'configDir'>, account: AccountName, o: TokenOpts, k: TokenFileKind): string | undefined {
  const uid = o.uid ?? process.getuid!();
  const file = tokenPath(p, account, k);
  if (file === undefined) return undefined;
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO opens at once and is refused by the fstat below, never read.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = errCode(e);
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw refuse(account, 'symlink', k);
    if (code === 'ENXIO' || code === 'ENOTDIR') throw refuse(account, 'not-regular', k);
    if (code === 'EACCES' || code === 'EPERM') {
      // A file fleetd cannot open is usually one another user wrote (a wrong-user `fleet token set`: 0600,
      // owned by that user): name the file check it fails, as tokenStatus does, so the owner issue says
      // why. No unit test covers this branch: making the file unreadable to the test needs a chown.
      let reason: TokenRefusal | undefined;
      try { reason = fileCheck(lstatSync(file), uid); } catch { reason = undefined; }
      if (reason !== undefined) throw refuse(account, reason, k);
    }
    throw new Error(`cannot open ${k.what} for account ${account} (${code ?? 'error'})`);
  }
  // One byte past the cap tells an oversize file apart without trusting st.size. Zeroed on every path.
  const buf = Buffer.alloc(TOKEN_FILE_MAX_BYTES + 1);
  try {
    let n = 0;
    try {
      const reason = fileCheck(fstatSync(fd), uid);
      if (reason !== undefined) throw refuse(account, reason, k);
      for (;;) {
        const got = readSync(fd, buf, n, buf.length - n, null);
        if (got === 0) break;
        n += got;
        if (n === buf.length) break;
      }
    } catch (e) {
      if (e instanceof TokenFileError) throw e;
      throw new Error(`cannot read ${k.what} for account ${account} (${errCode(e) ?? 'error'})`);
    } finally {
      closeSync(fd);
    }
    if (n > TOKEN_FILE_MAX_BYTES) throw refuse(account, 'malformed', k);
    let end = n;
    if (end > 0 && buf[end - 1] === 0x0a) end--;
    const text = k.trim === true ? buf.toString('latin1', 0, end).replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '') : buf.toString('latin1', 0, end);
    if (text === '') throw refuse(account, 'empty', k);
    if (!TOKEN.test(text)) throw refuse(account, 'malformed', k);
    return text;
  } finally {
    buf.fill(0);
  }
}

/** The file's status, from lstat only (G440); `down` is the account's Anthropic down state, passed through. */
export function tokenStatus(p: Pick<Paths, 'configDir'>, account: AccountName, policy: Pick<PolicyConfig, 'token_expiry_warn_days'>,
  now: number, o: TokenOpts & { down?: string } = {}): TokenStatus {
  const uid = o.uid ?? process.getuid!();
  const base = (): TokenStatus => {
    const s: TokenStatus = { account, present: false, expiring: false };
    if (o.down !== undefined) s.down = o.down;
    return s;
  };
  let file: string | undefined;
  try {
    file = tokenPath(p, account);
  } catch (e) {
    // A stat error on accounts/ is reported like one on the file (below), not thrown.
    return { ...base(), refused: e instanceof TokenFileError ? e.reason : 'not-regular' };
  }
  if (file === undefined) return base();
  let st: Stats;
  try {
    st = lstatSync(file);
  } catch (e) {
    const code = errCode(e);
    if (code === 'ENOENT') return base();
    // Any other errno (EACCES on accounts/, ENOTDIR ...): not a usable file, reported rather than thrown.
    return { ...base(), refused: 'not-regular' };
  }
  const reason = fileCheck(st, uid);
  if (reason !== undefined) return { ...base(), refused: reason };
  const setAt = Math.floor(st.mtimeMs);
  const expiresAt = setAt + TOKEN_LIFE_MS;
  const s: TokenStatus = {
    account, present: true, setAt, expiresAt,
    expiring: now >= expiresAt - policy.token_expiry_warn_days * 24 * 60 * 60 * 1000,
  };
  if (o.down !== undefined) s.down = o.down;
  return s;
}
