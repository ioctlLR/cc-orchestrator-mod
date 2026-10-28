// 2a rework: how `git-remote-fleet` finds fleetd's socket (2a-rework-seams.md "Helper"; DESIGN §2b
// "Git through fleetd"). Moved here from test/git/stream.test.ts, which covers the transfers and
// refusals; this file runs real git with the real shim (`fleetd/bin/git-remote-fleet`) against an
// in-process SocketServer wired as stream.test.ts wires it (the real `project_add` call, the
// `gitStream` deps field), with a fake `getent` on PATH as in test/cli/project-add.test.ts.
//
// Rules pinned here (the seams state them; the docs leave the wording open):
//   - FLEET_SOCKET when set; else `<fleet user's home>/run/fleetd.sock`, the home from `getent passwd
//     fleet`.
//   - no FLEET_SOCKET and no fleet user: exit 128 (git passes it on) with `fatal: fleet: ` and a
//     message naming the fleet user or FLEET_SOCKET; fleetd sees no connection.
//   - an unreachable socket: `fatal: fleet: cannot reach fleetd at <path>: <code>`, exit 128.
//
// Until src/socket/handlers/project-add.ts and the server's git_stream route exist this file fails.

import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SocketServer } from '../../src/socket/server.ts';
import { projectAddCall } from '../../src/socket/handlers/project-add.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths } from '../../src/daemon/paths.ts';
import type { PeerCred } from '../../src/socket/protocol.ts';
import { realClock } from '../../src/util/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore } from '../helpers/store.ts';
import { FLEET_UID, PEERS, call, loadHarnessConfig, staticSource } from '../helpers/socket-client.ts';
import { scaf, sh, gitAsync, assertGitThroughFleetd, helperEnv, hooksDir } from '../helpers/git-repo.ts';

before(() => { assertGitThroughFleetd(); });

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

interface World { root: string; checkout: string; head: string; conns: number }

/** fleetd listening at `socketAt(root)`, project local/o/widget seeded with main, a checkout whose remote fleet is fleet::local/o/widget. */
async function world(socketAt: (root: string) => string = (root) => path.join(root, 'run', 'fleetd.sock')): Promise<World> {
  const root = tmpDir('fleetd-helper-');
  const cfg = loadHarnessConfig(root);
  const configDir = path.join(root, 'config');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const socket = socketAt(root);
  const p = paths({ stateDir: state, configDir, socket, projects: path.join(state, 'projects') });
  await ensureGitconfig(p);
  const store = memoryStore(realClock);
  const w: World = { root, checkout: '', head: '', conns: 0 };
  const deps = {
    store, config: staticSource(cfg), clock: realClock, fleetUid: FLEET_UID, dev: false,
    peerCred: (): PeerCred => { w.conns++; return PEERS.owner; },
    calls: [projectAddCall({ paths: p, configDir, config: () => cfg })],
    gitStream: { paths: p, hooksDir: hooksDir() },
  };
  const server = new SocketServer(deps);
  await server.listen(socket);
  closers.push(async () => { await server.close().catch(() => undefined); store.close(); });
  const co = scaf(path.join(root, 'src', 'widget'));
  const r = await call(socket, 'project_add', { source: 'local', org: 'o', repo: 'widget', account: 'owner', checkout: co.dir, object_format: 'sha1', branch: 'main' });
  assert.equal(r.status, 200, `project_add: ${r.text}`);
  sh(co.dir, ['push', '-q', path.join(p.projects, 'local', 'o', 'widget'), 'main']); // seeded by path, off the server's path
  sh(co.dir, ['remote', 'add', 'fleet', 'fleet::local/o/widget']);
  w.checkout = co.dir;
  w.head = co.head;
  return w;
}

/** A fake `getent` in `<root>/bin` that logs its args and knows `fleet` (home `home`) or no one (exit 2, as getent does). */
function fakeGetent(root: string, home?: string): { bin: string; calls: () => string[] } {
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'getent-calls');
  fs.mkdirSync(bin, { recursive: true });
  const q = (x: string) => `'${x.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(bin, 'getent'), ['#!/bin/sh', `echo "$*" >> ${q(log)}`,
    home ? `if [ "$1" = passwd ] && [ "$2" = fleet ] && [ $# -eq 2 ]; then echo ${q(`fleet:x:9999:9999:fleet:${home}:/bin/sh`)}; exit 0; fi` : '',
    'exit 2', ''].join('\n'), { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

/** The helper's env with no FLEET_SOCKET and the fake getent first on PATH. */
const noSocketEnv = (bin: string): NodeJS.ProcessEnv => helperEnv(undefined, { PATH: `${bin}:${helperEnv(undefined).PATH}` });

describe("git-remote-fleet finds fleetd's socket", { timeout: 120_000 }, () => {
  it("no FLEET_SOCKET: the fleet user's <home>/run/fleetd.sock, found with getent passwd fleet", async () => {
    const w = await world((root) => path.join(root, 'fleet-home', 'run', 'fleetd.sock'));
    const ge = fakeGetent(w.root, path.join(w.root, 'fleet-home'));
    const r = await gitAsync(w.checkout, ['ls-remote', 'fleet'], noSocketEnv(ge.bin));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^${w.head}\\trefs/heads/main$`, 'm'));
    assert.ok(ge.calls().includes('passwd fleet'), `getent calls: ${ge.calls().join(' | ')}`);
  });

  it('no FLEET_SOCKET and no fleet user: exit 128 with a message', async () => {
    const w = await world();
    const ge = fakeGetent(w.root);
    const before = w.conns;
    const r = await gitAsync(w.checkout, ['ls-remote', 'fleet'], noSocketEnv(ge.bin));
    assert.equal(r.status, 128, r.stderr);
    assert.match(r.stderr, /^fatal: fleet: .*(fleet user|FLEET_SOCKET)/im);
    assert.ok(ge.calls().includes('passwd fleet'), `getent calls: ${ge.calls().join(' | ')}`);
    assert.equal(w.conns, before, 'the helper reached fleetd anyway');
  });

  it('an unreachable socket: fatal: fleet: cannot reach fleetd at <path>: <code>, exit 128', async () => {
    const w = await world();
    const nope = path.join(w.root, 'nope.sock');
    const r = await gitAsync(w.checkout, ['ls-remote', 'fleet'], helperEnv(nope));
    assert.equal(r.status, 128, r.stderr);
    assert.ok(r.stderr.includes(`fatal: fleet: cannot reach fleetd at ${nope}: ENOENT`), r.stderr);
  });
});
