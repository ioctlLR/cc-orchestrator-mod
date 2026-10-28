// 6a, integration: ScriptRunner under the real /usr/bin/bwrap (STEP-2-PLAN §3 6a; DESIGN §6 Sandboxes
// "Script runs", §4 Bootstrap "Script runs change no tracked file" and "Egress", §11a; G131). The seam and
// the rules are pinned in test/runners/run.test.ts (a fake bwrap); this file checks the ones a fake cannot
// show hold in the real sandbox.
//
// Run by the orchestrator: `node --import tsx --test test/integration/runners.int.test.ts` from fleetd/. A
// local-model job cannot run it (no user namespaces in its own sandbox): every test skips with the reason
// when bwrap cannot run here (sandbox.int.test.ts's probe). No traffic leaves the host: the net case uses
// 3a's EgressProxy with `resolve` and `dial` injected, so the allowed host is a local echo server.
//
// Pinned here:
//   - The command sees exactly fleetd's env (the keys run.test.ts allows, plus the PWD bwrap's --chdir sets),
//     none of this process's; HOME (the real home) is an empty tmpfs; output lands in the report.
//   - The worktree is writable through the sandbox and a tracked change made there is named.
//   - The clone is bound read-only: git inside reads it through the worktree's `.git` file, `update-ref`
//     fails and no ref moves [§13 Sandbox; G131].
//   - A timeout leaves nothing alive: a process the command backgrounded (inside bwrap's pid namespace and
//     its own session, --new-session) is gone once run() resolves, found by a marker in its argv.
//   - A net run reaches an allowed host through the proxy, a refused host is in `refused`.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ScriptRunner, type RunSpec } from '../../src/runners/run.ts';
import { EgressProxy, type Refusal } from '../../src/egress/proxy.ts';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { TaskId } from '../../src/domain.ts';
import { realClock } from '../../src/util/clock.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { fleetClone, procs, sh, until } from '../helpers/git-repo.ts';

const BWRAP = '/usr/bin/bwrap';
const NODE = '/usr/bin/node';
const HOME = os.homedir();
const KEY = 'local/afward/scratch';
const ENV_OK = new Set(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'PWD']);

function bwrapSkip(): string | false {
  const r = spawnSync(BWRAP, ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  return r.status === 0 ? false : `bwrap cannot run here (${BWRAP} probe: ${r.error?.message ?? `exit ${r.status}`})`;
}
const SKIP = bwrapSkip();
if (SKIP) process.stdout.write(`SKIP runners: ${SKIP}\n`);
const NODE_SKIP: string | false = fs.existsSync(NODE) ? false : `${NODE} is absent`;

interface Fx { root: string; p: Paths; store: Store; clone: string; head: string; wt: GitWorktrees }
interface Spec { root: TaskId; task: TaskRow; rec: WorktreeRecord }

function fixture(): Fx {
  const root = fs.realpathSync(tmpDir('fleetd-runi-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  fs.mkdirSync(p.socketDir, { recursive: true });
  const cfg = loadHarnessConfig(root);
  const clone = path.join(p.projects, ...KEY.split('/'));
  const { head } = fleetClone(clone, path.join(root, 'src'), { files: { 'README.md': 'hello\n', 'b.txt': 'b\n', '.gitignore': 'node_modules/\n' } });
  const store = memoryStore();
  return { root, p, store, clone, head, wt: new GitWorktrees({ paths: p, store, config: () => cfg }) };
}

async function newSpec(fx: Fx): Promise<Spec> {
  const root = seedPipeline(fx.store, { template: 'spec', project: KEY });
  const node = seedTask(fx.store, root, { node: 'land', fn: 'act', state: 'running' });
  return { root, task: fx.store.tasks.get(node)!, rec: await fx.wt.ensureSpec(root) };
}

const runner = (fx: Fx, egress?: EgressProxy) => new ScriptRunner({ paths: fx.p, worktrees: fx.wt, home: HOME, bwrap: BWRAP, ...(egress ? { egress } : {}) });
const rs = (s: Spec, command: string[], o: Partial<RunSpec> = {}): RunSpec =>
  ({ task: s.task, root: s.root, name: 'test', line: 'script', cwd: s.rec.worktree, command, ...o });

describe('ScriptRunner under bwrap', { skip: SKIP, timeout: 60_000 }, () => {
  it("gives the command fleetd's env only, an empty HOME, and the report", async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    process.env.FLEET_RUN_CANARY = 'leaked';
    after(() => { delete process.env.FLEET_RUN_CANARY; });
    const r = await runner(fx).run(rs(s, ['/usr/bin/env'], { env: { FOO: 'bar' } }));
    assert.equal(r.ok, true, r.reason);
    const out = fs.readFileSync(r.report, 'utf8');
    const keys = out.split('\n').filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map((l) => l.slice(0, l.indexOf('=')));
    for (const k of keys) assert.ok(ENV_OK.has(k) || k === 'FOO', `unexpected env key ${k} inside`);
    for (const k of ['PATH', 'HOME', 'FOO']) assert.ok(keys.includes(k), `${k} is set inside`);
    assert.doesNotMatch(out, /FLEET_RUN_CANARY/);
    assert.match(out, new RegExp(`^HOME=${HOME}$`, 'm'));
    // With os.tmpdir() under HOME the fixture's binds make mount points there (sandbox.int.test.ts).
    const within = (p: string, d: string) => p === d || p.startsWith(d + path.sep);
    if (!within(os.tmpdir(), HOME)) {
      const ls = await runner(fx).run(rs(s, ['/bin/ls', '-A', HOME], { name: 'home' }));
      assert.equal(ls.ok, true, ls.reason);
      assert.equal(fs.readFileSync(ls.report, 'utf8').trim(), '', 'the real home is an empty tmpfs');
    }
  });

  it('writes through the worktree bind, and names a tracked change made inside', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const r = await runner(fx).run(rs(s, ['/bin/sh', '-c', 'echo x >> b.txt; mkdir -p node_modules && echo y > node_modules/z']));
    assert.equal(r.ok, false);
    assert.deepEqual(r.trackedChanges, ['b.txt']);
    assert.equal(fs.readFileSync(path.join(s.rec.worktree, 'b.txt'), 'utf8'), 'b\nx\n');
  });

  it('binds the clone read-only: git reads it, update-ref fails, no ref moves', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const refs = sh(fx.clone, ['for-each-ref']);
    const r = await runner(fx).run(rs(s, ['/bin/sh', '-c', 'git log -1 --format=head=%H; git update-ref refs/heads/evil HEAD; echo "update-ref=$?"']));
    const out = fs.readFileSync(r.report, 'utf8');
    assert.match(out, new RegExp(`^head=${fx.head}$`, 'm'), 'git inside reads the clone through the .git file');
    assert.doesNotMatch(out, /^update-ref=0$/m);
    assert.equal(sh(fx.clone, ['for-each-ref']), refs, 'no ref moved');
    assert.equal(r.ok, true, r.reason);
  });

  it('a timeout leaves nothing of the run alive', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const mark = `fleet-6a-${process.pid}-${Date.now()}`;
    const alive = () => procs().filter((p) => p.cmd.includes(mark));
    const loop = `/bin/sh -c 'while :; do sleep 1; done' ${mark}`; // the marker is the loop's $0, in its argv
    const r = await runner(fx).run(rs(s, ['/bin/sh', '-c', `${loop} & ${loop}; wait`], { timeoutMs: 1500 }));
    assert.equal(r.ok, false);
    assert.equal(r.code, -1);
    assert.match(r.reason ?? '', /timed out/i);
    assert.ok(await until(() => alive().length === 0, 5000), `still alive: ${JSON.stringify(alive())}`);
  });
});

describe('a net run under bwrap, through the forwarder and the proxy', { skip: SKIP || NODE_SKIP, timeout: 60_000 }, () => {
  it('reaches the allowed host; the refused one is in `refused`', async () => {
    const fx = fixture();
    const s = await newSpec(fx);
    const up = net.createServer((c) => c.pipe(c));
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    after(() => new Promise<void>((r) => up.close(() => r())));
    const upPort = (up.address() as net.AddressInfo).port;
    const runDir = fs.mkdtempSync('/tmp/fleet-runi-'); // short: sun_path
    after(() => removeTree(runDir));
    const logs: Refusal[] = [];
    const proxy = new EgressProxy({
      runDir, clock: realClock, log: (l) => logs.push(l),
      resolve: async (h) => {
        if (h === 'files.example.test') return ['93.184.216.34'];
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${h}`), { code: 'ENOTFOUND' });
      },
      dial: () => net.connect(upPort, '127.0.0.1'),
    });
    const client = `
const net = require('node:net'); const u = new URL(process.env.HTTPS_PROXY);
const via = (t) => new Promise((res) => { const s = net.connect(Number(u.port), u.hostname); let b = '';
  const k = setTimeout(() => { s.destroy(); res('timeout'); }, 5000);
  s.on('error', (e) => { clearTimeout(k); res(e.code); });
  s.on('connect', () => s.write('CONNECT ' + t + ' HTTP/1.1\\r\\nHost: ' + t + '\\r\\n\\r\\n'));
  s.on('data', (d) => { b += d; const i = b.indexOf('\\r\\n\\r\\n'); if (i < 0) return;
    const st = b.slice(9, 12); if (st !== '200') { clearTimeout(k); s.destroy(); return res(st); }
    if (b.length === i + 4) return s.write('ping-6a'); if (b.endsWith('ping-6a')) { clearTimeout(k); s.destroy(); res('200 ' + b.slice(i + 4)); } }); });
(async () => console.log('allowed=' + await via('files.example.test:443') + '\\nrefused=' + await via('evil.example.test:443')))();`;
    const r = await runner(fx, proxy).run(rs(s, [NODE, '-e', client], { line: 'net', allow: ['files.example.test:443'], name: 'fetch' }));
    assert.equal(r.ok, true, r.reason);
    const out = fs.readFileSync(r.report, 'utf8');
    assert.match(out, /^allowed=200 ping-6a$/m, 'tunnelled and echoed');
    assert.match(out, /^refused=403$/m);
    assert.ok(r.refused?.includes('evil.example.test:443'), `refused: ${JSON.stringify(r.refused)}`);
    assert.ok(logs.some((l) => l.host === 'evil.example.test'));
  });
});
