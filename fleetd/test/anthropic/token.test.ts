// Sub-item 4f: the token file (STEP-2-PLAN §2.8 4f, §3 Item 4 4f; G440; DESIGN §8 secrets, §12 accounts/).
//
// Contract, from ../../src/anthropic/token.ts:
//   readToken(p, account, o?)  reads <p.configDir>/accounts/<account>.token NOW (every launch; never cached,
//     so a `fleet token set` rotation needs no restart, §8 "re-read on change"). Returns the token with the one
//     trailing "\n" token-set writes removed (a file without it reads the same); undefined when the file is
//     missing (G440: that account's Anthropic tasks wait `ready`, no issue). The file is opened
//     O_RDONLY | O_NOFOLLOW | O_NONBLOCK and fstat'd on the fd, so a FIFO never blocks. Throws TokenFileError
//     (the owner issue `token-file:<account>`, no launch) when the file:
//       - is a symbolic link, or accounts/ is one                          reason 'symlink'
//       - is not a regular file (a directory, a FIFO)                      reason 'not-regular'
//       - is not owned by fleetd's uid (o.uid, default process.getuid())   reason 'owner'
//       - has any mode bit outside 0600 (0640, 0604, 0700 ...; 0400 is fine) reason 'mode'
//       - holds nothing once the one trailing "\n" is removed              reason 'empty'
//       - holds anything else but what token-set.ts writes, /^[\x21-\x7e]+$/ plus at most one "\n":
//         a second newline, an inner space or newline, "\r\n", a NUL, a non-ASCII character; or is over
//         4096 bytes (TOKEN_FILE_MAX_BYTES)                                reason 'malformed'
//     An account name outside the loader's stem rule is a TokenFileError too, and nothing outside accounts/ is read.
//     The token (or whatever the file holds) is never in a log line (stderr), an error's message, stack or fields.
//   tokenStatus(p, account, policy, now, o?)  from lstat only, never the content: `present` means the file
//     passes the file checks (link, type, owner, mode); its content is checked at launch, by readToken. setAt =
//     the mtime (ms), expiresAt = setAt + TOKEN_LIFE_MS (365 d), expiring = now >= expiresAt -
//     token_expiry_warn_days d; `down` is o.down passed through. Missing: present false, no setAt/expiresAt,
//     expiring false. Fails a file check: present false, `refused` that check's reason, no dates. Never the
//     token, nor its length.
//
// Proposed here (gaps; §2.8's sketch lacks them): the `o.uid` seam (a test cannot chown); `o.down` as
// tokenStatus's source of `down`; TokenFileError and its reasons; the `refused` field; accounts/ as a symlink
// refused; the 4096-byte cap. The FIFO read runs in a child process (spawnSync, 5 s timeout), so an
// implementation that blocks fails the test instead of hanging this run.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readToken, tokenStatus, TokenFileError, TOKEN_FILE_MAX_BYTES, TOKEN_LIFE_MS, type TokenStatus } from '../../src/anthropic/token.ts';
import { PolicySchema } from '../../src/config/schemas.ts';
import { BASIC_CONFIG } from '../helpers/config-tree.ts';
import { tmpDir } from '../helpers/tmp.ts';

const FAKE = 'sk-ant-oat01-FAKE-test-token';
const FAKE2 = 'sk-ant-oat01-FAKE-rotated-token';
const DAY = 24 * 60 * 60 * 1000;
const MY_UID = process.getuid!();
const POLICY = PolicySchema.parse(JSON.parse(readFileSync(join(BASIC_CONFIG, 'policy.json'), 'utf8')));
const WARN_DAYS = POLICY.token_expiry_warn_days;

/** A config dir with accounts/owner.json (the basic fixture's) and, unless `token` is null, owner.token at `mode`. */
function configDir(token: string | null = FAKE + '\n', mode = 0o600): { configDir: string; file: string } {
  const dir = tmpDir('fleetd-token-');
  mkdirSync(join(dir, 'accounts'));
  writeFileSync(join(dir, 'accounts', 'owner.json'), readFileSync(join(BASIC_CONFIG, 'accounts', 'owner.json')));
  const file = join(dir, 'accounts', 'owner.token');
  if (token !== null) {
    writeFileSync(file, token);
    chmodSync(file, mode);
  }
  return { configDir: dir, file };
}

/** Run fn with process.stderr.write captured (the logger's sink); returns fn's result or error and what was written. */
function captured<T>(fn: () => T): { value?: T; error?: unknown; written: string } {
  const orig = process.stderr.write.bind(process.stderr);
  let written = '';
  (process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
    written += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    const cb = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
    cb?.();
    return true;
  };
  try {
    return { value: fn(), written };
  } catch (error) {
    return { error, written };
  } finally {
    (process.stderr as { write: unknown }).write = orig;
  }
}

/** Every string an error carries: message, stack, String(), its own fields as JSON. */
function errorText(e: unknown): string {
  const err = e as Error & Record<string, unknown>;
  let fields = '';
  try { fields = JSON.stringify({ ...err }); } catch { fields = ''; }
  return [err?.message, err?.stack, String(e), fields].join('\n');
}

function assertRefused(p: { configDir: string }, reason: string, o: { uid?: number } = {}, plant = FAKE): void {
  const r = captured(() => readToken(p, 'owner', o));
  assert.equal(r.value, undefined, 'a refused file yields no token');
  assert.ok(r.error instanceof TokenFileError, `expected TokenFileError(${reason}), got ${String(r.error)}`);
  assert.equal(r.error.reason, reason);
  assert.equal(r.error.account, 'owner');
  assert.equal(r.error.issue, 'token-file:owner');
  assert.ok(!errorText(r.error).includes(plant), 'the content is not in the error');
  assert.ok(!r.written.includes(plant), 'the content is not logged');
}

describe('readToken (token.ts)', () => {
  it('reads the token token-set wrote (0600, one trailing newline) without the newline', () => {
    const p = configDir();
    assert.equal(readToken(p, 'owner'), FAKE);
  });

  it('reads a file with no trailing newline the same', () => {
    const p = configDir(FAKE);
    assert.equal(readToken(p, 'owner'), FAKE);
  });

  it('accepts a mode narrower than 0600 (0400)', () => {
    const p = configDir(FAKE + '\n', 0o400);
    assert.equal(readToken(p, 'owner'), FAKE);
  });

  it('accepts the file when o.uid is the file owner', () => {
    const p = configDir();
    assert.equal(readToken(p, 'owner', { uid: MY_UID }), FAKE);
  });

  it('a missing token file is undefined, not an error (the tasks wait ready, G440)', () => {
    const p = configDir(null);
    const r = captured(() => readToken(p, 'owner'));
    assert.equal(r.error, undefined);
    assert.equal(r.value, undefined);
  });

  it('a missing accounts/ dir is undefined too', () => {
    const dir = tmpDir('fleetd-token-');
    assert.equal(readToken({ configDir: dir }, 'owner'), undefined);
  });

  it('re-reads at each call: a rotated file (new inode, as token-set writes it) gives the new token', () => {
    const p = configDir();
    assert.equal(readToken(p, 'owner'), FAKE);
    const tmp = p.file + '.new';
    writeFileSync(tmp, FAKE2 + '\n');
    chmodSync(tmp, 0o600);
    renameSync(tmp, p.file);
    assert.equal(readToken(p, 'owner'), FAKE2);
  });

  it('re-reads at each call: a file rewritten in place gives the new token', () => {
    const p = configDir();
    assert.equal(readToken(p, 'owner'), FAKE);
    writeFileSync(p.file, FAKE2 + '\n');
    assert.equal(readToken(p, 'owner'), FAKE2);
  });

  it('logs nothing that holds the token on a successful read', () => {
    const p = configDir();
    const r = captured(() => readToken(p, 'owner'));
    assert.equal(r.value, FAKE);
    assert.ok(!r.written.includes(FAKE));
  });

  it('refuses a symbolic link to a good 0600 file (symlink)', () => {
    const p = configDir(null);
    const real = join(p.configDir, 'elsewhere.token');
    writeFileSync(real, FAKE + '\n');
    chmodSync(real, 0o600);
    symlinkSync(real, p.file);
    assertRefused(p, 'symlink');
  });

  it('refuses accounts/ as a symbolic link to a dir holding a good file (symlink)', () => {
    const dir = tmpDir('fleetd-token-');
    const real = join(dir, 'real-accounts');
    mkdirSync(real);
    writeFileSync(join(real, 'owner.token'), FAKE + '\n');
    chmodSync(join(real, 'owner.token'), 0o600);
    symlinkSync(real, join(dir, 'accounts'));
    assertRefused({ configDir: dir }, 'symlink');
  });

  it('refuses a directory at the path (not-regular)', () => {
    const p = configDir(null);
    mkdirSync(p.file);
    assertRefused(p, 'not-regular');
  });

  it("refuses a file not owned by fleetd's uid (owner)", () => {
    const p = configDir();
    assertRefused(p, 'owner', { uid: MY_UID + 1 });
  });

  for (const mode of [0o640, 0o604, 0o644, 0o660, 0o700, 0o601, 0o610, 0o666]) {
    it(`refuses mode 0${mode.toString(8)}, wider than 0600 (mode)`, () => {
      const p = configDir(FAKE + '\n', mode);
      assert.equal(statSync(p.file).mode & 0o777, mode, 'precondition: the mode was set');
      assertRefused(p, 'mode');
    });
  }

  it('refuses a file holding only a newline (empty)', () => {
    const p = configDir('\n');
    assertRefused(p, 'empty');
  });

  // Each row plants PLANT (or a piece of it) so the leak checks have something to look for.
  const PLANT = 'sk-ant-oat01-PLANT-malformed';
  for (const [what, content, plant] of [
    ['two trailing newlines', PLANT + '\n\n', PLANT],
    ['only two newlines', '\n\n', PLANT],
    ['an inner space', PLANT + ' tail\n', PLANT],
    ['an inner newline', PLANT + '\ntail\n', PLANT],
    ['a CRLF ending', PLANT + '\r\n', PLANT],
    ['an embedded NUL', PLANT + '\0tail\n', PLANT],
    ['a non-ASCII character', PLANT + '-é\n', PLANT],
    ['a leading space', ' ' + PLANT + '\n', PLANT],
  ] as const) {
    it(`refuses content not in token-set's format: ${what} (malformed)`, () => {
      const p = configDir(content);
      assertRefused(p, 'malformed', {}, plant);
    });
  }

  it('refuses a file over TOKEN_FILE_MAX_BYTES (4096) as malformed; a long token under it reads', () => {
    assert.equal(TOKEN_FILE_MAX_BYTES, 4096);
    const PLANT = 'sk-ant-oat01-PLANT-oversize';
    const big = configDir(PLANT + 'A'.repeat(5000) + '\n');
    assertRefused(big, 'malformed', {}, PLANT);
    const long = 'sk-ant-oat01-' + 'B'.repeat(1000);
    assert.equal(readToken(configDir(long + '\n'), 'owner'), long);
  });

  it('refuses a FIFO at the path without blocking (not-regular; run in a child, 5 s timeout)', () => {
    const p = configDir(null);
    execFileSync('mkfifo', ['-m', '600', p.file]);
    const script = join(p.configDir, 'read-fifo.mts');
    const mod = new URL('../../src/anthropic/token.ts', import.meta.url).href;
    writeFileSync(script, [
      `import { readToken, TokenFileError } from ${JSON.stringify(mod)};`,
      `try { const v = readToken({ configDir: process.argv[2] }, 'owner');`,
      `  console.log(JSON.stringify({ ok: true, value: v === undefined ? null : 'returned' })); }`,
      `catch (e) { console.log(JSON.stringify({ ok: false, tokenFileError: e instanceof TokenFileError, reason: e?.reason ?? null, message: String(e?.message) })); }`,
    ].join('\n'));
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, p.configDir], {
      cwd: join(import.meta.dirname, '..', '..'), timeout: 5000, encoding: 'utf8',
    });
    assert.equal(r.signal, null, `the child was killed (${r.signal}): readToken blocked on the FIFO`);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    assert.deepEqual({ ok: out.ok, tokenFileError: out.tokenFileError, reason: out.reason },
      { ok: false, tokenFileError: true, reason: 'not-regular' }, r.stdout);
  });

  it('does not read outside accounts/ for a name that is not an account stem', () => {
    const p = configDir(null);
    writeFileSync(join(p.configDir, 'owner.token'), FAKE + '\n');
    chmodSync(join(p.configDir, 'owner.token'), 0o600);
    const r = captured(() => readToken(p, '../owner'));
    assert.notEqual(r.value, FAKE);
    assert.ok(r.error instanceof TokenFileError, `expected TokenFileError, got ${String(r.error)}`);
    assert.ok(!errorText(r.error).includes(FAKE));
  });
});

describe('tokenStatus (token.ts)', () => {
  const MTIME = Date.UTC(2026, 9, 27, 12, 0, 0);   // whole seconds, so utimes keeps it exactly

  function withMtime(): { configDir: string; file: string } {
    const p = configDir();
    utimesSync(p.file, MTIME / 1000, MTIME / 1000);
    return p;
  }

  it('TOKEN_LIFE_MS is 365 days', () => {
    assert.equal(TOKEN_LIFE_MS, 365 * DAY);
  });

  it('present: setAt is the mtime, expiresAt mtime + 365 d, not expiring well before the warning', () => {
    const p = withMtime();
    const s = tokenStatus(p, 'owner', POLICY, MTIME + DAY);
    assert.deepEqual(s, { account: 'owner', present: true, setAt: MTIME, expiresAt: MTIME + 365 * DAY, expiring: false });
  });

  it(`expiring flips exactly token_expiry_warn_days (${WARN_DAYS}) before expiresAt, and stays on past it`, () => {
    const p = withMtime();
    const warnAt = MTIME + 365 * DAY - WARN_DAYS * DAY;
    assert.equal(tokenStatus(p, 'owner', POLICY, warnAt - 1).expiring, false);
    assert.equal(tokenStatus(p, 'owner', POLICY, warnAt).expiring, true);
    assert.equal(tokenStatus(p, 'owner', POLICY, MTIME + 365 * DAY + DAY).expiring, true);
  });

  it("uses the policy's token_expiry_warn_days, not a constant", () => {
    const p = withMtime();
    const now = MTIME + 365 * DAY - 10 * DAY;
    assert.equal(tokenStatus(p, 'owner', { token_expiry_warn_days: 5 }, now).expiring, false);
    assert.equal(tokenStatus(p, 'owner', { token_expiry_warn_days: 11 }, now).expiring, true);
  });

  it('missing: present false, no setAt or expiresAt, expiring false', () => {
    const p = configDir(null);
    assert.deepEqual(tokenStatus(p, 'owner', POLICY, MTIME), { account: 'owner', present: false, expiring: false });
  });

  it('passes o.down through as down', () => {
    const p = withMtime();
    const s = tokenStatus(p, 'owner', POLICY, MTIME, { down: 'auth: 401 from api.anthropic.com' });
    assert.equal(s.down, 'auth: 401 from api.anthropic.com');
    assert.equal(s.present, true);
  });

  it('a refused file is present false with the reason, and no dates', () => {
    const wide = configDir(FAKE + '\n', 0o644);
    const s = tokenStatus(wide, 'owner', POLICY, MTIME);
    assert.equal(s.present, false);
    assert.equal(s.refused, 'mode');
    assert.equal(s.setAt, undefined);
    assert.equal(s.expiresAt, undefined);

    const link = configDir(null);
    const real = join(link.configDir, 'elsewhere.token');
    writeFileSync(real, FAKE + '\n');
    chmodSync(real, 0o600);
    symlinkSync(real, link.file);
    assert.equal(tokenStatus(link, 'owner', POLICY, MTIME).refused, 'symlink');

    const other = configDir();
    assert.equal(tokenStatus(other, 'owner', POLICY, MTIME, { uid: MY_UID + 1 }).refused, 'owner');
  });

  it('a FIFO at the path is present false, refused not-regular (lstat only, never opened)', () => {
    const p = configDir(null);
    execFileSync('mkfifo', ['-m', '600', p.file]);
    const s = tokenStatus(p, 'owner', POLICY, MTIME);
    assert.equal(s.present, false);
    assert.equal(s.refused, 'not-regular');
  });

  it('present means the file checks pass: malformed content is not looked at (readToken refuses it at launch)', () => {
    const p = configDir('not a token\n');
    utimesSync(p.file, MTIME / 1000, MTIME / 1000);
    const s = tokenStatus(p, 'owner', POLICY, MTIME);
    assert.equal(s.present, true);
    assert.equal(s.refused, undefined);
    assert.equal(s.setAt, MTIME);
  });

  it('never carries the token or its length', () => {
    const p = withMtime();
    const r = captured(() => tokenStatus(p, 'owner', POLICY, MTIME));
    if (r.error !== undefined) throw r.error;
    const s = r.value as TokenStatus;
    const json = JSON.stringify(s);
    assert.ok(!json.includes(FAKE));
    assert.ok(!r.written.includes(FAKE));
    const allowed = new Set(['account', 'present', 'setAt', 'expiresAt', 'expiring', 'down', 'refused']);
    for (const k of Object.keys(s)) assert.ok(allowed.has(k), `unexpected field ${k}`);
    for (const v of Object.values(s)) {
      if (typeof v === 'number') assert.notEqual(v, FAKE.length);
      if (typeof v === 'number') assert.notEqual(v, FAKE.length + 1);
    }
  });
});
