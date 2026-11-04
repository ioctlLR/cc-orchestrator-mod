// Sub-item 4a, integration: the secret route under real bwrap (STEP-2-PLAN §3 "4a", §2.8; DESIGN §11a, the token
// paragraph; SPIKE §14 item 4, the host-side scan). The argv and payload rules are pinned in
// test/sandbox/bwrap-secret.test.ts; this file checks that under /usr/bin/bwrap the secret reaches the command's
// environment and no host-visible command line, nor bwrap's own environ.
//
// Run by the orchestrator: `PATH=/usr/bin:$PATH node --import tsx --test test/integration/sandbox-secret.int.test.ts`
// from fleetd/. Every test skips with the reason when bwrap cannot run here (the probe sandbox.int.test.ts uses).
// No traffic leaves the host: the proxy socket is a bare local listener (the forwarder connects only on demand).
//
// Pinned here:
//   - `sh -c 'printf %s "$SECRET_X" > out; ls /proc/$$/fd > fds; cat /proc/self/cmdline; exec sleep 60'` inside
//     netLineSecret, spawned by spawnSandboxed: `out` holds the value exactly; the command's own cmdline (printed)
//     does not; the payload fd (3) is not open in the command.
//   - While it sleeps: a scan of every readable /proc/*/cmdline on the host finds the value in none, and
//     /proc/<bwrap pid>/environ (the spawned child's) does not hold it either.
//   - `secrets: {}` (an empty payload) runs the same command: bwrap reads EOF and goes on; SECRET_X is unset.
// The secret is a fake made at run time; it is in no argv and not in this process's environment.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { netLineSecret } from '../../src/sandbox/bwrap.ts';
import { spawnSandboxed } from '../../src/sandbox/spawn.ts';
import { removeTree } from '../helpers/tmp.ts';

const BWRAP = '/usr/bin/bwrap';
const NODE = '/usr/bin/node';
const HOME = os.homedir();

function bwrapSkip(): string | false {
  const r = spawnSync(BWRAP, ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  if (r.status !== 0) return `bwrap cannot run here (${BWRAP} probe: ${r.error?.message ?? `exit ${r.status}`})`;
  if (!fs.existsSync(NODE)) return `${NODE} is absent (the forwarder needs a node outside HOME)`;
  return false;
}
const SKIP = bwrapSkip();
if (SKIP) process.stdout.write(`SKIP sandbox-secret: ${SKIP}\n`);

/** Built from pieces so the whole value is in no source text, argv or env of this process. */
const SECRET = ['sk-ant-oat01-FAKE', 'test-token', process.pid.toString(36), Date.now().toString(36)].join('-');

/** Every /proc/<pid>/<file> this user can read, as [pid, bytes]; vanished or forbidden ones are skipped. */
function procFiles(file: 'cmdline' | 'environ'): [string, Buffer][] {
  const out: [string, Buffer][] = [];
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      out.push([pid, fs.readFileSync(`/proc/${pid}/${file}`)]);
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

async function until(p: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (p()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return p();
}

const CMD = 'printf %s "$SECRET_X" > out; ls /proc/$$/fd > fds; cat /proc/self/cmdline; exec sleep 60';

/** Runs CMD in netLineSecret under spawnSandboxed until it sleeps; returns what it wrote and the live child. */
async function started(secrets: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fleetd-sbs-'));
  after(() => removeTree(root));
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt);
  const sock = path.join(root, 'egress.sock');
  const srv = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => srv.listen(sock, r));
  after(() => new Promise<void>((r) => srv.close(() => r())));

  const { argv, payload } = netLineSecret({
    cwd: wt, ro: [], rw: [wt], homeBinds: [], masked: [], home: HOME, node: NODE,
    env: { PATH: '/usr/bin:/bin', HOME, LANG: 'C.UTF-8', TERM: 'dumb' },
    command: ['/bin/sh', '-c', CMD], proxySocket: sock, port: 47614, secrets,
  }, 3);
  const child = spawnSandboxed(argv, payload, { cwd: wt, stdio: 'pipe' });
  after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const io = { stdout: '', stderr: '' };
  child.stdout!.setEncoding('utf8').on('data', (d: string) => { io.stdout += d; });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => { io.stderr += d; });
  const errors: Error[] = [];
  child.on('error', (e) => errors.push(e));
  assert.ok(child.pid, 'bwrap started');

  const out = path.join(wt, 'out');
  const fdsFile = path.join(wt, 'fds');
  const ran = await until(() => fs.existsSync(out) && fs.existsSync(fdsFile) && io.stdout.includes('/proc/self/cmdline'), 15_000);
  assert.ok(ran, `the command did not run: stderr ${JSON.stringify(io.stderr)}, errors ${errors.map((e) => e.message).join('; ')}`);
  const fds = fs.readFileSync(fdsFile, 'utf8').split(/\s+/).filter(Boolean);
  return { argv, child, io, errors, out: fs.readFileSync(out, 'utf8'), fds };
}

async function stop(child: ReturnType<typeof spawnSandboxed>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill('SIGTERM');
  await gone;
}

describe('netLineSecret + spawnSandboxed under bwrap', { skip: SKIP }, () => {
  it('the command sees the secret; no host cmdline and not bwrap\'s environ holds it', async () => {
    const r = await started({ SECRET_X: SECRET });
    assert.ok(!r.argv.join('\0').includes(SECRET), 'the value is on argv');
    assert.equal(r.out, SECRET, 'the command\'s env had the secret');
    assert.ok(!r.io.stdout.includes(SECRET), 'the command\'s own cmdline holds the secret');
    assert.ok(!r.fds.includes('3'), `the payload fd reached the command: fds ${r.fds.join(' ')}`);

    // The host-side scan, while the command sleeps.
    const needle = Buffer.from(SECRET);
    const cmdlines = procFiles('cmdline');
    assert.ok(cmdlines.length > 20, `scanned only ${cmdlines.length} cmdlines`);
    const hits = cmdlines.filter(([, b]) => b.includes(needle)).map(([pid]) => pid);
    assert.deepEqual(hits, [], `the secret is in /proc/{${hits.join(',')}}/cmdline`);
    const bwrapEnv = fs.readFileSync(`/proc/${r.child.pid}/environ`);
    assert.ok(!bwrapEnv.includes(needle), 'bwrap\'s own environ holds the secret');
    assert.equal(bwrapEnv.length, 0, 'bwrap\'s environ is empty (spawned with env {})');
    assert.deepEqual(r.errors, []);
    await stop(r.child);
  });

  it('runs with no secrets (an empty payload): bwrap reads EOF and goes on', async () => {
    const r = await started({});
    assert.equal(r.out, '', 'SECRET_X is unset');
    assert.ok(!r.fds.includes('3'), `the payload fd reached the command: fds ${r.fds.join(' ')}`);
    assert.deepEqual(r.errors, []);
    await stop(r.child);
  });
});
