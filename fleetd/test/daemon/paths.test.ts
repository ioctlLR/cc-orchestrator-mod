// Item 1b: derived paths (STEP-1-PLAN §1 "Derived paths", DESIGN §11a, §8).
//
// Seam: paths(args) in src/daemon/paths.ts, pure. Paths has stateDir, configDir, socket,
// socketDir (dirname of socket), db, lock, esaState, tasks, worktrees, workers, chats,
// parcels, pkg, routerKey.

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
