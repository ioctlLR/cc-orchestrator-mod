// Item 1b: the Lifecycle registry and the daemon's startup and shutdown
// (STEP-1-PLAN §1 "Startup order", "Shutdown"; DESIGN §2b Service, §8, §11a).
//
// Seam: src/daemon/lifecycle.ts exports class Lifecycle with
//   register({ name, start, stop })   start/stop may return void or a Promise
//   start(): Promise<void>            runs every start in registration order, one at a time;
//                                     if one throws, stops the ones already started (reverse
//                                     order) and rejects with that error
//   stop(): Promise<void>             runs the started components' stops in reverse order, each
//                                     once even if stop() is called again; a throwing stop does
//                                     not skip the rest, and stop() then rejects
//
// Process tests spawn `node --import tsx src/main.ts --state-dir --config-dir --socket` under
// tmp dirs (never the defaults), with an empty config dir: items 2+ are not wired yet.
// Readiness: the daemon has logged its last startup step, a JSON line on stderr with
// msg "listening" (util/log.ts's form: { ts, level, msg, ...fields }), and the socket accepts a
// connection. Test hook for the env scrub: with --dev, after
// deleting ESA_ROUTER_API_KEY, the daemon writes one line `env-keys: <names>` (process.env's
// keys, sorted, comma-separated, no spaces) to stdout or stderr, e.g. as a log msg; without
// --dev it writes no such line.

import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Lifecycle } from '../../src/daemon/lifecycle.ts';
import { tmpDir } from '../helpers/tmp.ts';
import {
  startDaemon, waitForSocket, waitExit, killAll, canConnect, makeStaleSocket, mode, pollUntil,
  daemonDirs, EXIT_LOCK_HELD, type DaemonDirs,
} from './fixtures/proc.ts';

afterEach(killAll);
after(killAll);

function dirs(): DaemonDirs {
  const d = daemonDirs(tmpDir());
  assert.ok(d.socket.length < 100, `socket path too long for a Unix socket: ${d.socket}`);
  return d;
}

describe('Lifecycle registry', () => {
  it('starts in registration order, one at a time, and stops in reverse', async () => {
    const log: string[] = [];
    const lc = new Lifecycle();
    for (const name of ['a', 'b', 'c']) {
      lc.register({
        name,
        start: async () => {
          log.push(`start ${name}>`);
          await new Promise((r) => setTimeout(r, 5));
          log.push(`start ${name}<`);
        },
        stop: () => { log.push(`stop ${name}`); },
      });
    }
    await lc.start();
    await lc.stop();
    assert.deepEqual(log, [
      'start a>', 'start a<', 'start b>', 'start b<', 'start c>', 'start c<',
      'stop c', 'stop b', 'stop a',
    ]);
  });

  it('a failing start stops what already started, in reverse, and rejects with that error', async () => {
    const log: string[] = [];
    const lc = new Lifecycle();
    const boom = new Error('boom');
    lc.register({ name: 'a', start: () => { log.push('start a'); }, stop: () => { log.push('stop a'); } });
    lc.register({ name: 'b', start: () => { log.push('start b'); }, stop: () => { log.push('stop b'); } });
    lc.register({ name: 'c', start: () => { throw boom; }, stop: () => { log.push('stop c'); } });
    lc.register({ name: 'd', start: () => { log.push('start d'); }, stop: () => { log.push('stop d'); } });
    await assert.rejects(lc.start(), (e) => e === boom);
    assert.deepEqual(log, ['start a', 'start b', 'stop b', 'stop a']);
  });

  it('stop() twice (SIGTERM then SIGINT) stops each component once', async () => {
    let stops = 0;
    const lc = new Lifecycle();
    lc.register({ name: 'a', start: () => {}, stop: () => { stops++; } });
    await lc.start();
    await Promise.all([lc.stop(), lc.stop()]);
    await lc.stop();
    assert.equal(stops, 1);
  });

  it('a throwing stop does not skip the others, and stop() rejects', async () => {
    const log: string[] = [];
    const lc = new Lifecycle();
    lc.register({ name: 'a', start: () => {}, stop: () => { log.push('stop a'); } });
    lc.register({ name: 'b', start: () => {}, stop: () => { throw new Error('b failed'); } });
    lc.register({ name: 'c', start: () => {}, stop: () => { log.push('stop c'); } });
    await lc.start();
    await assert.rejects(lc.stop());
    assert.deepEqual(log, ['stop c', 'stop a']);
  });
});

describe('fleetd main: startup and shutdown', () => {
  it('starts with an empty config dir, creates the state dir 0750, and listens', { timeout: 10_000 }, async () => {
    const d = dirs();
    const p = startDaemon(d);
    await waitForSocket(p, d.socket);
    assert.equal(mode(d.state), 0o750);
    assert.ok(fs.existsSync(path.join(d.state, 'fleetd.lock')), 'daemon lock file exists');
  });

  for (const umask of ['022', '077', '000']) {
    it(`socket dir is 0750 and socket 0660 after listen (umask ${umask})`, { timeout: 10_000 }, async () => {
      const d = dirs();
      const p = startDaemon(d, { umask });
      await waitForSocket(p, d.socket);
      assert.ok(fs.statSync(d.socket).isSocket());
      assert.equal(mode(path.dirname(d.socket)).toString(8), '750');
      assert.equal(mode(d.socket).toString(8), '660');
      assert.equal(mode(d.state).toString(8), '750');
    });
  }

  it('a pre-existing socket dir keeps its mode (0700 stays 0700): only dirs fleetd creates are chmodded', { timeout: 10_000 }, async () => {
    const d = dirs();
    fs.mkdirSync(path.dirname(d.socket), { mode: 0o700 });
    fs.chmodSync(path.dirname(d.socket), 0o700);
    const p = startDaemon(d);
    await waitForSocket(p, d.socket);
    assert.equal(mode(path.dirname(d.socket)).toString(8), '700');
    assert.equal(mode(d.socket).toString(8), '660');
  });

  it('every socket-dir level fleetd creates is 0750 (umask 077)', { timeout: 10_000 }, async () => {
    const d = dirs();
    const root = path.dirname(path.dirname(d.socket));
    const socket = path.join(root, 'run', 'a', 'fleetd.sock');
    const p = startDaemon({ ...d, socket }, { umask: '077' });
    await waitForSocket(p, socket);
    assert.equal(mode(path.join(root, 'run')).toString(8), '750');
    assert.equal(mode(path.join(root, 'run', 'a')).toString(8), '750');
    assert.equal(mode(root).toString(8), '700', 'the existing tmp root was not touched');
  });

  it('a second start with a live daemon exits 75 and leaves the first socket in place and answering (lock before unlink)', { timeout: 10_000 }, async () => {
    const d = dirs();
    const first = startDaemon(d);
    await waitForSocket(first, d.socket);
    const ino = fs.statSync(d.socket).ino;

    const second = startDaemon(d);
    const e = await waitExit(second);
    assert.equal(e.code, EXIT_LOCK_HELD, `stdout:\n${second.stdout()}\nstderr:\n${second.stderr()}`);
    assert.ok(
      second.stderr().includes(`fleetd already running (lock ${path.join(d.state, 'fleetd.lock')})`),
      `stderr:\n${second.stderr()}`,
    );

    assert.ok(fs.existsSync(d.socket), 'the live daemon\'s socket was removed');
    assert.equal(fs.statSync(d.socket).ino, ino, 'the live daemon\'s socket was replaced');
    assert.equal(await canConnect(d.socket), true, 'the live daemon no longer answers');
    assert.equal(first.child.exitCode, null, 'first daemon still running');
  });

  it('a stale socket file with no daemon behind it is replaced', { timeout: 10_000 }, async () => {
    const d = dirs();
    await makeStaleSocket(d.socket);
    assert.ok(fs.statSync(d.socket).isSocket());
    assert.equal(await canConnect(d.socket), false, 'stale socket must not answer');
    const ino = fs.statSync(d.socket).ino;

    const p = startDaemon(d);
    await waitForSocket(p, d.socket);
    assert.notEqual(fs.statSync(d.socket).ino, ino);
    assert.equal(mode(d.socket).toString(8), '660');
  });

  it('after a daemon is SIGKILLed, a new start takes the lock and replaces its socket', { timeout: 10_000 }, async () => {
    const d = dirs();
    const first = startDaemon(d);
    await waitForSocket(first, d.socket);
    first.child.kill('SIGKILL');
    await waitExit(first);
    assert.ok(fs.existsSync(d.socket), 'a killed daemon leaves its socket behind');

    const second = startDaemon(d);
    await waitForSocket(second, d.socket);
  });

  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    it(`${sig} removes the socket and exits 0; the lock is then free`, { timeout: 20_000 }, async () => {
      const d = dirs();
      const p = startDaemon(d);
      await waitForSocket(p, d.socket);
      p.child.kill(sig);
      const e = await waitExit(p);
      assert.deepEqual(e, { code: 0, signal: null }, `stderr:\n${p.stderr()}`);
      assert.equal(fs.existsSync(d.socket), false, 'socket still present after shutdown');

      const again = startDaemon(d);
      await waitForSocket(again, d.socket);
    });
  }

  it('ESA_ROUTER_API_KEY set in the parent environment is absent from process.env after startup', { timeout: 10_000 }, async () => {
    const d = dirs();
    const p = startDaemon(d, {
      extra: ['--dev'],
      env: { ESA_ROUTER_API_KEY: 'sk-test-not-a-real-key', FLEET_TEST_MARKER: '1' },
    });
    await waitForSocket(p, d.socket);
    const line = await pollUntil(p, 'an "env-keys:" line with --dev', () =>
      /env-keys: ([^\s"]*)/.exec(p.stdout() + '\n' + p.stderr())?.[1]);
    const keys = line.split(',');
    assert.ok(keys.includes('FLEET_TEST_MARKER'), `control var missing, so the line is not process.env: ${line}`);
    assert.ok(!keys.includes('ESA_ROUTER_API_KEY'), `ESA_ROUTER_API_KEY still in process.env: ${line}`);
    assert.ok(!(p.stdout() + p.stderr()).includes('sk-test-not-a-real-key'), 'the key value was logged');
  });

  it('without --dev there is no "env-keys:" line, and the key value is never printed', { timeout: 20_000 }, async () => {
    const d = dirs();
    const p = startDaemon(d, { env: { ESA_ROUTER_API_KEY: 'sk-test-not-a-real-key', FLEET_TEST_MARKER: '1' } });
    await waitForSocket(p, d.socket);
    p.child.kill('SIGTERM');
    const e = await waitExit(p);
    assert.deepEqual(e, { code: 0, signal: null }, `stderr:\n${p.stderr()}`);
    const out = p.stdout() + '\n' + p.stderr();
    assert.doesNotMatch(out, /env-keys:/, 'the env-keys hook is --dev only');
    assert.ok(!out.includes('sk-test-not-a-real-key'), 'the key value was printed');
  });
});
