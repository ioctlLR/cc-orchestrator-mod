// 6b, end to end through the Bootstrapper: the real npm driver against a fake npm binary that records its
// argv, env and cwd (STEP-2-PLAN §3 6b "fake tool binaries that record argv and env"; DESIGN §4 Bootstrap
// "Policy comes from fleetd, never from the repo"; G146). The seam and the orchestration rules are pinned in
// index.test.ts; the driver's argv in npm.test.ts. Pinned here: each npm run sees fleetd's settings and not a
// planted .npmrc's or fleetd's own env (canaries); the fleet npm's dir is on PATH; a listed install script
// needs no ask and is rebuilt; an unlisted one is an ask before the fetch, rebuilt once approved, nothing
// fetched once denied.
//
// Until src/runners/bootstrap/index.ts exists this file fails to import.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rig, type Rig } from './rig.ts';

const CANARIES: Record<string, string> = { FLEET_BOOT_CANARY: 'leaked', npm_config_registry: 'https://evil.example.test/' };
const saved: Record<string, string | undefined> = {};
before(() => { for (const [k, v] of Object.entries(CANARIES)) { saved[k] = process.env[k]; process.env[k] = v; } });
after(() => { for (const k of Object.keys(CANARIES)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('bootstrap: the real npm driver against a fake npm that records argv and env', () => {
  const LOCK = { name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/esbuild': { version: '0.25.0', resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz', integrity: 'sha512-x', hasInstallScript: true } } };
  function fakeNpm(r: Rig): { bin: string; rec: string } {
    const bin = path.join(r.root, 'fleet-npm', 'bin', 'npm');
    const rec = path.join(r.root, 'npm-rec.jsonl');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, `#!/usr/bin/node
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(rec)}, JSON.stringify({ argv: a, env: process.env, cwd: process.cwd() }) + '\\n');
if (a.includes('--package-lock-only')) fs.writeFileSync('package-lock.json', ${JSON.stringify(JSON.stringify(LOCK))});
if (a.includes('ci')) fs.mkdirSync('node_modules/esbuild', { recursive: true });
`, { mode: 0o755 });
    return { bin, rec };
  }

  it('resolve, policy (esbuild listed), fetch, rebuild: each run sees fleetd\'s settings, not a planted .npmrc\'s', async () => {
    const r = rig({ merge: { build_scripts: ['esbuild'] } });
    const { bin, rec } = fakeNpm(r);
    r.tools.npm = bin;
    r.tools.node = '/usr/bin/node';
    const wt = r.worktree(r.card);
    fs.writeFileSync(path.join(wt, 'package.json'), '{"name":"app","version":"0.0.0","dependencies":{"esbuild":"^0.25.0"}}\n');
    fs.writeFileSync(path.join(wt, '.npmrc'), 'registry=https://evil.example.test/\nignore-scripts=false\n');
    const res = await r.boot({ ecosystems: undefined }).bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(r.asks.calls, [], 'a listed build script is no ask');
    const calls = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string>; cwd: string });
    assert.deepEqual(calls.map((c) => ['install', 'ci', 'rebuild'].find((s) => c.argv.includes(s))), ['install', 'ci', 'rebuild']);
    for (const c of calls) {
      assert.equal(c.cwd, fs.realpathSync(wt));
      for (const [k, v] of Object.entries(CANARIES)) assert.notEqual(c.env[k], v, `${k}: fleetd's own value`);
      const all = [...c.argv, ...Object.values(c.env)].join('\n');
      assert.doesNotMatch(all, /evil/);
      assert.match(all, /registry\.npmjs\.org/);
      assert.ok(c.env.PATH!.split(':').includes(path.dirname(bin)), 'the fleet npm\'s dir on PATH');
    }
    assert.ok(calls[2]!.argv.includes('esbuild'));
    const fetch = r.runner.runs.find((x) => x.spec.name === 'bootstrap-npm-fetch')!.spec;
    assert.deepEqual(fetch.allow, ['registry.npmjs.org:443']);
  });

  it('an unlisted install script, approved, is rebuilt', async () => {
    const r = rig();
    const { bin, rec } = fakeNpm(r);
    r.tools.npm = bin;
    fs.writeFileSync(path.join(r.worktree(r.card), 'package.json'), '{"name":"app"}\n');
    const res = await r.boot({ ecosystems: undefined }).bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(r.asks.calls[0]!.ask.input.packages, ['esbuild']);
    const calls = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[] });
    const rebuild = calls.find((c) => c.argv.includes('rebuild'));
    assert.ok(rebuild?.argv.includes('esbuild'), 'the approved package is rebuilt');
  });

  it('an unlisted install script is an ask before the fetch', async () => {
    const r = rig();
    const { bin, rec } = fakeNpm(r);
    r.tools.npm = bin;
    fs.writeFileSync(path.join(r.worktree(r.card), 'package.json'), '{"name":"app"}\n');
    r.asks.answer = 'denied';
    const res = await r.boot({ ecosystems: undefined }).bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.deepEqual(r.asks.calls[0]!.ask.input.packages, ['esbuild']);
    assert.equal(fs.readFileSync(rec, 'utf8').trim().split('\n').length, 1, 'only the resolve ran');
  });
});
