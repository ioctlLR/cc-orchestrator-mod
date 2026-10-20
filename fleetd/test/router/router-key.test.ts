// Sub-item 7a: the router key file's checks (STEP-1-PLAN §3 7a "key file mode", §7 G28; DESIGN §8).
//
// Contract this file relies on, from ../../src/router/router-key.ts:
//   readRouterKey(path: string):
//       { ok: true; key: string }
//     | { ok: false; reason: 'key_missing' | 'key_mode'; message: string }
//   Never throws. The monitor (7b) maps a failure to EndpointHealth
//   { state: 'config_error', reason, message } and makes no router call.
//
// Rules pinned here that DESIGN.md and G28 leave implicit:
//   - key_mode: the file's mode has any group or other bit (mode & 0o077 != 0), as ssh refuses a key;
//     0600 and 0400 are fine. Only the file's mode is checked, not its directory's.
//   - key_missing: no file (a dangling symlink included), a directory at the path, or a file holding only
//     whitespace.
//   - a file its owner cannot read (mode 0000, EACCES) is key_mode: the remedy is the same chmod 600.
//   - a symlink is followed, and the target's mode is the one checked.
//   - readRouterKey never throws, whatever is at the path.
//   - the key is the file's contents trimmed.
//   - every message names the key file's path and never contains the key.
//   - the file is read on every call (no caching), so a key written later is seen on the next poll.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readRouterKey } from '../../src/router/router-key.ts';
import { tmpDir } from '../helpers/tmp.ts';

const KEY = 'sk-router-key-test-3d9f0b';

function keyFile(contents: string | null, mode = 0o600, dirMode = 0o700): string {
  const dir = path.join(tmpDir(), 'config');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'router.key');
  if (contents !== null) {
    fs.writeFileSync(file, contents, { mode });
    fs.chmodSync(file, mode);
  }
  fs.chmodSync(dir, dirMode);
  return file;
}

function assertFailure(r: ReturnType<typeof readRouterKey>, reason: 'key_missing' | 'key_mode', file: string): void {
  assert.equal(r.ok, false, `expected ${reason}, got ok`);
  if (r.ok) return;
  assert.equal(r.reason, reason);
  assert.ok(r.message.includes(file), `message names the key file: ${r.message}`);
  assert.ok(!r.message.includes(KEY), 'message contains the key');
  assert.equal('key' in r, false, 'a failure carries no key');
}

describe('readRouterKey', () => {
  it('a 0600 file → ok with the key trimmed', () => {
    const file = keyFile(`  ${KEY} \n`);
    assert.deepEqual(readRouterKey(file), { ok: true, key: KEY });
  });

  it('a 0400 file → ok', () => {
    const file = keyFile(KEY + '\n', 0o400);
    assert.deepEqual(readRouterKey(file), { ok: true, key: KEY });
  });

  it('no file → key_missing, naming the path', () => {
    const file = keyFile(null);
    assertFailure(readRouterKey(file), 'key_missing', file);
  });

  it('no config dir at all → key_missing', () => {
    const file = path.join(tmpDir(), 'absent', 'router.key');
    assertFailure(readRouterKey(file), 'key_missing', file);
  });

  it('an empty or whitespace-only file → key_missing', () => {
    for (const body of ['', ' \n\t\n']) {
      const file = keyFile(body);
      assertFailure(readRouterKey(file), 'key_missing', file);
    }
  });

  for (const mode of [0o640, 0o644, 0o604, 0o660, 0o606, 0o610, 0o601, 0o700 | 0o040]) {
    it(`a file readable or writable beyond its owner (mode ${mode.toString(8)}) → key_mode (G28)`, () => {
      const file = keyFile(KEY + '\n', mode);
      assertFailure(readRouterKey(file), 'key_mode', file);
    });
  }

  it("only the file's mode counts: a 0755 directory with a 0600 file → ok", () => {
    const file = keyFile(KEY + '\n', 0o600, 0o755);
    assert.deepEqual(readRouterKey(file), { ok: true, key: KEY });
  });

  it('a 0000 file (EACCES) → key_mode, without throwing', { skip: process.getuid?.() === 0 ? 'root reads a 0000 file' : false }, () => {
    const file = keyFile(KEY + '\n', 0o000);
    assertFailure(readRouterKey(file), 'key_mode', file);
  });

  it('a directory at the path → key_missing, without throwing', () => {
    const file = keyFile(null);
    fs.mkdirSync(file, { mode: 0o700 });
    assertFailure(readRouterKey(file), 'key_missing', file);
  });

  it("a symlink is followed and the target's mode checked", () => {
    const dir = path.join(tmpDir(), 'config');
    fs.mkdirSync(dir, { mode: 0o700 });
    const link = path.join(dir, 'router.key');
    const target = path.join(dir, 'real.key');
    fs.writeFileSync(target, KEY + '\n', { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    fs.symlinkSync(target, link);
    assert.deepEqual(readRouterKey(link), { ok: true, key: KEY });
    fs.chmodSync(target, 0o644);
    assertFailure(readRouterKey(link), 'key_mode', link);
    fs.rmSync(target);
    assertFailure(readRouterKey(link), 'key_missing', link);
  });

  it('reads the file on every call: missing, then written, then fixed from a bad mode', () => {
    const file = keyFile(null);
    assertFailure(readRouterKey(file), 'key_missing', file);
    fs.writeFileSync(file, KEY + '\n', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    assertFailure(readRouterKey(file), 'key_mode', file);
    fs.chmodSync(file, 0o600);
    assert.deepEqual(readRouterKey(file), { ok: true, key: KEY });
    fs.writeFileSync(file, 'sk-rotated\n');
    assert.deepEqual(readRouterKey(file), { ok: true, key: 'sk-rotated' });
  });
});

describe('readRouterKey: a malformed key', () => {
  for (const [name, body] of [
    ['an inner newline', `${KEY}\nsecond-line`],
    ['an inner space', `${KEY} tail`],
    ['a control character', `${KEY}\u0001tail`],
    ['a non-ASCII character', `${KEY}é`],
  ] as const) {
    it(`${name} → key_missing "malformed", without the key in the message`, () => {
      const file = keyFile(body + '\n');
      const r = readRouterKey(file);
      assertFailure(r, 'key_missing', file);
      if (!r.ok) assert.match(r.message, /malformed/);
    });
  }

  it('a FIFO at the path → key_missing without blocking', () => {
    const file = keyFile(null);
    execFileSync('mkfifo', ['-m', '600', file]);
    assertFailure(readRouterKey(file), 'key_missing', file);
  });
});
