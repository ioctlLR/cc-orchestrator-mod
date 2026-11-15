// `fleet pause | resume | stop | gc` (2026-11-15; the owner had no way to pause the fleet, BUILD-STATUS 2026-11-10 21:17):
// each sends its call with no attachment, the peer's uid deciding (handlers' rules: test/socket/scheduler-calls.test.ts,
// handlers-step2.test.ts gc). Here: the real CLI against a real SocketServer with a fake scheduler and cleanup.
//   O1 each prints a line from the answer and exits 0; the call reached the scheduler or cleanup.
//   O2 a refused call (a non-engineer peer) exits 1 with fleetd's message on stderr; nothing called.
//   O3 an extra argument is usage (exit 2), no call made.

import { describe, it, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

import { SocketServer } from '../../src/socket/server.ts';
import { pauseCall } from '../../src/socket/handlers/pause.ts';
import { resumeCall } from '../../src/socket/handlers/resume.ts';
import { stopCall } from '../../src/socket/handlers/stop.ts';
import { gcCall } from '../../src/socket/handlers/gc.ts';
import type { PeerCred } from '../../src/socket/protocol.ts';
import { realClock } from '../../src/util/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore } from '../helpers/store.ts';
import { FLEET_UID, PEERS, loadHarnessConfig, staticSource } from '../helpers/socket-client.ts';

const FLEET = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'fleet.ts');
const TSX = import.meta.resolve('tsx');

const children = new Set<ChildProcess>();
const servers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of servers.splice(0)) await close(); });
after(() => { for (const c of children) c.kill('SIGKILL'); });

async function setup(peer: PeerCred) {
  const root = tmpDir();
  const cfg = loadHarnessConfig(root);
  const calls: string[] = [];
  let st: 'running' | 'paused' | 'stopped' = 'running';
  const scheduler = {
    pause: () => { calls.push('pause'); if (st !== 'stopped') st = 'paused'; },
    resume: () => { calls.push('resume'); st = 'running'; },
    stop: () => { calls.push('stop'); st = 'stopped'; return 2; },
    state: () => st,
  };
  const cleanup = {
    retention: async () => { calls.push('retention'); return ['a', 'b']; },
    stale: async () => { calls.push('stale'); return { marked: [1], cancelled: [] }; },
    startup: async () => undefined,
    pruneIncoming: async () => { calls.push('pruneIncoming'); return ['q']; },
  };
  const store = memoryStore(realClock);
  const config = () => cfg;
  const server = new SocketServer({
    store, config: staticSource(cfg), clock: realClock, fleetUid: FLEET_UID, dev: false, peerCred: () => peer,
    calls: [pauseCall({ config, scheduler }), resumeCall({ config, scheduler }), stopCall({ config, scheduler }),
      gcCall({ store, config, cleanup } as never)],
  });
  const socket = path.join(root, 'fleetd.sock');
  await server.listen(socket);
  servers.push(async () => { await server.close().catch(() => undefined); store.close(); });
  return { socket, calls };
}

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', TSX, FLEET, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d) => (stdout += d));
  child.stderr!.on('data', (d) => (stderr += d));
  return new Promise((resolve) => child.on('close', (code) => { children.delete(child); resolve({ code, stdout, stderr }); }));
}

describe('fleet pause | resume | stop | gc', { timeout: 120_000 }, () => {
  it('O1 each prints the answer and exits 0', async () => {
    const { socket, calls } = await setup(PEERS.owner);
    const p = await run(['pause', '--socket', socket]);
    assert.equal(p.code, 0, p.stderr);
    assert.match(p.stdout, /fleet paused: no new launches.*fleetd restart/);
    const s = await run(['stop', '--socket', socket]);
    assert.match(s.stdout, /fleet stopped: .*stopping 2 local job.*until fleet resume \(a fleetd restart, fleet deploy too, keeps it\)/);
    assert.match((await run(['pause', '--socket', socket])).stdout, /fleet is stopped; pause changes nothing/);
    assert.match((await run(['resume', '--socket', socket])).stdout, /^fleet running$/m);
    const g = await run(['gc', `--socket=${socket}`]);
    assert.equal(g.code, 0, g.stderr);
    assert.equal(g.stdout, 'gc: 2 artifact dir(s) past retention removed; 1 pipeline(s) marked stale, 0 cancelled; 1 push quarantine dir(s) pruned\n');
    assert.deepEqual(calls, ['pause', 'stop', 'pause', 'resume', 'retention', 'stale', 'pruneIncoming']);
  });

  it("O2 the second account's uid is refused: exit 1, fleetd's message, nothing called", async () => {
    const { socket, calls } = await setup(PEERS.second);
    const r = await run(['pause', '--socket', socket]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /engineer/);
    assert.deepEqual(calls, []);
  });

  it('O3 an extra argument is usage, no call', async () => {
    const { socket, calls } = await setup(PEERS.owner);
    const r = await run(['stop', 'now', '--socket', socket]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /unknown argument now/);
    assert.deepEqual(calls, []);
  });
});
