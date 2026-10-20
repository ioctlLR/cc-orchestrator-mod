// Sub-item 2b: resolving accounts' unix_user to a uid (STEP-1-PLAN §2.2 UserResolver, §3 Item 2
// "2b" users bullet; DESIGN §2b Service, §12; G8, G9).
//
// Seams this file relies on:
//   loadConfig(dir, { users, fleetUid, dev, validateTemplates }) (src/config/load.ts, see load.test.ts)
//     sets ResolvedAccount.uid from users.uidOf(unix_user).
//   getentResolver(bin = 'getent'): UserResolver (src/config/users.ts). uidOf(user) runs
//     `<bin> passwd <user>` synchronously (spawnSync, no shell) and returns field 3 of the
//     passwd line as a number; undefined when the command exits 2 (no such user) or with any other
//     non-zero status (exit 1 included), never a throw. `bin` exists so
//     a test can point it at a fake script.
//
// Pinned rules (the plan is silent; these are the defaults 2b builds on):
// - An unknown unix_user → a 'ref' error on accounts/<name>.json; the account loads without uid.
// - An account whose uid equals fleetUid → a 'rejected' error on accounts/<name>.json unless
//   `dev`; the account loads without uid (no uid, no acting call: the same outcome as an unknown
//   user). With `dev` the uid is kept and there is no error (G9).
// - An account with no unix_user is not looked up and has no uid; that is not an error.
// - getentResolver: a name that starts with '-' or contains ':', '/', whitespace or NUL is never
//   passed to getent (no option injection) and resolves to undefined; output that is not a passwd
//   line for the asked name (wrong name, non-numeric uid, empty) resolves to undefined; so does a
//   getent binary that cannot be run (uidOf never throws).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/load.ts';
import { getentResolver } from '../../src/config/users.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { BASIC_CONFIG, FLEET_UID, OWNER_UID, basicJson, copyBasic, fakeUsers, loadDeps } from '../helpers/config-tree.ts';

describe('users: unix_user → uid through the UserResolver (G8)', () => {
  it('resolves the owner and does not look up an account with no unix_user', () => {
    const users = fakeUsers({ afward: OWNER_UID });
    const cfg = loadConfig(BASIC_CONFIG, loadDeps({ users }));
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.accounts.get('owner')!.uid, OWNER_UID);
    assert.equal(cfg.accounts.get('second')!.uid, undefined);
    assert.deepEqual([...new Set(users.calls)], ['afward']);
  });

  it('an unknown user is a ref error and the account still loads without uid', () => {
    const cfg = loadConfig(BASIC_CONFIG, loadDeps({ users: fakeUsers({}) }));
    const errs = cfg.errors.filter((e) => e.file === 'accounts/owner.json');
    assert.equal(errs.length, 1, JSON.stringify(cfg.errors));
    assert.equal(errs[0]!.kind, 'ref');
    assert.match(errs[0]!.message, /afward/);
    const owner = cfg.accounts.get('owner')!;
    assert.ok(owner, 'the account is still loaded');
    assert.equal(owner.uid, undefined);
    assert.equal(owner.engineer, true);
    assert.ok(cfg.projects.has('local/afward/scratch'), 'its projects still load');
  });

  it('a second account with a unix_user resolves too', () => {
    const dir = copyBasic(tmpDir(), { accounts: { second: { ...basicJson('accounts/second.json'), unix_user: 'sam' } } });
    const cfg = loadConfig(dir, loadDeps({ users: fakeUsers({ afward: OWNER_UID, sam: 1001 }) }));
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.accounts.get('second')!.uid, 1001);
  });
});

describe("users: an account with fleetd's own uid (G9, §2b Service)", () => {
  function load(dev: boolean): FleetConfig {
    return loadConfig(BASIC_CONFIG, loadDeps({ users: fakeUsers({ afward: FLEET_UID }), fleetUid: FLEET_UID, dev }));
  }

  it('is a rejected error and the account loads without uid', () => {
    const cfg = load(false);
    const errs = cfg.errors.filter((e) => e.file === 'accounts/owner.json');
    assert.equal(errs.length, 1, JSON.stringify(cfg.errors));
    assert.equal(errs[0]!.kind, 'rejected');
    const owner = cfg.accounts.get('owner')!;
    assert.ok(owner);
    assert.equal(owner.uid, undefined);
  });

  it('with dev, is accepted with its uid', () => {
    const cfg = load(true);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.accounts.get('owner')!.uid, FLEET_UID);
  });

  it('dev does not change an ordinary account', () => {
    const cfg = loadConfig(BASIC_CONFIG, loadDeps({ dev: true }));
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.accounts.get('owner')!.uid, OWNER_UID);
  });
});

describe('getentResolver: the real getent', () => {
  const me = userInfo();
  const haveGetent = ['/usr/bin/getent', '/bin/getent'].some((p) => existsSync(p));

  it('resolves the current user to its uid', { skip: !haveGetent && 'no getent on this host' }, () => {
    assert.equal(getentResolver().uidOf(me.username), me.uid);
  });

  it('resolves root to 0', { skip: !haveGetent && 'no getent on this host' }, () => {
    assert.equal(getentResolver().uidOf('root'), 0);
  });

  it('returns undefined for a user that does not exist (getent exits 2)', { skip: !haveGetent && 'no getent on this host' }, () => {
    assert.equal(getentResolver().uidOf('no-such-user-fleetd-test-x9'), undefined);
  });
});

describe('getentResolver: parsing, through a fake getent', () => {
  // Logs its argv, prints a passwd line for alice, a malformed line for broken, a line for the
  // wrong user for liar, nothing for silent, exits 1 for failing and 2 for anyone else (getent's "key not found").
  function fakeGetent(): { bin: string; log: string } {
    const dir = tmpDir();
    const bin = join(dir, 'getent');
    const log = join(dir, 'argv.log');
    writeFileSync(bin, [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${log}'`,
      'if [ "$1" != passwd ]; then exit 1; fi',
      'case "$2" in',
      "  alice) echo 'alice:x:1234:1234:Alice,,,:/home/alice:/bin/bash' ;;",
      "  broken) echo 'broken:x:notanumber:1:,,,:/nonexistent:/usr/sbin/nologin' ;;",
      "  liar) echo 'someoneelse:x:4321:4321::/home/x:/bin/sh' ;;",
      "  silent) ;;",
      "  failing) echo 'getent: something broke' >&2; exit 1 ;;",
      '  *) exit 2 ;;',
      'esac',
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);
    return { bin, log };
  }
  const argv = (log: string): string[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

  it('runs `<bin> passwd <user>` and returns the uid field', () => {
    const { bin, log } = fakeGetent();
    assert.equal(getentResolver(bin).uidOf('alice'), 1234);
    assert.deepEqual(argv(log), ['passwd alice']);
  });

  it('returns undefined on exit 2', () => {
    const { bin } = fakeGetent();
    assert.equal(getentResolver(bin).uidOf('bob'), undefined);
  });

  it('returns undefined on exit 1, without throwing', () => {
    const { bin } = fakeGetent();
    assert.equal(getentResolver(bin).uidOf('failing'), undefined);
  });

  it('returns undefined when the output is not a passwd line for that user', () => {
    const { bin } = fakeGetent();
    const r = getentResolver(bin);
    assert.equal(r.uidOf('broken'), undefined);
    assert.equal(r.uidOf('liar'), undefined);
    assert.equal(r.uidOf('silent'), undefined);
  });

  it('never passes a name that could be an option or is not a user name', () => {
    const { bin, log } = fakeGetent();
    const r = getentResolver(bin);
    for (const name of ['-s', '--service=files', 'a:b', 'a/b', 'a b', '', 'a\0b']) assert.equal(r.uidOf(name), undefined, JSON.stringify(name));
    assert.deepEqual(argv(log), []);
  });

  it('a missing binary resolves to undefined rather than throwing', () => {
    assert.equal(getentResolver(join(tmpDir(), 'no-getent-here')).uidOf('alice'), undefined);
  });
});
