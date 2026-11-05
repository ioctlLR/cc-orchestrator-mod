// 7d, integration: this repo's HEAD staged, installed and started as a release (STEP-7-PLAN §1 "A release", "The seam
// between the two users"; §2.2; §3 7d integration bullet; G531, G533, G538; 7b's G538 guard; DESIGN §2b Deploy, §16
// step 7). Run by the orchestrator: `PATH=/usr/bin:$PATH node --import tsx --test test/integration/deploy.int.test.ts`
// from fleetd/. It takes a minute or so (a real tsc build, a real node-gyp build, npm ls on the real tree).
//
// What is real: stageRelease (7c) on this checkout with allowDirty (so HEAD is staged, whatever the tree), the
// emitted dist/, the addon rebuilt for /usr/bin/node, the production node_modules with the vendored ESA, the shims;
// installRelease (7d) into a temp home; the release's fleetd started from cwd / under an environment of only PATH and
// HOME. What is fake: `claude` (a /usr/bin/node script printing MEASURED_CLAUDE_VERSION and passing `plugin
// validate`; the real 323 MiB ELF only with FLEET_DEPLOY_REAL_CLAUDE=1), pi (a script printing config.pi_version),
// fd (and rg) when the host has none, and the owner's config dir the stage scans (a temp dir with fake secrets, so
// the owner's ~/.config/fleet is never read). The router: endpoints.json's base_url is a loopback port nothing
// listens on, so nothing reaches llama-router or the GPU. No sudo, no `fleet` user, no systemctl, no /var/tmp, no
// network.
//
// Seam: 7c's stageRelease, 7d's installRelease (test/deploy/install.test.ts's header), 7a's shims, 7b's exit 78.
//
// Rules pinned, with sources:
//   - the staged HEAD installs: `current` -> <version>, RELEASE.json as staged, the version 7c computed [§3 7d].
//   - `<home>/.local/share/fleet/current/bin/fleetd --state-dir <tmp> --config-dir <basic copy> --dev`, from cwd /
//     under { PATH: /usr/bin:/bin, HOME }, logs "listening" within 15 s with the router down, its socket accepts a
//     connection, and SIGTERM ends it with exit 0 [§3 7d integration; G531: the emitted JS, not tsx, runs].
//   - the release's claude is the one fleetd checks: the fake's own path at fleetd's start-up `--version` is
//     <prefix>/<version>/bin/claude (the real release dir, not `current`, G385), under an empty environment [§3 7d
//     "its log shows claudeBin under the release": asserted by the fake's record, since fleetd logs claudeBin only on
//     a refusal or a version warning; 7a's shim flags; §0 --claude-bin].
//   - the state dir holds no fake token, while the config dir fleetd read holds one (the control) [§3 7d].
//   - rollback safety through the release: the same store with user_version SCHEMA_VERSION + 1 makes the release's
//     fleetd exit 78 and leaves the database byte-identical [G538; 7b].
//   - the hop minus sudo: `<stage>/bin/fleet deploy install <stage>` from cwd / under { PATH, HOME: <home2> } and no
//     --home installs under <home2> (`sudo -H` gives fleet's HOME; the install's home is os.homedir()) [§3 7d]. This
//     row runs HEAD's code (the stage exports HEAD), so it fails until 7d's `deploy install` is committed.
//   - cleanup: every dir is a tmpDir; fleetd is SIGKILLed in `after` if still running.
//
// Skips (visibly) when /usr/bin/node or /usr/bin/node-gyp is absent, or the vendored ESA does not match
// config.esa_commit (the stage would refuse at 'esa': an environment to fix with `npm run vendor-esa`, not a bug).
//
// Fails today: src/deploy/install.ts does not exist, so the file does not load.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpDir } from '../helpers/tmp.ts';
import { copyBasic } from '../helpers/config-tree.ts';
import { stageRelease } from '../../src/deploy/stage.ts';
import { installRelease, type InstallResult } from '../../src/deploy/install.ts';
import type { ReleaseManifest } from '../../src/deploy/manifest.ts';
import { MEASURED_CLAUDE_VERSION } from '../../src/anthropic/version.ts';
import { SCHEMA_VERSION } from '../../src/store/migrate.ts';

const NODE = '/usr/bin/node';
const FLEETD = path.resolve(import.meta.dirname, '..', '..');
const REPO = path.dirname(FLEETD);
const TOKEN_A = 'sk-ant-oat01-FAKE-test-token';
const TOKEN_G = 'ghp-FAKE-test-token';
const REAL_CLAUDE = process.env.FLEET_DEPLOY_REAL_CLAUDE === '1';
const PI_V = (JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { config: { pi_version: string; esa_commit: string } }).config.pi_version;
const ENV_PATH = '/usr/bin:/bin';

function skip(): string | false {
  if (!fs.existsSync(NODE)) return `${NODE} is absent`;
  if (!fs.existsSync('/usr/bin/node-gyp')) return '/usr/bin/node-gyp is absent (the stage rebuilds the addon)';
  try {
    const pin = (JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { config: { esa_commit: string } }).config.esa_commit;
    const v = JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules/external-subagents/VENDORED.json'), 'utf8')) as { commit: string; dirty: boolean };
    if (v.commit !== pin || v.dirty !== false) return `the vendored ESA (${v.commit}) is not the clean pin ${pin}: npm run vendor-esa`;
  } catch {
    return 'node_modules/external-subagents/VENDORED.json is missing: npm run vendor-esa';
  }
  return false;
}
const SKIP = skip();

function exe(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

/** A free loopback port, closed again: nothing listens there while fleetd runs. */
function deadPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

function canConnect(p: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection(p);
    const t = setTimeout(() => { s.destroy(); resolve(false); }, 1000);
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.once('error', () => { clearTimeout(t); resolve(false); });
  });
}

interface Proc { child: ChildProcess; out: () => string; err: () => string; exited: Promise<number | null> }
const procs: Proc[] = [];
function start(file: string, args: string[], env: Record<string, string>): Proc {
  const child = spawn(file, args, { cwd: '/', env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  const p = { child, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}
const listening = (p: Proc): boolean => p.err().split('\n').some((l) => {
  try { return (JSON.parse(l) as { msg?: string }).msg === 'listening'; } catch { return false; }
});
async function within<T>(ms: number, what: string, p: Proc, check: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const end = Date.now() + ms;
  let done = false;
  void p.exited.then(() => (done = true));
  while (Date.now() < end) {
    const v = await check();
    if (v !== undefined) return v;
    if (done) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no ${what} within ${ms} ms\nstdout:\n${p.out()}\nstderr:\n${p.err()}`);
}
async function exitOf(p: Proc, ms: number): Promise<number | null> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.exited, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`still running after ${ms} ms\n${p.err()}`)), ms); })]);
  } finally {
    clearTimeout(t);
  }
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

after(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
});

describe('fleet deploy, end to end: stage this repo, install, start the release (7d)', { skip: SKIP, timeout: 900_000 }, () => {
  const root = fs.realpathSync(tmpDir('fd7d-'));
  const logs = path.join(root, 'logs');
  const claudeLog = path.join(logs, 'claude.log');
  const stageDir = path.join(root, 'stage');
  const home = path.join(root, 'home');
  const prefix = path.join(home, '.local/share/fleet');
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  let manifest: ReleaseManifest;
  let installed: InstallResult;

  before(async () => {
    fs.mkdirSync(logs);
    fs.mkdirSync(home, { mode: 0o750 });

    // The owner's pins, faked (no repo path and no config-dir path in them: the stage's scan would refuse it).
    let claudeFrom = path.join(os.homedir(), '.local/share/claude/versions', MEASURED_CLAUDE_VERSION);
    if (!REAL_CLAUDE) {
      claudeFrom = path.join(root, 'owner/claude', MEASURED_CLAUDE_VERSION);
      exe(claudeFrom, `#!${NODE}
const fs = process.getBuiltinModule('fs');
fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ self: process.argv[1], argv: process.argv.slice(2), env: process.env }) + '\\n');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('${MEASURED_CLAUDE_VERSION} (Claude Code)'); process.exit(0); }
if (a[0] === 'plugin' && a[1] === 'validate') process.exit(0);
process.exit(3);
`);
    }
    const piFrom = path.join(root, 'owner/pi/releases', PI_V);
    exe(path.join(piFrom, 'node_modules/pi/cli.js'), `#!/usr/bin/env node\nif (process.argv[2] === '--version') { console.log('${PI_V}'); process.exit(0); }\nprocess.exit(3);\n`);
    fs.mkdirSync(path.join(piFrom, 'node_modules/.bin'));
    fs.symlinkSync('../pi/cli.js', path.join(piFrom, 'node_modules/.bin/pi'));

    const tools = path.join(root, 'tools');
    fs.mkdirSync(tools);
    const has = (x: string): boolean => ['/usr/bin', '/bin'].some((d) => fs.existsSync(path.join(d, x)));
    if (!has('fd') && !has('fdfind')) exe(path.join(tools, 'fd'), '#!/bin/sh\necho "fd 10.2.0 (fake)"\n');
    if (!has('rg')) exe(path.join(tools, 'rg'), '#!/bin/sh\necho "ripgrep 14.1.1 (fake)"\n');

    // The owner's config dir the stage scans for secrets (G558): fake secrets, never ~/.config/fleet.
    const ownerConfig = path.join(root, 'owner-config/fleet');
    fs.mkdirSync(path.join(ownerConfig, 'accounts'), { recursive: true });
    fs.writeFileSync(path.join(ownerConfig, 'router.key'), 'router-FAKE-test-key-7d\n', { mode: 0o600 });
    fs.writeFileSync(path.join(ownerConfig, 'accounts/owner.token'), `${TOKEN_A}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(ownerConfig, 'accounts/owner.github'), `${TOKEN_G}\n`, { mode: 0o600 });

    ({ manifest } = await stageRelease({
      repo: REPO, out: stageDir, claudeFrom, piFrom, toolDirs: [tools, '/usr/bin', '/bin'], configDir: ownerConfig, allowDirty: true,
    }));
    installed = await installRelease({ staged: stageDir, home });

    // fleetd's own config: the basic tree, the router at a dead port, an Anthropic token (the control for the state
    // scan). No .github file: 7f's probe would run gh against the network.
    copyBasic(config);
    const ep = JSON.parse(fs.readFileSync(path.join(config, 'endpoints.json'), 'utf8')) as Record<string, { base_url?: string }>;
    const port = await deadPort();
    for (const e of Object.values(ep)) if (e.base_url !== undefined) e.base_url = `http://127.0.0.1:${port}`;
    fs.writeFileSync(path.join(config, 'endpoints.json'), JSON.stringify(ep, null, 2));
    fs.writeFileSync(path.join(config, 'accounts/owner.token'), `${TOKEN_A}\n`, { mode: 0o600 });
  });

  it('the staged HEAD is installed and current', () => {
    assert.equal(installed.version, manifest.version);
    assert.equal(installed.dir, path.join(prefix, manifest.version));
    assert.equal(fs.readlinkSync(path.join(prefix, 'current')), manifest.version);
    assert.equal(fs.readFileSync(path.join(installed.dir, 'RELEASE.json'), 'utf8'), fs.readFileSync(path.join(stageDir, 'RELEASE.json'), 'utf8'));
    assert.match(manifest.version, /^\d{8}-[0-9a-f]{12}$/);
  });

  it('current/bin/fleetd from cwd / under { PATH, HOME } listens within 15 s with the router down, and exits 0 on SIGTERM', async () => {
    const socket = path.join(state, 'run', 'fleetd.sock');
    assert.ok(Buffer.byteLength(socket) < 100, `socket path too long for sun_path: ${socket}`);
    fs.rmSync(claudeLog, { force: true });
    const p = start(path.join(prefix, 'current/bin/fleetd'), ['--state-dir', state, '--config-dir', config, '--dev'], { PATH: ENV_PATH, HOME: home });
    await within(15_000, 'a "listening" line and a connectable socket', p, async () => (listening(p) && await canConnect(socket)) ? true : undefined);
    p.child.kill('SIGTERM');
    assert.equal(await exitOf(p, 30_000), 0, p.err());

    if (!REAL_CLAUDE) {
      const runs = fs.readFileSync(claudeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { self: string; argv: string[]; env: Record<string, string> });
      const version = runs.filter((r) => r.argv[0] === '--version');
      assert.ok(version.length >= 1, 'fleetd never checked its claude');
      for (const r of version) {
        assert.equal(r.self, path.join(prefix, manifest.version, 'bin/claude'), 'fleetd checked a claude outside the release (or through current)');
        assert.deepEqual(Object.keys(r.env).filter((k) => k !== 'PWD'), [], 'the version probe has an environment');
      }
    }

    // The control: fleetd's config dir does hold the token; the state dir must not.
    assert.ok(fs.readFileSync(path.join(config, 'accounts/owner.token'), 'utf8').includes(TOKEN_A));
    const leaks = filesUnder(state).filter((f) => { try { return fs.readFileSync(f).includes(TOKEN_A); } catch { return false; } });
    assert.deepEqual(leaks, [], 'a fake token in the state dir');
  });

  it('rollback safety: a store one schema newer makes the release\'s fleetd exit 78 and stays byte-identical (7b)', async () => {
    const dbFile = path.join(state, 'fleetd.sqlite');
    const db = new DatabaseSync(dbFile);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    const before = fs.readFileSync(dbFile);
    const p = start(path.join(prefix, 'current/bin/fleetd'), ['--state-dir', state, '--config-dir', config, '--dev'], { PATH: ENV_PATH, HOME: home });
    assert.equal(await exitOf(p, 30_000), 78, p.err());
    assert.match(p.err(), /deploy a newer release/);
    assert.ok(fs.readFileSync(dbFile).equals(before), 'the newer store was written');
  });

  it('the hop minus sudo: <stage>/bin/fleet deploy install <stage> under HOME=<home2>, no --home, installs there (needs 7d committed)', () => {
    const home2 = path.join(root, 'home2');
    fs.mkdirSync(home2, { mode: 0o750 });
    const r = spawnSync(path.join(stageDir, 'bin/fleet'), ['deploy', 'install', stageDir], {
      cwd: '/', env: { PATH: ENV_PATH, HOME: home2 }, encoding: 'utf8', timeout: 120_000,
    });
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.equal(fs.readlinkSync(path.join(home2, '.local/share/fleet/current')), manifest.version);
    assert.ok(r.stdout.includes(manifest.version));
    assert.ok(r.stdout.includes('systemctl --user restart fleetd.service'));
    assert.equal(fs.existsSync(path.join(home2, '.local/share/fleet', '.current.tmp')), false);
  });
});
