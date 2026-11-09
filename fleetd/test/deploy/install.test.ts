// 7d: `fleet deploy install` (run as `fleet`) and `fleet deploy` (run as the owner: stage, the sudo hop, cleanup)
// (STEP-7-PLAN §1 "A release", "The seam between the two users"; §2.2; §3 7d; G534, G538, G539; DESIGN §2b Deploy,
// §16 step 7). Everything runs as the test's own uid against hand-laid staged releases in temp dirs and a temp "home":
// no sudo (the hop is a Runner call whose argv is asserted, never run), no `fleet` user, no systemctl, no /var/tmp.
//
// Seam (new module; an implementer builds it from this header):
//   src/deploy/install.ts
//     import type { Runner } from './stage.ts';               // 7c's Runner, unchanged
//     export type InstallStep = 'staged' | 'exists' | 'copy' | 'probe' | 'activate';
//     export class InstallError extends Error { readonly step: InstallStep }   // message `${step}: …`, as StageError
//     export interface InstallOpts {                          // §2.2
//       staged: string;          // a staged release (7c's out)
//       home: string;            // fleet's home; the prefix is <home>/.local/share/fleet
//       activate?: boolean;      // default true
//       run?: Runner;            // every process install starts (the three probes); default 7c's spawnRunner
//     }
//     export interface InstallResult {                        // §2.2
//       version: string; dir: string;     // dir = <prefix>/<version>
//       activated: boolean; previous?: string;   // previous: the version `current` named before, if any
//       unitDiffers: boolean;             // <home>/.config/systemd/user/fleetd.service absent or not byte-equal to <dir>/systemd/fleetd.service
//       restart: string;                  // exactly 'systemctl --user restart fleetd.service'
//     }
//     export async function installRelease(o: InstallOpts): Promise<InstallResult>;
//
//     export interface DeployOpts {                           // `fleet deploy`, as the owner
//       repo: string; claudeFrom: string; piFrom: string; allowDirty?: boolean;
//       configDir?: string; toolDirs?: string[]; node?: string;   // passed to the stage as given (7c's StageOpts)
//       stageRoot?: string;      // default '/var/tmp' (G534); tests a temp dir
//       user?: string;           // default 'fleet' (sudo -u)
//       group?: string;          // default 'fleet' (the stage's group)
//       run?: Runner;            // the sudo hop; default spawnRunner
//       stage?: (o: StageOpts) => Promise<{ dir: string; manifest: ReleaseManifest }>;   // default stageRelease
//     }
//     export async function deployRelease(o: DeployOpts): Promise<{ version: string }>;
//       stage into a new `<stageRoot>/fleet-stage-…` (it must not exist when the stage starts: 7c refuses an existing
//       out), then ONE run('/usr/bin/sudo', ['-H', '-u', <user>, '--', '<stage>/bin/fleet', 'deploy', 'install',
//       '<stage>'], { env }) with env built from nothing, then remove what it created under stageRoot, on success and on
//       failure; a sudo exit other than 0 rejects. A stage failure rejects with the stage's error and runs no sudo.
//   src/deploy/cli.ts (7c's file, additive): `deploy install` and `deploy`; src/cli/fleet.ts dispatches `deploy`,
//   `deploy stage`, `deploy install` (exit 0 ok, 2 usage, 1 refusal). Usage lines, §2.2 CLI:
//     fleet deploy [--allow-dirty]
//     fleet deploy install <staged> [--home <dir>] [--no-activate]
//   `deploy install` without --home uses os.homedir() (so `sudo -H` makes it fleet's). On success it prints the
//   version, the release dir and the restart command; when unitDiffers, also the commands that install the unit (O7.4:
//   `install -D -m 0644 <dir>/systemd/fleetd.service ~/.config/systemd/user/fleetd.service`, `systemctl --user
//   daemon-reload`); it runs none of them. Note `fleet deploy --allow-dirty` reaches main() as cmd 'deploy', sub
//   '--allow-dirty'.
//
// The fixture: a staged release laid by hand as 7c lays one (dirs 0750, files 0640 or 0750): RELEASE.json; bin/claude
// (a /usr/bin/node fake printing `<v> (Claude Code)`); bin/{fleetd,fleet,git-remote-fleet} -> ../fleetd/bin/<x>;
// fleetd/bin/ the REAL shims (copied), fleetd/dist/main.js a stub that on --bogus prints fleetd's usage and exits 2;
// pi/install/{current-version, releases/<v>/node_modules/.bin/pi -> ../@earendil-works/…/cli.js} with
// `#!/usr/bin/env node`; pi/bin/{fd,rg}; systemd/fleetd.service; mod/, config.example/, node_modules/. Each fake logs
// { who, self: process.argv[1], argv, env } to a log outside the release. While an install runs, process.env holds both
// fake tokens and a sentinel, PATH starts with a dir whose `node` (and claude, pi, sudo, systemctl) exit 99, and the
// umask is 0 (or 077).
//
// Rules pinned, with sources:
//   - layout: the release lands at <home>/.local/share/fleet/<version>; .local, .local/share and .local/share/fleet
//     are created 0750 whatever the umask, while an existing ~/.local keeps its own mode (fleet's is 0700) [§3 7d;
//     §0 "~fleet/.local is 0700"].
//   - the copy is the staged tree: every entry, mode for mode within the mask below (the root 0750); symlinks verbatim (relative, as staged)
//     and every one resolving inside <version> even after the staged dir is deleted (fleet's release cannot depend on
//     /var/tmp; cpSync rewrites relative links into the source unless verbatimSymlinks, G560) [§3 7d; G533, G534].
//   - the probe, before activation: <rel>/bin/claude --version equals manifest.claude; pi --version equals manifest.pi;
//     bin/fleetd --bogus exits 2 with fleetd's usage. It runs the INSTALLED copy (each fake's own self path is under
//     the prefix, never the staged dir), with an environment built from nothing (no token, no sentinel; keys within
//     PATH, and PATH, when set, exactly /usr/bin:/bin: pi's `env node` otherwise finds the poisoned node) [§3 7d;
//     G538; §0 Node 24 first on the owner's PATH].
//   - a probe failure (each of the three) is InstallError 'probe': `current` untouched, the new dir and every
//     `.<version>.tmp-*` removed, the older release intact [§3 7d; G538 rollback].
//   - activation: `current` is a symlink whose target is exactly `<version>` (relative), replaced by renaming a new
//     link over it; no `.current.tmp` remains, a stale one (left by a crash) does not stop the next install; `previous`
//     is the version `current` named; older releases are kept (no prune) [§3 7d; G538].
//   - `activate: false` (--no-activate): installed and probed, `current` unchanged, activated false [§3 7d].
//   - re-activation: a <version> already installed whose RELEASE.json equals the staged one in every field but
//     staged_at is the same release: reused (not copied again: a file planted in it survives), no error, and `current`
//     swapped to it (the rollback path; a restage of the same commit the same day reuses); a <version> present with
//     any other field different is refused ('exists') with that dir and `current` untouched [§3 7d; G538; G584].
//   - G581: a failed probe never removes a release dir it did not create (a re-activation's probe failing leaves the
//     reused dir and `current` as they were: it may be the running release).
//   - G580: RELEASE.json is data from another uid's dir: missing, unparseable, or a `version` not matching
//     ^\d{8}-[0-9a-f]{12}$, anchored at both ends (G532: `../x`, `current`, `.current.tmp`, `../<valid>`, junk in
//     front, a slash after) is refused ('staged') before any write, the home tree unchanged.
//   - a copy failure (an unreadable staged file) is InstallError 'copy', nothing left in the prefix but what was there.
//   - links re-checked on the installed copy, lexically (readlink, path.resolve from the link's dir; never by
//     following): any link that is absolute or resolves outside <version> refuses the install ('copy') before any
//     probe or activation, the prefix unchanged. A link dangling in /var/tmp can land in fleet's ~/.config once
//     installed [ruling, 7d test review 1; G560].
//   - modes masked on the copy: dirs and executables at most 0750, other files at most 0640; setuid, setgid and
//     sticky dropped [ruling, 7d test review 1; G534].
//   - the staged RELEASE.json must be a regular file (lstat; a symlink is refused 'staged'); its `pi` must be x.y.z
//     (the probe's path is built from it and stays inside the release), else 'staged'. Install re-reads the manifest
//     from the installed copy and fails 'copy' if it differs from the first read (header rule; one uid cannot race
//     the copy here) [ruling, 7d test review 1].
//   - an existing <version> that is not a plain directory (lstat: a symlink) or lacks RELEASE.json is refused
//     'exists' (an InstallError, never a raw ENOENT), the prefix unchanged [ruling, 7d test review 1].
//   - `current` as a real directory is InstallError 'activate', the directory and its contents intact.
//   - every probe goes through `run` with a finite timeoutMs and a cwd (when given) outside the staged dir; a fleetd
//     that hangs on --bogus is ended by that timeout and fails 'probe' (the test's runner kills only on the timeout
//     the code passes).
//   - deploy passes toolDirs and node to the stage as given; a stage refusing an `out` someone else holds leaves it
//     (deploy removes only what it created).
//   - unitDiffers: true when the user unit is absent or differs, false when byte-equal; install never writes under
//     ~/.config and never runs systemctl (no recorded call, the poisoned systemctl never logs) [§3 7d; G539; O7.4].
//   - restart is 'systemctl --user restart fleetd.service' [§2.2].
//   - `fleet deploy`: the sudo argv exactly (G582: by absolute path /usr/bin/sudo, as 7c runs every tool; the plan's
//     §3 7d wrote a bare `sudo`), run once, after the stage finished (its RELEASE.json present at the call), with an
//     env holding neither token nor the sentinel; the stage got group 'fleet', allowDirty and the pins as given, and an
//     `out` under stageRoot that did not exist yet, every dir between them group-traversable (`fleet` must reach it);
//     the staging dir removed on success, on a failing sudo and on a failing stage (which runs no sudo); anything else
//     in stageRoot untouched [§3 7d; G534].
//   - CLI: usage rows; `deploy install` end to end with the default spawn runner; without --home it installs under
//     $HOME (the reason for `sudo -H`); a probe failure exits 1 [§2.2 CLI; §3 7d].
//
// G580–G584 (accepted, orchestrator ruling 2026-11-05): G580 RELEASE.json's version is untrusted data, checked
// against G532's form before any write; G581 a failed probe never removes a release dir it did not create; G582 the
// sudo hop is /usr/bin/sudo by absolute path through the Runner; G583 install may remove stale `.<version>.tmp-*`
// of its own version (not pinned); G584 an installed release equal to the staged one in every RELEASE.json field but
// staged_at is reused, any other difference is refused as 'exists'.
//
// Not pinned: whether the probe runs in `.<version>.tmp-XXXXXX` or after the rename; the rename's atomicity beyond
// "a new link renamed over" (one uid cannot observe the gap); whether install removes stale tmp dirs of earlier
// crashes (G583 proposes it may, for its own version only).
//
// Run: `PATH=/usr/bin:$PATH node --import tsx --test test/deploy/install.test.ts` from fleetd/.
// Fails today: src/deploy/install.ts does not exist, so the file does not load.

import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';
import { deployRelease, InstallError, installRelease, type InstallOpts, type InstallResult } from '../../src/deploy/install.ts';
import { StageError, type Runner, type StageOpts } from '../../src/deploy/stage.ts';
import type { ReleaseManifest } from '../../src/deploy/manifest.ts';
import { MEASURED_CLAUDE_VERSION } from '../../src/anthropic/version.ts';
import { SCHEMA_VERSION } from '../../src/store/migrate.ts';

const NODE = '/usr/bin/node';
const FLEETD = path.resolve(import.meta.dirname, '..', '..');
const REPO = path.dirname(FLEETD);
const FLEET_CLI = path.join(FLEETD, 'src', 'cli', 'fleet.ts');
const TOKEN_A = 'sk-ant-oat01-FAKE-test-token';
const TOKEN_G = 'ghp-FAKE-test-token';
const SENTINEL = 'FLEET_7D_SENTINEL';
const PI_V = '1.5.0';
const SHIMS = ['fleetd', 'fleet', 'git-remote-fleet'] as const;
const RESTART = 'systemctl --user restart fleetd.service';
const UNIT = '[Unit]\nDescription=fleetd\n\n[Service]\nExecStart=%h/.local/share/fleet/current/bin/fleetd\n';
const PI_CLI = 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';

const SKIP = !fs.existsSync(NODE) ? `${NODE} is absent (the fakes and the shim run on it)` : false;

const ROOT = fs.realpathSync(tmpDir('fleetd-install-'));
const POISON = path.join(ROOT, 'poison');
const POISON_LOG = path.join(ROOT, 'poison.log');
let n = 0;

function exe(file: string, body: string, mode = 0o750): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, mode);
}

/** A /usr/bin/node (or `env node`) script that logs { who, self, argv, env } to `log`, then runs `tail`. */
function nodeFake(who: string, log: string, tail: string, shebang = `#!${NODE}`): string {
  return `${shebang}
const fs = process.getBuiltinModule('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who: ${JSON.stringify(who)}, self: process.argv[1], argv, env: process.env }) + '\\n');
${tail}
`;
}

// ---- a staged release, laid as 7c lays one ----

interface RelOpts {
  commit?: string;                      // 40 hex; the version is 20261105-<first 12>
  manifest?: Record<string, unknown> | string | null;   // overrides; a string is written verbatim; null = no RELEASE.json
  claudePrints?: string;                // what bin/claude --version prints
  piPrints?: string;
  fleetd?: 'ok' | 'crash' | 'nousage' | 'hang';
  links?: Record<string, string>;       // extra symlinks in the stage (rel → target)
  modes?: Record<string, number>;       // extra files (rel → mode), laid after 7c's modes
  manifestLink?: boolean;               // RELEASE.json is a symlink to a regular copy beside the stage
  unit?: string;
}
interface Rel { dir: string; version: string; manifest: ReleaseManifest; log: string }

function lay(o: RelOpts = {}): Rel {
  const base = path.join(ROOT, `s${++n}`);
  const dir = path.join(base, 'stage');
  const log = path.join(base, 'fakes.log');
  const commit = o.commit ?? `${String(n).padStart(4, '0')}${'a'.repeat(36)}`;
  const version = `20261105-${commit.slice(0, 12)}`;
  const manifest: ReleaseManifest = {
    version, commit, esa_commit: 'e'.repeat(40), claude: MEASURED_CLAUDE_VERSION, pi: PI_V, fd: 'fdfind 10.2.0',
    rg: 'ripgrep 14.1.1', node: process.version, node_abi: process.versions.modules, schema_version: SCHEMA_VERSION,
    staged_at: '2026-11-05T12:00:00.000Z',
  };
  const file = (rel: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  if (o.manifest !== null) {
    file('RELEASE.json', typeof o.manifest === 'string' ? o.manifest : `${JSON.stringify({ ...manifest, ...o.manifest }, null, 2)}\n`);
  }
  exe(path.join(dir, 'bin/claude'), nodeFake('claude', log,
    `if (argv[0] === '--version') { console.log(${JSON.stringify(`${o.claudePrints ?? MEASURED_CLAUDE_VERSION} (Claude Code)`)}); process.exit(0); }\nprocess.exit(3);`));
  for (const s of SHIMS) {
    exe(path.join(dir, 'fleetd/bin', s), fs.readFileSync(path.join(FLEETD, 'bin', s), 'utf8'));
    fs.symlinkSync(`../fleetd/bin/${s}`, path.join(dir, 'bin', s));
  }
  const main = {
    ok: `if (argv.includes('--bogus')) { process.stderr.write('fleetd: unknown flag --bogus\\nusage: fleetd [--state-dir <dir>] [--config-dir <dir>] [--pi-dir <dir>]\\n'); process.exit(2); }\nprocess.exit(0);`,
    crash: `throw new Error('cannot load fleet_native.node: wrong NODE_MODULE_VERSION');`,
    nousage: 'process.exit(2);',
    hang: 'setInterval(() => {}, 1 << 30);',
  }[o.fleetd ?? 'ok'];
  file('fleetd/dist/main.js', nodeFake('fleetd', log, main, ''));
  file('fleetd/dist/cli/fleet.js', 'process.exit(0);\n');
  file('fleetd/package.json', '{ "name": "fleetd", "type": "module" }\n');
  file('fleetd/build/Release/fleet_native.node', 'ADDON');
  file('fleetd/assets/forwarder.mjs', '// forwarder\n');
  file('pi/install/current-version', `${PI_V}\n`);
  exe(path.join(dir, 'pi/install/releases', PI_V, PI_CLI), nodeFake('pi', log,
    `if (argv[0] === '--version') { console.log(${JSON.stringify(o.piPrints ?? PI_V)}); process.exit(0); }\nprocess.exit(3);`, '#!/usr/bin/env node'));
  fs.mkdirSync(path.join(dir, 'pi/install/releases', PI_V, 'node_modules/.bin'));
  fs.symlinkSync(`../@earendil-works/pi-coding-agent/dist/bundle/cli.js`, path.join(dir, 'pi/install/releases', PI_V, 'node_modules/.bin/pi'));
  exe(path.join(dir, 'pi/bin/fd'), '#!/bin/sh\necho "fdfind 10.2.0"\n');
  exe(path.join(dir, 'pi/bin/rg'), '#!/bin/sh\necho "ripgrep 14.1.1"\n');
  file('systemd/fleetd.service', o.unit ?? UNIT);
  file('mod/.claude-plugin/plugin.json', '{ "name": "fleet" }\n');
  file('config.example/policy.json', '{}\n');
  file('node_modules/zod/package.json', '{ "name": "zod" }\n');
  // 7c's modes: dirs 0750, files 0640 or 0750 when executable.
  for (const e of walk(dir)) {
    if (e.st.isSymbolicLink()) continue;
    fs.chmodSync(e.abs, e.st.isDirectory() || e.st.mode & 0o111 ? 0o750 : 0o640);
  }
  for (const [rel, target] of Object.entries(o.links ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, rel));
  }
  for (const [rel, mode] of Object.entries(o.modes ?? {})) {
    if (!fs.existsSync(path.join(dir, rel))) file(rel, `#!/bin/sh\n# ${rel}\n`);
    fs.chmodSync(path.join(dir, rel), mode);
  }
  if (o.manifestLink) {
    fs.renameSync(path.join(dir, 'RELEASE.json'), path.join(base, 'RELEASE.real.json'));
    fs.symlinkSync('../RELEASE.real.json', path.join(dir, 'RELEASE.json'));
  }
  return { dir, version, manifest: { ...manifest, ...(typeof o.manifest === 'object' ? o.manifest : {}) } as ReleaseManifest, log };
}

interface Entry { rel: string; abs: string; st: fs.Stats }
function walk(dir: string): Entry[] {
  const out: Entry[] = [];
  const go = (rel: string): void => {
    const abs = rel === '' ? dir : path.join(dir, rel);
    const st = fs.lstatSync(abs);
    out.push({ rel, abs, st });
    if (st.isDirectory()) for (const x of fs.readdirSync(abs).sort()) go(rel === '' ? x : path.join(rel, x));
  };
  go('');
  return out;
}

/** rel, mode, and link target or bytes: what the copy must reproduce. */
function shape(dir: string): string[] {
  return walk(dir).map((e) => `${e.rel} ${(e.st.mode & 0o7777).toString(8)} ${e.st.isSymbolicLink() ? `-> ${fs.readlinkSync(e.abs)}` : e.st.isFile() ? fs.readFileSync(e.abs).toString('base64') : 'dir'}`);
}
const snapshot = (dir: string): string => fs.existsSync(dir) ? shape(dir).join('\n') : '(absent)';
const ls = (p: string): string[] => fs.readdirSync(p).sort();

function home(o: { local?: number } = {}): { home: string; prefix: string } {
  const h = path.join(ROOT, `h${++n}`);
  fs.mkdirSync(h, { mode: 0o750 });
  if (o.local !== undefined) {
    fs.mkdirSync(path.join(h, '.local'));
    fs.chmodSync(path.join(h, '.local'), o.local);
  }
  return { home: h, prefix: path.join(h, '.local/share/fleet') };
}

// ---- the recording runner: records every call, really runs it ----

interface Call { cmd: string; args: string[]; env: Record<string, string>; cwd?: string; timeoutMs?: number }
/** Records every call and really runs it, honouring only the timeout the code passes. A safety ceiling (never a
 * pass) kills a child the code left running, so a hung probe cannot keep the test process alive; `ceilingHit` says so. */
function recorder(ceilingMs = 120_000): { calls: Call[]; run: Runner; ceilingHit: () => boolean } {
  const calls: Call[] = [];
  let hit = false;
  const run: Runner = (cmd, args, o) => {
    calls.push({ cmd, args: [...args], env: { ...o.env }, ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}) });
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: o.cwd ?? '/', env: o.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      const t = o.timeoutMs === undefined ? undefined : setTimeout(() => child.kill('SIGKILL'), o.timeoutMs);
      const ceiling = setTimeout(() => { hit = true; child.kill('SIGKILL'); }, ceilingMs);
      const done = (): void => { clearTimeout(t); clearTimeout(ceiling); };
      child.on('error', (e) => { done(); resolve({ status: 127, stdout, stderr: String(e) }); });
      child.on('close', (status) => { done(); resolve({ status, stdout, stderr }); });
    });
  };
  return { calls, run, ceilingHit: () => hit };
}

/** fn under a poisoned environment (both tokens, a sentinel, a PATH whose node exits 99) and the given umask. */
async function poisoned<T>(fn: () => Promise<T>, umask = 0o000): Promise<T> {
  const poison: Record<string, string> = {
    PATH: `${POISON}:${process.env.PATH ?? '/usr/bin:/bin'}`, ANTHROPIC_API_KEY: TOKEN_A, GH_TOKEN: TOKEN_G, [SENTINEL]: '1',
    NODE_OPTIONS: '--require /nonexistent/poison.cjs',
  };
  const saved = Object.fromEntries(Object.keys(poison).map((k) => [k, process.env[k]]));
  const mask = process.umask(umask);
  Object.assign(process.env, poison);
  try {
    return await fn();
  } finally {
    process.umask(mask);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function install(o: InstallOpts, umask?: number): Promise<InstallResult> {
  return poisoned(() => installRelease(o), umask);
}

interface Logged { who: string; self: string; argv: string[]; env: Record<string, string> }
function fakeLog(r: Rel): Logged[] {
  try {
    return fs.readFileSync(r.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Logged);
  } catch {
    return [];
  }
}

async function refused(o: InstallOpts, step: string): Promise<void> {
  await assert.rejects(install(o), (e: unknown) => {
    assert.ok(e instanceof InstallError, `not an InstallError: ${String(e)}`);
    assert.equal(e.step, step, `step ${e.step}: ${e.message}`);
    return true;
  });
}

const tmpsIn = (prefix: string): string[] => fs.existsSync(prefix) ? ls(prefix).filter((x) => x.startsWith('.')) : [];

before(() => {
  for (const x of ['node', 'claude', 'pi', 'sudo', 'systemctl', 'fd', 'rg']) {
    exe(path.join(POISON, x), `#!/bin/sh\necho "$0 $*" >> '${POISON_LOG}'\nexit 99\n`, 0o755);
  }
});

describe('fleet deploy install (7d)', { skip: SKIP }, () => {
  it('control: under the poisoned PATH, `env node` resolves to the poison', () => {
    assert.equal(spawnSync('/bin/sh', ['-c', 'node --version'], { env: { PATH: `${POISON}:/usr/bin:/bin` } }).status, 99);
    fs.rmSync(POISON_LOG, { force: true });
  });

  describe('a first install', () => {
    let rel: Rel;
    let h: ReturnType<typeof home>;
    let r: ReturnType<typeof recorder>;
    let res: InstallResult;
    let staged: string[];

    before(async () => {
      rel = lay();
      h = home();
      r = recorder();
      staged = shape(rel.dir);
      res = await install({ staged: rel.dir, home: h.home, run: r.run });
    });

    it('reports the version, the dir, activation, no previous, the restart command', () => {
      assert.equal(res.version, rel.version);
      assert.equal(res.dir, path.join(h.prefix, rel.version));
      assert.equal(res.activated, true);
      assert.equal(res.previous, undefined);
      assert.equal(res.restart, RESTART);
      assert.equal(res.unitDiffers, true, 'no user unit yet');
    });

    it('creates .local, .local/share and .local/share/fleet 0750 under umask 0', () => {
      for (const d of ['.local', '.local/share', '.local/share/fleet']) {
        assert.equal(fs.statSync(path.join(h.home, d)).mode & 0o7777, 0o750, d);
      }
    });

    it('the prefix holds exactly current and the version; current -> <version>, relative', () => {
      assert.deepEqual(ls(h.prefix), ['current', rel.version].sort());
      assert.ok(fs.lstatSync(path.join(h.prefix, 'current')).isSymbolicLink());
      assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), rel.version);
    });

    it('the copy is the staged tree, mode for mode, links verbatim; the root 0750', () => {
      assert.deepEqual(shape(res.dir), staged);
      assert.equal(fs.statSync(res.dir).mode & 0o7777, 0o750);
    });

    it('the probe ran the installed claude, pi and fleetd (each fake\'s own path under the prefix), --bogus for fleetd', () => {
      const log = fakeLog(rel);
      for (const who of ['claude', 'pi', 'fleetd']) {
        const runs = log.filter((l) => l.who === who);
        assert.ok(runs.length >= 1, `${who} was not probed`);
        for (const l of runs) {
          assert.ok(l.self.startsWith(h.prefix + path.sep), `${who} ran from ${l.self}, not the installed copy`);
        }
      }
      assert.ok(log.some((l) => l.who === 'claude' && l.argv[0] === '--version'));
      assert.ok(log.some((l) => l.who === 'pi' && l.argv[0] === '--version'));
      assert.ok(log.some((l) => l.who === 'fleetd' && l.argv.includes('--bogus')));
      for (const c of r.calls) {
        assert.ok(![c.cmd, ...c.args].some((a) => a.startsWith(rel.dir)), `a probe named the staged dir: ${c.cmd} ${c.args.join(' ')}`);
      }
    });

    it('every probe\'s environment is built from nothing: no token, no sentinel, keys within PATH', () => {
      for (const l of fakeLog(rel)) {
        // fleetd runs behind the sh shim, which may add its own PWD/SHLVL/OLDPWD/_.
        const extra = Object.keys(l.env).filter((k) => k !== 'PATH' && !(l.who === 'fleetd' && ['PWD', 'SHLVL', 'OLDPWD', '_'].includes(k)));
        assert.deepEqual(extra, [], `${l.who} saw ${extra.join(', ')}`);
        if (l.env.PATH !== undefined && l.who !== 'fleetd') assert.equal(l.env.PATH, '/usr/bin:/bin', l.who);
        for (const v of Object.values(l.env)) for (const t of [TOKEN_A, TOKEN_G]) assert.ok(!v.includes(t), `${l.who} saw a token`);
      }
      for (const c of r.calls) {
        assert.ok(!(SENTINEL in c.env), 'process.env was spread into a probe');
        assert.ok(!Object.values(c.env).some((v) => v.includes(TOKEN_A) || v.includes(TOKEN_G)), 'a token in a probe env');
      }
    });

    it('every probe has a finite timeout and a cwd outside the staged dir', () => {
      assert.ok(r.calls.length >= 3);
      for (const c of r.calls) {
        assert.ok(typeof c.timeoutMs === 'number' && Number.isFinite(c.timeoutMs) && c.timeoutMs > 0, `${c.cmd}: no finite timeout`);
        if (c.cwd !== undefined) assert.ok(!(c.cwd === rel.dir || c.cwd.startsWith(rel.dir + path.sep)), `${c.cmd} ran in the staged dir`);
      }
    });

    it('never writes the unit, never runs systemctl', () => {
      assert.equal(fs.existsSync(path.join(h.home, '.config')), false);
      assert.ok(!r.calls.some((c) => [c.cmd, ...c.args].some((a) => path.basename(a) === 'systemctl')));
      assert.ok(!fs.existsSync(POISON_LOG) || !fs.readFileSync(POISON_LOG, 'utf8').includes('systemctl'));
    });

    it('every symlink still resolves inside <version> after the staged dir is deleted', () => {
      fs.rmSync(path.dirname(rel.dir), { recursive: true, force: true });
      const links = walk(res.dir).filter((e) => e.st.isSymbolicLink());
      assert.ok(links.length >= 4, 'the fixture has the shim and pi links');
      for (const e of links) {
        assert.ok(!path.isAbsolute(fs.readlinkSync(e.abs)), `${e.rel} is absolute`);
        assert.ok(fs.realpathSync(e.abs).startsWith(res.dir + path.sep), `${e.rel} resolves outside the release`);
      }
      assert.equal(fs.realpathSync(path.join(h.prefix, 'current/bin/fleetd')), path.join(res.dir, 'fleetd/bin/fleetd'));
    });
  });

  describe('modes', () => {
    it('under umask 077 the created dirs are still 0750 and the copy keeps the staged modes', async () => {
      const rel = lay();
      const h = home();
      const res = await install({ staged: rel.dir, home: h.home }, 0o077);
      for (const d of ['.local', '.local/share', '.local/share/fleet']) assert.equal(fs.statSync(path.join(h.home, d)).mode & 0o7777, 0o750, d);
      assert.deepEqual(shape(res.dir), shape(rel.dir));
    });

    it('masks modes: dirs and executables at most 0750, other files at most 0640, no setuid/setgid/sticky (ruling)', async () => {
      const rel = lay({ modes: { 'fleetd/bin/fleetd': 0o4750, 'fleetd/bin/fleet': 0o2777, 'config.example/loose.json': 0o666, mod: 0o770, 'config.example': 0o3750 } });
      assert.equal(fs.statSync(path.join(rel.dir, 'fleetd/bin/fleetd')).mode & 0o7777, 0o4750, 'control: the setuid bit is staged');
      const h = home();
      const res = await install({ staged: rel.dir, home: h.home });
      const mode = (p: string): number => fs.statSync(path.join(res.dir, p)).mode & 0o7777;
      assert.equal(mode('fleetd/bin/fleetd'), 0o750);
      assert.equal(mode('fleetd/bin/fleet'), 0o750);
      assert.equal(mode('config.example/loose.json'), 0o640);
      assert.equal(mode('mod'), 0o750);
      assert.equal(mode('config.example'), 0o750);
      for (const e of walk(res.dir)) {
        if (e.st.isSymbolicLink()) continue;
        const m = e.st.mode & 0o7777;
        const cap = e.st.isDirectory() || m & 0o111 ? 0o750 : 0o640;
        assert.equal(m & ~cap, 0, `${e.rel} is ${m.toString(8)}`);
      }
    });

    it('an existing ~/.local keeps its own mode (fleet\'s is 0700)', async () => {
      const rel = lay();
      const h = home({ local: 0o700 });
      await install({ staged: rel.dir, home: h.home });
      assert.equal(fs.statSync(path.join(h.home, '.local')).mode & 0o7777, 0o700);
      assert.equal(fs.statSync(path.join(h.home, '.local/share')).mode & 0o7777, 0o750);
    });
  });

  describe('activation, rollback and old releases (G538)', () => {
    it('a second release: current swapped, previous reported, the first kept intact', async () => {
      const a = lay();
      const b = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const aDir = path.join(h.prefix, a.version);
      const aShape = shape(aDir);
      const res = await install({ staged: b.dir, home: h.home });
      assert.equal(res.previous, a.version);
      assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), b.version);
      assert.deepEqual(shape(aDir), aShape, 'the older release changed');
      assert.deepEqual(ls(h.prefix), ['current', a.version, b.version].sort());
    });

    it('re-activation: an installed version with a byte-equal RELEASE.json is reused, not copied, and current swapped back', async () => {
      const a = lay();
      const b = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      await install({ staged: b.dir, home: h.home });
      const planted = path.join(h.prefix, a.version, 'PLANTED');
      fs.writeFileSync(planted, 'kept');
      const r = recorder();
      const res = await install({ staged: a.dir, home: h.home, run: r.run });
      assert.equal(fs.readFileSync(planted, 'utf8'), 'kept', 'the reused dir was copied again');
      assert.equal(res.dir, path.join(h.prefix, a.version));
      assert.equal(res.previous, b.version);
      assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), a.version);
      assert.ok(r.calls.length >= 3, 'a reused release is probed too (G581)');
      assert.deepEqual(tmpsIn(h.prefix), []);
    });

    it('G581: a failed probe on a reused release leaves that dir and current as they were', async () => {
      const a = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const aDir = path.join(h.prefix, a.version);
      // The installed claude now prints another version (as if the dir were tampered with or the pin moved).
      fs.chmodSync(path.join(aDir, 'bin'), 0o750);
      const claude = path.join(aDir, 'bin/claude');
      fs.writeFileSync(claude, fs.readFileSync(claude, 'utf8').replace(`"${MEASURED_CLAUDE_VERSION} (Claude Code)"`, '"2.1.999 (Claude Code)"'));
      const before = snapshot(h.prefix);
      await refused({ staged: a.dir, home: h.home }, 'probe');
      assert.equal(snapshot(h.prefix), before);
    });

    it('G584: a restage of the same commit (only staged_at differs) reuses the installed dir, no error', async () => {
      const a = lay();
      const b = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      await install({ staged: b.dir, home: h.home });
      const aDir = path.join(h.prefix, a.version);
      const planted = path.join(aDir, 'PLANTED');
      fs.writeFileSync(planted, 'kept');
      const installedManifest = fs.readFileSync(path.join(aDir, 'RELEASE.json'), 'utf8');
      const restage = lay({ commit: a.manifest.commit, manifest: { staged_at: '2026-11-05T18:30:00.000Z' } });
      const res = await install({ staged: restage.dir, home: h.home });
      assert.equal(res.dir, aDir);
      assert.equal(res.previous, b.version);
      assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), a.version);
      assert.equal(fs.readFileSync(planted, 'utf8'), 'kept', 'the reused dir was copied again');
      assert.equal(fs.readFileSync(path.join(aDir, 'RELEASE.json'), 'utf8'), installedManifest, 'the installed RELEASE.json was rewritten');
      assert.deepEqual(tmpsIn(h.prefix), []);
    });

    it('a version present with a different RELEASE.json field (not staged_at) is refused (exists); that dir and current untouched', async () => {
      const a = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const before = snapshot(h.prefix);
      const other = lay({ commit: a.manifest.commit, manifest: { rg: 'ripgrep 99.0.0' } });
      await refused({ staged: other.dir, home: h.home }, 'exists');
      assert.equal(snapshot(h.prefix), before);
    });

    it('an existing <version> that is a symlink (to an equal release) is refused (exists), decided by lstat', async () => {
      const a = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home, activate: false });
      // Move the real release aside and leave a link to it under its version's name: stat would see an equal release.
      fs.renameSync(path.join(h.prefix, a.version), path.join(h.prefix, 'elsewhere'));
      fs.symlinkSync('elsewhere', path.join(h.prefix, a.version));
      const before = snapshot(h.prefix);
      await refused({ staged: a.dir, home: h.home }, 'exists');
      assert.equal(snapshot(h.prefix), before);
    });

    it('an existing <version> dir without RELEASE.json is refused (exists), not a raw ENOENT', async () => {
      const a = lay();
      const h = home();
      fs.mkdirSync(path.join(h.prefix, a.version), { recursive: true });
      fs.writeFileSync(path.join(h.prefix, a.version, 'half'), 'x');
      const before = snapshot(h.prefix);
      await refused({ staged: a.dir, home: h.home }, 'exists');
      assert.equal(snapshot(h.prefix), before);
    });

    it('`current` as a real directory holding a file: InstallError activate, the dir and its file intact', async () => {
      const a = lay();
      const h = home();
      fs.mkdirSync(path.join(h.prefix, 'current'), { recursive: true });
      fs.writeFileSync(path.join(h.prefix, 'current', 'keep'), 'mine');
      await refused({ staged: a.dir, home: h.home }, 'activate');
      assert.ok(fs.lstatSync(path.join(h.prefix, 'current')).isDirectory());
      assert.equal(fs.readFileSync(path.join(h.prefix, 'current', 'keep'), 'utf8'), 'mine');
    });

    it('activate: false installs and probes but leaves current; activated false', async () => {
      const a = lay();
      const b = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const res = await install({ staged: b.dir, home: h.home, activate: false });
      assert.equal(res.activated, false);
      assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), a.version);
      assert.ok(fs.statSync(path.join(h.prefix, b.version)).isDirectory());
      assert.ok(fakeLog(b).some((l) => l.who === 'fleetd'), 'not probed');
    });

    it('activate: false on a fresh home creates no current', async () => {
      const a = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home, activate: false });
      assert.deepEqual(ls(h.prefix), [a.version]);
    });

    it('a stale .current.tmp (a crash between link and rename) does not stop the next install', async () => {
      const a = lay();
      const b = lay();
      const h = home();
      await install({ staged: a.dir, home: h.home });
      fs.symlinkSync('20991231-dead00000000', path.join(h.prefix, '.current.tmp'));
      await install({ staged: b.dir, home: h.home });
      assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), b.version);
      assert.deepEqual(tmpsIn(h.prefix), []);
    });

    it('a stale .<version>.tmp-XXXXXX from a crashed copy does not stop the install', async () => {
      const a = lay();
      const h = home();
      fs.mkdirSync(path.join(h.prefix, `.${a.version}.tmp-crash1`), { recursive: true });
      const res = await install({ staged: a.dir, home: h.home });
      assert.deepEqual(shape(res.dir), shape(a.dir));
    });
  });

  describe('a probe failure: current untouched, the new dir removed (G538)', () => {
    const cases: [string, RelOpts][] = [
      ['claude --version is not the manifest\'s', { claudePrints: '2.1.999' }],
      ['pi --version is not the manifest\'s', { piPrints: '1.4.0' }],
      ['fleetd --bogus crashes loading a module (exit 1)', { fleetd: 'crash' }],
      ['fleetd --bogus exits 2 without its usage', { fleetd: 'nousage' }],
    ];
    for (const [what, o] of cases) {
      it(what, async () => {
        const a = lay();
        const bad = lay(o);
        const h = home();
        await install({ staged: a.dir, home: h.home });
        const before = snapshot(h.prefix);
        await refused({ staged: bad.dir, home: h.home }, 'probe');
        assert.equal(snapshot(h.prefix), before, 'the prefix changed: a new dir, a tmp dir or current');
      });
    }

    it('fleetd --bogus hangs: the probe\'s own timeout ends it (the runner kills only on the timeout the code passes)', { timeout: 120_000 }, async () => {
      const a = lay();
      const bad = lay({ fleetd: 'hang' });
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const before = snapshot(h.prefix);
      const r = recorder(60_000);
      await refused({ staged: bad.dir, home: h.home, run: r.run }, 'probe');
      assert.equal(r.ceilingHit(), false, 'the hung fleetd was ended by the test\'s safety kill, not by a timeout the code passed');
      const probe = r.calls.find((c) => c.args.includes('--bogus'));
      assert.ok(probe && typeof probe.timeoutMs === 'number' && Number.isFinite(probe.timeoutMs) && probe.timeoutMs < 60_000, 'the fleetd probe has no timeout under a minute');
      assert.equal(snapshot(h.prefix), before);
    });

    it('control: the same fixtures probe fine when nothing is broken (the stub prints fleetd\'s usage, exit 2)', () => {
      const a = lay();
      const r = spawnSync(path.join(a.dir, 'bin/fleetd'), ['--bogus'], { cwd: '/', env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /usage: fleetd/);
    });
  });

  describe('refusals before any write (G580)', () => {
    const cases: [string, RelOpts][] = [
      ['no RELEASE.json', { manifest: null }],
      ['RELEASE.json not JSON', { manifest: '{ not json' }],
      ['version ../x', { manifest: { version: '../x' } }],
      ['version current', { manifest: { version: 'current' } }],
      ['version .current.tmp', { manifest: { version: '.current.tmp' } }],
      ['version with a slash', { manifest: { version: '20261105-aaaaaaaaaaaa/../../x' } }],
      ['version ../<a valid version> (the regex\'s start)', { manifest: { version: '../20261105-aaaaaaaaaaaa' } }],
      ['version with junk in front', { manifest: { version: 'junk20261105-aaaaaaaaaaaa' } }],
      ['version with a newline after', { manifest: { version: '20261105-aaaaaaaaaaaa\n' } }],
      ['pi not x.y.z (a path)', { manifest: { pi: '../../../../bin' } }],
      ['pi not x.y.z (junk around)', { manifest: { pi: 'v1.5.0-x' } }],
      ['RELEASE.json a symlink to a regular file (lstat)', { manifestLink: true }],
    ];
    for (const [what, o] of cases) {
      it(what, async () => {
        const bad = lay(o);
        const h = home({ local: 0o700 });
        const before = snapshot(h.home);
        await refused({ staged: bad.dir, home: h.home }, 'staged');
        assert.equal(snapshot(h.home), before);
        assert.deepEqual(fakeLog(bad), [], 'a probe ran');
      });
    }

    it('staged is not a directory', async () => {
      const h = home();
      await refused({ staged: path.join(ROOT, 'no-such-stage'), home: h.home }, 'staged');
      assert.deepEqual(ls(h.home), []);
    });

    it('a copy failure (an unreadable staged file): step copy, nothing left in the prefix but what was there', async () => {
      const a = lay();
      const bad = lay();
      fs.chmodSync(path.join(bad.dir, 'mod/.claude-plugin/plugin.json'), 0o000);
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const before = snapshot(h.prefix);
      await refused({ staged: bad.dir, home: h.home }, 'copy');
      assert.equal(snapshot(h.prefix), before);
    });

    // Ruling (7d test review 1): install re-checks every link, lexically, on the installed copy.
    const ESCAPE = '../../../../../.config/fleet/accounts';
    const linkCases: [string, Record<string, string>][] = [
      ['a relative link dangling in the stage that lands in fleet\'s config once installed', { 'mod/x': ESCAPE }],
      ['an absolute link', { 'mod/abs': '/etc/hostname' }],
    ];
    for (const [what, links] of linkCases) {
      it(`${what}: refused (copy) before activation, the prefix unchanged`, async () => {
        const a = lay();
        const bad = lay({ links });
        const h = home();
        // The control: from <prefix>/<version>/mod/x the escaping link reaches <home>/.config/fleet/accounts.
        fs.mkdirSync(path.join(h.home, '.config/fleet/accounts'), { recursive: true });
        assert.equal(path.resolve(path.join(h.prefix, bad.version, 'mod'), ESCAPE), path.join(h.home, '.config/fleet/accounts'));
        assert.equal(fs.existsSync(path.join(bad.dir, 'mod/x')), false, 'control: dangling in the stage');
        await install({ staged: a.dir, home: h.home });
        const before = snapshot(h.prefix);
        await refused({ staged: bad.dir, home: h.home }, 'copy');
        assert.equal(snapshot(h.prefix), before);
        assert.deepEqual(fakeLog(bad), [], 'probed a release with an escaping link');
      });
    }

    // 7d implementation review: `up` -> <version>/mod/a, so the kernel resolves `up/..`×6 to <home>/.config/…, while the
    // lexical check (and JS realpath, which collapses `up/..`) lands inside mod/. Ruling: the kernel's realpath, dangling
    // refused.
    const CHAIN = { 'mod/a/b/c/d/e/up': '../../../..', 'mod/a/b/c/d/e/esc': `up/${'../'.repeat(6)}.config/fleet/accounts/owner.token` };
    const kernelCases: [string, Record<string, string>, boolean][] = [
      ['a two-link chain escaping to fleet\'s token (present)', CHAIN, true],
      ['a two-link chain escaping to fleet\'s token (absent, so dangling now)', CHAIN, false],
      ['a dangling link', { 'mod/dangle': 'no-such-file' }, false],
    ];
    for (const [what, links, token] of kernelCases) {
      it(`${what}: refused (copy), the prefix unchanged, no probe`, async () => {
        const a = lay();
        const bad = lay({ links });
        const h = home();
        const tok = path.join(h.home, '.config/fleet/accounts/owner.token');
        if (token) {
          fs.mkdirSync(path.dirname(tok), { recursive: true });
          fs.writeFileSync(tok, 'SECRET');
        }
        if (links === CHAIN) {
          const rel = path.join(h.prefix, bad.version);
          assert.ok(path.resolve(path.join(rel, 'mod/a/b/c/d/e'), CHAIN['mod/a/b/c/d/e/esc']).startsWith(rel + path.sep), 'control: lexically inside');
        }
        await install({ staged: a.dir, home: h.home });
        const before = snapshot(h.prefix);
        await refused({ staged: bad.dir, home: h.home }, 'copy');
        assert.equal(snapshot(h.prefix), before);
        assert.deepEqual(fakeLog(bad), []);
      });
    }

    it('a FIFO in the stage: refused (copy) without hanging, the prefix unchanged', { timeout: 30_000 }, async () => {
      const a = lay();
      const bad = lay();
      assert.equal(spawnSync('/usr/bin/mkfifo', [path.join(bad.dir, 'mod/fifo')]).status, 0);
      const h = home();
      await install({ staged: a.dir, home: h.home });
      const before = snapshot(h.prefix);
      await refused({ staged: bad.dir, home: h.home }, 'copy');
      assert.equal(snapshot(h.prefix), before);
    });
  });

  describe('unitDiffers (G539, O7.4)', () => {
    it('false when ~/.config/systemd/user/fleetd.service is byte-equal; true when it differs; the file never written', async () => {
      const a = lay();
      const h = home();
      const unit = path.join(h.home, '.config/systemd/user/fleetd.service');
      fs.mkdirSync(path.dirname(unit), { recursive: true });
      fs.writeFileSync(unit, UNIT);
      assert.equal((await install({ staged: a.dir, home: h.home })).unitDiffers, false);
      const b = lay({ unit: `${UNIT}MemoryMax=24G\n` });
      assert.equal((await install({ staged: b.dir, home: h.home })).unitDiffers, true);
      assert.equal(fs.readFileSync(unit, 'utf8'), UNIT, 'install wrote the unit');
    });
  });
});

// ---- fleet deploy: stage, the sudo hop, cleanup ----

describe('fleet deploy (7d): stage, then sudo -H -u fleet … install, then cleanup', { skip: SKIP }, () => {
  interface Hop { cmd: string; args: string[]; env: Record<string, string>; releaseThere: boolean }
  function world(o: { sudoStatus?: number; restartStatus?: number; stageFails?: boolean; outTaken?: boolean } = {}) {
    const stageRoot = path.join(ROOT, `root${++n}`);
    fs.mkdirSync(stageRoot);
    fs.mkdirSync(path.join(stageRoot, 'fleet-stage-someone-else'));
    fs.writeFileSync(path.join(stageRoot, 'unrelated.txt'), 'keep');
    const before = ls(stageRoot);
    const hops: Hop[] = [];
    const stages: { o: StageOpts; outExisted: boolean; between: number[] }[] = [];
    const version = `20261105-${'b'.repeat(12)}`;
    const stage = async (so: StageOpts): Promise<{ dir: string; manifest: ReleaseManifest }> => {
      const out = path.resolve(so.out);
      const between: number[] = [];
      for (let d = path.dirname(out); d.startsWith(fs.realpathSync(stageRoot) + path.sep); d = path.dirname(d)) between.push(fs.statSync(d).mode & 0o7777);
      stages.push({ o: so, outExisted: fs.existsSync(out), between });
      if (o.stageFails) throw new StageError('build', 'tsc failed');
      if (o.outTaken) {
        // Someone else's dir at out (a race): 7c refuses it untouched, and deploy must not remove it either.
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'theirs'), 'keep');
        throw new StageError('out', `${out} exists; give a new directory`);
      }
      fs.mkdirSync(out, { recursive: true });
      const manifest = { version } as ReleaseManifest;
      fs.writeFileSync(path.join(out, 'RELEASE.json'), JSON.stringify(manifest));
      return { dir: out, manifest };
    };
    const run: Runner = async (cmd, args, ro) => {
      const stageDir = args.at(-1) ?? '';
      hops.push({ cmd, args: [...args], env: { ...ro.env }, releaseThere: fs.existsSync(path.join(stageDir, 'RELEASE.json')) });
      if (args[1] === '/usr/bin/systemctl') return { status: o.restartStatus ?? 0, stdout: '', stderr: o.restartStatus ? 'Failed to connect to bus\n' : '' };
      return { status: o.sudoStatus ?? 0, stdout: `installed ${version}\nrestart to run it: systemctl --user restart fleetd.service\n`, stderr: o.sudoStatus ? 'install: probe: claude --version\n' : '' };
    };
    const opts = {
      repo: path.join(ROOT, 'some-checkout'), claudeFrom: path.join(ROOT, 'claude'), piFrom: path.join(ROOT, 'pi'),
      allowDirty: true, configDir: path.join(ROOT, 'cfg'), toolDirs: [path.join(ROOT, 'tools'), '/usr/bin'], node: path.join(ROOT, 'node'), stageRoot, stage, run,
    };
    return { stageRoot, before, hops, stages, version, opts };
  }

  it('one sudo hop, by absolute path, argv exact (G582), after the stage finished; env holds no token; the stage removed', async () => {
    const w = world();
    const res = await poisoned(() => deployRelease(w.opts));
    assert.equal(res.version, w.version);
    assert.equal(w.stages.length, 1);
    assert.equal(w.hops.length, 2, 'the install, then the restart');
    const stageDir = path.resolve(w.stages[0]!.o.out);
    const hop = w.hops[0]!;
    assert.equal(hop.cmd, '/usr/bin/sudo');
    assert.deepEqual(hop.args, ['-H', '-u', 'fleet', '--', path.join(stageDir, 'bin/fleet'), 'deploy', 'install', stageDir]);
    assert.ok(hop.releaseThere, 'sudo ran before the stage finished');
    assert.ok(!(SENTINEL in hop.env), 'process.env was spread into sudo\'s env');
    for (const v of Object.values(hop.env)) assert.ok(!v.includes(TOKEN_A) && !v.includes(TOKEN_G), 'a token in sudo\'s env');
    assert.deepEqual(ls(w.stageRoot), w.before, 'the staging dir was left, or something else in the root was touched');
  });

  it('restarts fleetd as the fleet user\'s unit after the install (owner, 2026-11-09), and drops the install\'s own hint', async () => {
    const w = world();
    const res = await poisoned(() => deployRelease(w.opts));
    const hop = w.hops[1]!;
    assert.equal(hop.cmd, '/usr/bin/sudo');
    assert.deepEqual(hop.args, ['--', '/usr/bin/systemctl', '--user', '-M', 'fleet@', 'restart', 'fleetd.service']);
    assert.ok(!(SENTINEL in hop.env));
    assert.equal(res.output, `installed ${w.version}\nrestarted fleetd (sudo systemctl --user -M fleet@ restart fleetd.service)\n`);
  });

  it('a failed restart rejects, naming the installed version and the command to run', async () => {
    const w = world({ restartStatus: 1 });
    await assert.rejects(poisoned(() => deployRelease(w.opts)), (e: unknown) => e instanceof Error
      && e.message.includes(`${w.version} is installed and current, but the restart failed`) && e.message.includes('run: sudo systemctl --user -M fleet@ restart fleetd.service'));
    assert.deepEqual(ls(w.stageRoot), w.before);
  });

  it('the stage got group fleet, the pins and allowDirty as given, and a new out under stageRoot that fleet can reach', async () => {
    const w = world();
    await poisoned(() => deployRelease(w.opts));
    const s = w.stages[0]!;
    assert.equal(s.o.group, 'fleet');
    assert.equal(s.o.allowDirty, true);
    assert.equal(s.o.repo, w.opts.repo);
    assert.equal(s.o.claudeFrom, w.opts.claudeFrom);
    assert.equal(s.o.piFrom, w.opts.piFrom);
    assert.equal(s.o.configDir, w.opts.configDir);
    assert.deepEqual(s.o.toolDirs, w.opts.toolDirs);
    assert.equal(s.o.node, w.opts.node);
    assert.equal(s.outExisted, false, 'out existed: 7c refuses it');
    const out = path.resolve(s.o.out);
    assert.ok(out.startsWith(fs.realpathSync(w.stageRoot) + path.sep) || out.startsWith(w.stageRoot + path.sep), `${out} is not under stageRoot`);
    assert.ok(path.relative(w.stageRoot, out).split(path.sep)[0]!.startsWith('fleet-stage-'), out);
    for (const m of s.between) assert.equal(m & 0o050, 0o050, `a dir between stageRoot and out is ${m.toString(8)}: fleet cannot reach the stage`);
  });

  it('a failing sudo (the install refused) rejects and still removes the stage', async () => {
    const w = world({ sudoStatus: 1 });
    await assert.rejects(poisoned(() => deployRelease(w.opts)));
    assert.equal(w.hops.length, 1);
    assert.deepEqual(ls(w.stageRoot), w.before);
  });

  it('a stage refusing a taken out: deploy removes only what it created (the other dir and its file stay)', async () => {
    const w = world({ outTaken: true });
    await assert.rejects(poisoned(() => deployRelease(w.opts)), (e: unknown) => e instanceof StageError && e.step === 'out');
    assert.equal(w.hops.length, 0);
    const out = path.resolve(w.stages[0]!.o.out);
    assert.equal(fs.readFileSync(path.join(out, 'theirs'), 'utf8'), 'keep', 'deploy removed a dir it did not create');
  });

  it('a failing stage rejects with its StageError, runs no sudo, leaves the root as it was', async () => {
    const w = world({ stageFails: true });
    await assert.rejects(poisoned(() => deployRelease(w.opts)), (e: unknown) => e instanceof StageError && e.step === 'build');
    assert.equal(w.hops.length, 0);
    assert.deepEqual(ls(w.stageRoot), w.before);
  });
});

// ---- CLI ----

describe('CLI: fleet deploy, fleet deploy install (§2.2)', { skip: SKIP }, () => {
  function cli(args: string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync(process.execPath, ['--import', 'tsx', FLEET_CLI, ...args], {
      cwd: REPO, env: { PATH: '/usr/bin:/bin', LANG: 'C', ...env }, encoding: 'utf8', timeout: 60_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it('`fleet deploy install` without a staged dir exits 2 with its usage', () => {
    const h = home();
    const r = cli(['deploy', 'install'], { HOME: h.home });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /fleet deploy install <staged> \[--home <dir>\] \[--no-activate\]/);
    assert.deepEqual(ls(h.home), []);
  });

  it('`fleet deploy --bogus` exits 2 with the usage naming fleet deploy [--allow-dirty] (not "unknown command")', () => {
    const h = home();
    const r = cli(['deploy', '--bogus'], { HOME: h.home });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /fleet deploy \[--allow-dirty\]/);
    assert.doesNotMatch(r.stderr, /unknown command/);
  });

  it('`deploy install <staged> --home <h>` installs, activates and prints the version, the restart and the unit commands', () => {
    const a = lay();
    const h = home();
    const r = cli(['deploy', 'install', a.dir, '--home', h.home], { HOME: path.join(ROOT, 'not-this-home') });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), a.version);
    assert.ok(r.stdout.includes(a.version), r.stdout);
    assert.ok(r.stdout.includes(RESTART), r.stdout);
    assert.match(r.stdout, /daemon-reload/, 'the unit is absent: its install commands are printed');
    assert.equal(fs.existsSync(path.join(ROOT, 'not-this-home')), false);
  });

  it('without --home it installs under $HOME (why the hop is sudo -H)', () => {
    const a = lay();
    const h = home();
    const r = cli(['deploy', 'install', a.dir], { HOME: h.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readlinkSync(path.join(h.prefix, 'current')), a.version);
  });

  it('a byte-equal unit: no unit commands printed', () => {
    const a = lay();
    const h = home();
    fs.mkdirSync(path.join(h.home, '.config/systemd/user'), { recursive: true });
    fs.writeFileSync(path.join(h.home, '.config/systemd/user/fleetd.service'), UNIT);
    const r = cli(['deploy', 'install', a.dir, '--home', h.home], {});
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /daemon-reload/);
    assert.ok(r.stdout.includes(RESTART));
  });

  it('--no-activate: installed, no current', () => {
    const a = lay();
    const h = home();
    const r = cli(['deploy', 'install', a.dir, '--home', h.home, '--no-activate'], {});
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ls(h.prefix), [a.version]);
  });

  it('a probe failure exits 1 and activates nothing', () => {
    const bad = lay({ claudePrints: '2.1.999' });
    const h = home();
    const r = cli(['deploy', 'install', bad.dir, '--home', h.home], {});
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /probe/);
    assert.ok(!fs.existsSync(path.join(h.prefix, 'current')));
  });
});
