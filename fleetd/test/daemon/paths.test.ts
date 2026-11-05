// Item 1b: derived paths (STEP-1-PLAN §1 "Derived paths", DESIGN §11a, §8).
//
// Seam: paths(args) in src/daemon/paths.ts, pure. Paths has stateDir, configDir, socket,
// socketDir (dirname of socket), db, lock, esaState, tasks, worktrees, workers, chats,
// parcels, pkg, routerKey, and (step 2, 2a) projects and gitconfig (STEP-2-PLAN §2 Paths, G42,
// G43). `PathArgs.projects` is optional: absent, `projects` is `<state>/projects`; given, it is
// taken as given (resolved). The no-flag default is `~/projects` (G42), set by parseArgs from the
// home it is given: the daemon's own; for `fleet project add`, the `fleet` user's home looked up
// with `getent passwd fleet`, and the CLI refuses when there is no `fleet` user (G77).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../../src/daemon/paths.ts';
import { parseArgs } from '../../src/daemon/args.ts';
import { tmpDir } from '../helpers/tmp.ts';

const args = { stateDir: '/srv/st', configDir: '/srv/cfg', socket: '/srv/sock/fleetd.sock', dev: false };

describe('paths', () => {
  it('derives every path in plan §1 from the state and config dirs', () => {
    const p = paths(args);
    assert.equal(p.stateDir, '/srv/st');
    assert.equal(p.configDir, '/srv/cfg');
    assert.equal(p.db, '/srv/st/fleetd.sqlite');
    assert.equal(p.lock, '/srv/st/fleetd.lock');
    assert.equal(p.esaState, '/srv/st/esa');
    assert.equal(p.tasks, '/srv/st/tasks');
    assert.equal(p.worktrees, '/srv/st/worktrees');
    assert.equal(p.workers, '/srv/st/workers');
    assert.equal(p.chats, '/srv/st/chats');
    assert.equal(p.parcels, '/srv/st/parcels');
    assert.equal(p.pkg, '/srv/st/pkg');
    assert.equal(p.routerKey, '/srv/cfg/router.key');
    assert.equal(p.gitconfig, '/srv/st/gitconfig');
    assert.equal(p.projects, '/srv/st/projects', 'projects defaults to <state>/projects when absent');
  });

  it('takes projects as given when present', () => {
    const p = paths({ ...args, projects: '/srv/clones/' });
    assert.equal(p.projects, '/srv/clones');
    assert.equal(p.gitconfig, '/srv/st/gitconfig');
  });

  it('carries the socket and its dir', () => {
    const p = paths(args);
    assert.equal(p.socket, '/srv/sock/fleetd.sock');
    assert.equal(p.socketDir, '/srv/sock');
  });

  it('the production defaults land where DESIGN §11a says', () => {
    const a = parseArgs([], { home: '/home/fleet' });
    if ('error' in a) assert.fail(a.error);
    const p = paths(a);
    assert.equal(p.lock, '/home/fleet/.cache/fleet/fleetd.lock');
    assert.equal(p.db, '/home/fleet/.cache/fleet/fleetd.sqlite');
    assert.equal(p.esaState, '/home/fleet/.cache/fleet/esa');
    assert.equal(p.routerKey, '/home/fleet/.config/fleet/router.key');
    assert.equal(p.socketDir, '/home/fleet/run');
    assert.equal(p.gitconfig, '/home/fleet/.cache/fleet/gitconfig');
    assert.equal(p.projects, '/home/fleet/projects', 'G42: ~/projects without --state-dir');
    const s = parseArgs(['--state-dir', '/srv/st'], { home: '/home/fleet' });
    if ('error' in s) assert.fail(s.error);
    assert.equal(paths(s).projects, '/srv/st/projects', 'G42: <state-dir>/projects with --state-dir');
  });

  it('normalizes a trailing slash on the dirs', () => {
    const p = paths({ ...args, stateDir: '/srv/st/', configDir: '/srv/cfg/' });
    assert.equal(p.db, '/srv/st/fleetd.sqlite');
    assert.equal(p.routerKey, '/srv/cfg/router.key');
  });

  it('is pure: same input, same output; input not mutated; nothing touched on disk', () => {
    const root = tmpDir();
    const a = Object.freeze({
      stateDir: path.join(root, 'nope-state'),
      configDir: path.join(root, 'nope-config'),
      socket: path.join(root, 'nope-run', 'fleetd.sock'),
      dev: false,
    });
    const p1 = paths(a);
    const p2 = paths(a);
    assert.deepEqual(p1, p2);
    assert.deepEqual(fs.readdirSync(root), [], 'paths() created something on disk');
  });
});

// 7a (STEP-7-PLAN §2.1; G537): PathArgs.piDir → Paths.piInstall = path.resolve(piDir); absent, undefined.
describe('paths piInstall (7a, G537)', () => {
  it('resolves piDir when given', () => {
    assert.equal(paths({ ...args, piDir: '/opt/rel/pi/install/' }).piInstall, '/opt/rel/pi/install');
    assert.equal(paths({ ...args, piDir: 'rel/pi' }).piInstall, path.resolve('rel/pi'));
  });

  it('is undefined when absent, and nothing else moves', () => {
    const without = paths(args);
    assert.equal(without.piInstall, undefined);
    const { piInstall, ...rest } = paths({ ...args, piDir: '/opt/pi' });
    assert.equal(piInstall, '/opt/pi');
    assert.deepEqual(rest, Object.fromEntries(Object.entries(without).filter(([k]) => k !== 'piInstall')));
  });

  it('parseArgs → paths carries --pi-dir through', () => {
    const a = parseArgs(['--pi-dir', '/rel/pi/install'], { home: '/home/fleet' });
    if ('error' in a) assert.fail(a.error);
    assert.equal(paths(a).piInstall, '/rel/pi/install');
  });
});
