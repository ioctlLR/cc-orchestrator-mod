// 7c: `fleet deploy stage`, run as the owner (STEP-7-PLAN §1 "A release", "The seam between the two users"; §2.2;
// §3 7c; G532–G535, G549; DESIGN §2b Deploy, §16 step 7). Everything runs against a fixture repo in a temp dir, a fake
// `claude`, a fake pi release and fake fd/rg: no /var/tmp, no sudo, no network, nothing in the owner's tree.
//
// Seam (new modules; an implementer builds them from this header and manifest.test.ts's):
//   src/deploy/stage.ts
//     export interface RunResult { status: number | null; stdout: string; stderr: string }
//     export type Runner = (cmd: string, args: string[], o: { cwd?: string; env: Record<string, string>; timeoutMs?: number })
//       => Promise<RunResult>;
//       Every process the stage starts goes through it: git, tar (if used), tsc, node-gyp, npm ls, `node -p`, and the
//       --version and `plugin validate` probes. `cmd` is always an absolute path; `env` is built from nothing (never
//       process.env spread), its keys within { PATH, HOME, CLAUDE_CONFIG_DIR }, its PATH, when set, exactly
//       '/usr/bin:/bin'. Never a shell.
//     export const spawnRunner: Runner;                       // the default: child_process.spawn, no shell
//     export interface StageOpts {                            // §2.2, plus configDir (G558)
//       repo: string; out: string; claudeFrom: string; piFrom: string;
//       toolDirs?: string[]; node?: string; group?: string; allowDirty?: boolean; run?: Runner;
//       configDir?: string;                                   // the owner's fleet config dir; default ~/.config/fleet
//     }
//     export type StageStep = 'dirty' | 'esa' | 'claude' | 'pi' | 'tools' | 'out'          // refusals, before any write
//                           | 'export' | 'build' | 'native' | 'deps' | 'link' | 'validate' | 'secret'; // after
//     export class StageError extends Error { readonly step: StageStep }
//     export async function stageRelease(o: StageOpts): Promise<{ dir: string; manifest: ReleaseManifest }>;
//   Tools by absolute path: git `/usr/bin/git`; tsc `<repo>/node_modules/.bin/tsc` (run directly or as `<node> <it>`);
//   node-gyp `/usr/bin/node-gyp` with `rebuild --nodedir=/usr`; npm ls `/usr/bin/npm` (`<node> /usr/bin/npm ls
//   --omit=dev --parseable --all`, or directly); node = o.node (default '/usr/bin/node').
//   The export is `<out>/.export` (git archive of HEAD, the §3 7c path list), with `<out>/.export/node_modules` a
//   symlink to `<repo>/node_modules` while tsc runs; node-gyp runs in `<out>/.export/fleetd`; `.export` is gone at
//   the end.
//
// The fakes here: a recording Runner that answers tsc (writes dist/ under --outDir, else beside the tsconfig, and
// fails like the real one with TS2688 when no node_modules/@types/node is reachable), node-gyp (writes build/ in its
// dir: the .node plus a Makefile and an object file) and npm ls (prints the fixture's dirs, parseable); every other
// call (git, tar, node, the fakes below) really runs, with exactly the cmd, args and env the stage gave. The fake
// `claude` and pi are /usr/bin/node scripts that log their argv, env and path to a file; fd and rg are sh scripts.
// While a stage runs, process.env.PATH starts with a dir whose git, tar, node, npm, tsc, node-gyp, claude, pi, fd,
// fdfind and rg log themselves and exit 99, and process.env holds both fake tokens, NODE_OPTIONS requiring a missing
// file, GIT_DIR at a decoy repo, GIT_CONFIG_COUNT/KEY_0/VALUE_0 (core.bare=true) and npm_config_userconfig.
//
// Rules pinned, with sources:
//   - refusals, each a StageError naming its step, before anything is written (`out` never created, no export, tsc,
//     node-gyp or npm ls call): a dirty tracked tree (modified or staged) without allowDirty, while untracked files
//     are not dirty; VENDORED.json missing, dirty or at another commit than config.esa_commit; claudeFrom missing or
//     its --version (run under env {}) not MEASURED_CLAUDE_VERSION; pi's --version (under PATH=/usr/bin:/bin) not
//     config.pi_version or piFrom missing; no fd/fdfind or no rg in toolDirs, the message naming
//     `sudo apt install fd-find`; `out` exists, even empty or as a dangling symlink, and is left as it was [§3 7c;
//     G532, G535, G549].
//   - tools by absolute path, never from PATH; children's env built from nothing: every call's and every fake's env
//     keys within { PATH, HOME, CLAUDE_CONFIG_DIR } under the poisoned environment; npm runs only `ls`, node-gyp only
//     `rebuild` [§3 7c "tools by path"; §0 Node 24; 7c test review try 1].
//   - the layout: exactly RELEASE.json, bin, fleetd, node_modules, mod, pi, systemd, config.example at the top;
//     fleetd/ exactly dist, assets, bin, build, package.json; build/ exactly Release/fleet_native.node, the one
//     node-gyp built in the export (not the checkout's); dist/ is tsc's fresh output (no stale checkout dist/); bin/
//     the pinned claude (a copy) and the three shims as `../fleetd/bin/<x>` links; pi in ESA's managed-install
//     layout, so ESA's own resolvePi and hostTool find pi, fd and rg in the release; fdfind staged as fd [§1; §3 7c
//     steps; G533; §0 "How ESA finds pi, fd and rg"].
//   - HEAD only: with allowDirty, a modified tracked file is staged at its HEAD content; untracked and ignored files
//     (mod/.claude-plugin/types) are not staged [G532; §3 7c "git archive HEAD"].
//   - node_modules: exactly the dirs npm ls lists, at their relative paths, less the root and node_modules/fleetd;
//     no .bin, no dev package, no unlisted nested package; ESA with its VENDORED.json and without its test/ [§3 7c
//     steps; §0 production tree; G533 "no dev tools", "no test/" covering dependencies too (ruling, 7c review)].
//   - the pins are copies: claudeFrom given as a symlink (as ~/.local/bin/claude is) and fd as a link to fdfind come
//     out as regular files [§0 "claude and pi are relocatable"; G535].
//   - no .git, no fleetd/test, no docs, no scripts/, no .export [§3 7c secret bullet; G533].
//   - modes: every dir 0750 (the root too), every file 0640, or 0750 when its source was executable, whatever the
//     umask; with `group`, every entry's group is it [§3 7c; G534].
//   - every symlink in the stage is relative and resolves inside it: `fleet` cannot read the owner's tree [§0
//     "Neither user can read the other's tree"; G560]. A link whose target is absolute, or that escapes the release
//     after resolution, fails the stage with step 'link', naming the link: from node_modules, from the pi release, and
//     a committed one under mod/ that git archive exports [ruling, 7c test review try 1].
//   - the secret scan: a staged file holding the content of the owner's router.key or of an accounts/*.token or
//     *.github file, or the repo's or the config dir's absolute path, fails the stage (step 'secret'), from whichever
//     source it came (the export, node_modules, pi), mid-line too; empty and whitespace-only secret files are ignored
//     (the stage still passes); token shapes alone (`sk-ant-oat01-`, `ghp_…`) are not refused [§3 7c; G534 "nothing
//     in it is secret"; G558].
//   - `claude plugin validate <out>/mod` runs with the staged bin/claude under { HOME: <tmp>, CLAUDE_CONFIG_DIR:
//     <tmp>/cc, PATH: '/usr/bin:/bin' }, HOME neither the owner's nor inside the stage; a failing validate fails the
//     stage (step 'validate') [§3 7c; CLAUDE.md Working rules].
//   - a stage that fails after creating `out` removes it, and the repo (its node_modules too, linked from the
//     export) is unchanged [G559]. Failure rows for export, build, native, deps, link, validate, secret.
//   - RELEASE.json: every §2.2 field; version = releaseVersion(HEAD, staged_at); node and node_abi from running
//     o.node (default /usr/bin/node), not the stage's own process (a fake node printing v22.99.0 / ABI 999 shows it);
//     schema_version = SCHEMA_VERSION [§2.2; §3 7c manifest; G535, G538].
//   - the stage only reads the owner's tree: the fixture repo's files are unchanged after it [§1 "The seam between the
//     two users"].
//   - CLI: `fleet deploy stage` without --out exits 2 with the usage naming `fleet deploy stage --out <dir>` [§2.2 CLI].
//
// G558–G560 (accepted, STEP-7-PLAN §6): G558 the scan is by the content of the owner's secret files (configDir)
// and two paths, not by a token shape: fleetd's own source holds `sk-ant-oat01-` (src/cli/token-set.ts:24) and the
// `sk-ant-` regexes (src/anthropic/redact.ts), so a shape scan would refuse every real release. G559 a failed stage
// removes its `out` (a group-readable half-tree). G560 symlinks are copied verbatim (fs.cpSync rewrites a relative
// link to an absolute one into the source unless `verbatimSymlinks`), so pi's `.bin/pi` stays inside the release.
//
// The real tsc build, the real addon build, `npm ls` on the real tree and the real `claude plugin validate` are 7d's
// integration (test/integration/deploy.int.test.ts), which stages this repo's HEAD.
//
// Run: `PATH=/usr/bin:$PATH node --import tsx --test test/deploy/stage.test.ts` from fleetd/.
// Fails today: src/deploy/stage.ts and src/deploy/manifest.ts do not exist, so the file does not load.

import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpDir } from '../helpers/tmp.ts';
import { sh } from '../helpers/git-repo.ts';
import { StageError, stageRelease, type Runner, type StageOpts } from '../../src/deploy/stage.ts';
import { releaseVersion, type ReleaseManifest } from '../../src/deploy/manifest.ts';
import { MEASURED_CLAUDE_VERSION } from '../../src/anthropic/version.ts';
import { SCHEMA_VERSION } from '../../src/store/migrate.ts';

const NODE = '/usr/bin/node';
const FLEETD = path.resolve(import.meta.dirname, '..', '..');
const REPO = path.dirname(FLEETD);
const FLEET_CLI = path.join(FLEETD, 'src', 'cli', 'fleet.ts');
const TOKEN_A = 'sk-ant-oat01-FAKE-test-token';
const TOKEN_G = 'ghp-FAKE-test-token';
const ROUTER_KEY = 'router-FAKE-test-key-7c';
const ESA_PIN = '0123456789abcdef0123456789abcdef01234567';
const PI_V = '1.5.0';
const SHIMS = ['fleetd', 'fleet', 'git-remote-fleet'] as const;

const SKIP = !fs.existsSync(NODE) ? `${NODE} is absent (the fake claude and pi run on it)`
  : !fs.existsSync('/usr/bin/git') ? '/usr/bin/git is absent' : false;

// ---- the fixture world ----

const ROOT = fs.realpathSync(tmpDir('fleetd-stage-'));
let worldN = 0;

// The poisoned PATH dir: every name logs itself and exits 99.
const POISON = path.join(ROOT, 'poison');
const POISON_LOG = path.join(ROOT, 'poison.log');

function exe(file: string, body: string, mode = 0o755): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
  fs.chmodSync(file, mode);
}

/** A /usr/bin/node script that appends { who, self, argv, env, cwd } to `log`, then runs `tail` (JS). */
function nodeFake(who: string, log: string, tail: string, shebang = `#!${NODE}`): string {
  return `${shebang}
const fs = process.getBuiltinModule('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who: ${JSON.stringify(who)}, self: process.argv[1], argv, env: process.env, cwd: process.cwd() }) + '\\n');
${tail}
`;
}

interface WorldOpts {
  tracked?: Record<string, string>;        // extra or replaced tracked files
  vendored?: Record<string, unknown> | null; // VENDORED.json; null = absent
  claudeVersion?: string | null;           // null = no claudeFrom file
  piVersion?: string | null;               // null = no piFrom dir
  fd?: 'fd' | 'fdfind' | null;
  rg?: boolean;
  zodExtra?: string;                       // appended to node_modules/zod/index.js
  piExtra?: string;                        // a file in the pi release with this content
  noTypes?: boolean;                       // no node_modules/@types/node: the real tsc fails with TS2688
  omit?: string[];                         // tracked files left out
  trackedLinks?: Record<string, string>;   // committed symlinks (rel → target)
  nmLinks?: Record<string, string>;        // symlinks under node_modules (rel → target; @@ROOT@@ = the world's root)
  piLinks?: Record<string, string>;        // symlinks under piFrom (rel → target)
  claudeLink?: boolean;                    // claudeFrom is a relative symlink to the versions file
  fdLink?: boolean;                        // toolDir holds fdfind and fd -> fdfind
  npmFail?: boolean;                       // the fake npm ls fails
}

interface World {
  root: string; repo: string; out: string; claudeFrom: string; piFrom: string; toolDir: string; configDir: string;
  log: string; head: string;
}

const BASE_TRACKED = (): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'fixture', private: true, workspaces: ['fleetd'], config: { esa_commit: ESA_PIN, pi_version: PI_V } }, null, 2),
  '.npmrc': 'nodedir=/usr\n',
  '.gitignore': 'node_modules/\nfleetd/dist/\nfleetd/build/\nmod/.claude-plugin/types/\n',
  'DESIGN.md': '# the design (a doc: never staged)\n',
  'scripts/vendor-esa.mjs': '// a dev script: never staged\n',
  'fleetd/package.json': JSON.stringify({ name: 'fleetd', type: 'module' }),
  'fleetd/tsconfig.json': '{ "compilerOptions": { "noEmit": true } }\n',
  'fleetd/tsconfig.build.json': '{ "extends": "./tsconfig.json", "compilerOptions": { "noEmit": false, "rootDir": "src", "outDir": "dist" }, "include": ["src"] }\n',
  'fleetd/binding.gyp': fs.readFileSync(path.join(FLEETD, 'binding.gyp'), 'utf8'),
  'fleetd/native/fleet_native.c': '/* the addon */\n',
  'fleetd/src/main.ts': 'export const main = 1;\n',
  'fleetd/src/cli/fleet.ts': 'export const fleet = 1;\n',
  'fleetd/assets/forwarder.mjs': '// forwarder\n',
  'fleetd/test/a.test.ts': '// a test: never staged\n',
  'mod/.claude-plugin/plugin.json': '{ "name": "fleet" }\n',
  'mod/hooks/index.ts': 'export const hooks = "HEAD";\n',
  // Token shapes alone are not secrets (G558): fleetd's own source holds them.
  'mod/shapes.md': `sk-ant-oat01- is the prefix; ghp_${'A'.repeat(36)} a GitHub shape\n`,
  'config.example/policy.json': '{}\n',
  'systemd/fleetd.service': '[Unit]\nDescription=fleetd\n',
});
const TRACKED_EXEC = ['fleetd/assets/git-hooks/pre-receive', ...SHIMS.map((s) => `fleetd/bin/${s}`)];

function world(o: WorldOpts = {}): World {
  const root = path.join(ROOT, `w${++worldN}`);
  const repo = path.join(root, 'repo');
  const log = path.join(root, 'fakes.log');
  fs.mkdirSync(repo, { recursive: true });

  // Tracked: the §3 7c archive set, plus things that must not be staged.
  const tracked: Record<string, string> = { ...BASE_TRACKED(), ...o.tracked };
  for (const rel of o.omit ?? []) delete tracked[rel];
  for (const [rel, body] of Object.entries(tracked)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), body, { mode: 0o664 });
  }
  exe(path.join(repo, 'fleetd/assets/git-hooks/pre-receive'), '#!/bin/sh\nexit 0\n', 0o775);
  for (const s of SHIMS) exe(path.join(repo, 'fleetd/bin', s), fs.readFileSync(path.join(FLEETD, 'bin', s), 'utf8'), 0o775);
  for (const [rel, target] of Object.entries(o.trackedLinks ?? {})) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(repo, rel));
  }
  sh(repo, ['init', '-q', '-b', 'main']);
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'fixture']);
  const head = sh(repo, ['rev-parse', 'HEAD']);

  // Untracked and ignored: none of it may reach the stage, except what npm ls lists.
  fs.writeFileSync(path.join(repo, 'mod/untracked.txt'), 'untracked\n');
  fs.mkdirSync(path.join(repo, 'mod/.claude-plugin/types'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'mod/.claude-plugin/types/engine.d.ts'), '// laid by the engine\n');
  fs.mkdirSync(path.join(repo, 'fleetd/dist'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'fleetd/dist/stale.js'), '// a stale checkout build\n');
  fs.mkdirSync(path.join(repo, 'fleetd/build/Release'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'fleetd/build/Release/fleet_native.node'), 'CHECKOUT-ADDON');
  const nm = path.join(repo, 'node_modules');
  const put = (rel: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(nm, rel)), { recursive: true });
    fs.writeFileSync(path.join(nm, rel), body);
  };
  put('zod/package.json', '{ "name": "zod" }');
  put('zod/index.js', `export const z = 1;\n${o.zodExtra ?? ''}`);
  put('zod/node_modules/devonly/package.json', '{ "name": "devonly" }'); // not listed by npm ls
  put('external-subagents/package.json', '{ "name": "external-subagents" }');
  put('external-subagents/dist/index.js', 'export {};\n');
  put('external-subagents/node_modules/eventsource/package.json', '{ "name": "eventsource" }'); // listed, nested
  put('external-subagents/test/fake-router.ts', '// ESA\'s vendored test helper: never staged\n');
  if (o.npmFail) put('.npm-ls-fail', '');
  for (const [rel, target] of Object.entries(o.nmLinks ?? {})) fs.symlinkSync(target.replaceAll('@@ROOT@@', root), path.join(nm, rel));
  if (o.vendored !== null) {
    put('external-subagents/VENDORED.json', JSON.stringify(o.vendored ?? { commit: ESA_PIN, dirty: false, at: '2026-11-05T00:00:00.000Z', source_dirty: false }));
  }
  put('typescript/bin/tsc', '#!/usr/bin/env node\nprocess.exit(96);\n');
  if (!o.noTypes) put('@types/node/package.json', '{ "name": "@types/node" }');
  fs.mkdirSync(path.join(nm, '.bin'));
  fs.symlinkSync('../typescript/bin/tsc', path.join(nm, '.bin/tsc'));
  fs.symlinkSync('../fleetd', path.join(nm, 'fleetd')); // the workspace link: skipped, never followed

  // The owner's pins: claude, a pi release (0700, as the owner's is), fd/rg.
  const claudeFile = path.join(root, 'owner/claude/versions', MEASURED_CLAUDE_VERSION);
  const claudeFrom = o.claudeLink ? path.join(root, 'owner/bin/claude') : claudeFile;
  if (o.claudeLink) {
    fs.mkdirSync(path.dirname(claudeFrom), { recursive: true });
    fs.symlinkSync(`../claude/versions/${MEASURED_CLAUDE_VERSION}`, claudeFrom);
  }
  if (o.claudeVersion !== null) {
    exe(claudeFile, nodeFake('claude', log, `
if (argv[0] === '--version') { console.log(${JSON.stringify(`${o.claudeVersion ?? MEASURED_CLAUDE_VERSION} (Claude Code)`)}); process.exit(0); }
if (argv[0] === 'plugin' && argv[1] === 'validate') process.exit(fs.existsSync(argv[2] + '/FAIL-VALIDATE') ? 1 : 0);
process.exit(3);`));
  }
  const piFrom = path.join(root, 'owner/pi/install/releases', PI_V);
  if (o.piVersion !== null) {
    const cli = path.join(piFrom, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
    // `env node`, as the real one: under a PATH not fixed to /usr/bin:/bin it finds the poisoned node.
    exe(cli, nodeFake('pi', log, `if (argv[0] === '--version') { console.log(${JSON.stringify(o.piVersion ?? PI_V)}); process.exit(0); }\nprocess.exit(3);`, '#!/usr/bin/env node'));
    fs.writeFileSync(path.join(piFrom, 'package.json'), '{ "name": "pi-release" }', { mode: 0o664 });
    fs.mkdirSync(path.join(piFrom, 'node_modules/.bin'));
    fs.symlinkSync('../@earendil-works/pi-coding-agent/dist/bundle/cli.js', path.join(piFrom, 'node_modules/.bin/pi'));
    for (const [rel, target] of Object.entries(o.piLinks ?? {})) fs.symlinkSync(target, path.join(piFrom, rel));
    if (o.piExtra !== undefined) fs.writeFileSync(path.join(piFrom, 'node_modules/@earendil-works/pi-coding-agent/README.md'), o.piExtra);
    fs.chmodSync(piFrom, 0o700);
  }
  const toolDir = path.join(root, 'tools');
  fs.mkdirSync(toolDir);
  if (o.fd !== null) exe(path.join(toolDir, o.fd ?? 'fdfind'), '#!/bin/sh\necho "fdfind 10.2.0"\n');
  if (o.fdLink) fs.symlinkSync('fdfind', path.join(toolDir, 'fd'));
  if (o.rg !== false) exe(path.join(toolDir, 'rg'), '#!/bin/sh\necho "ripgrep 14.1.1"\necho\necho "features:+pcre2"\n');

  // The owner's config dir and its secrets (G558).
  const configDir = path.join(root, 'owner/config/fleet');
  fs.mkdirSync(path.join(configDir, 'accounts'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'router.key'), `${ROUTER_KEY}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(configDir, 'accounts/owner.token'), `${TOKEN_A}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(configDir, 'accounts/owner.github'), `${TOKEN_G}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(configDir, 'accounts/owner.json'), '{}\n');
  // Empty and whitespace-only secret files: empty needles, which must not match every file (G558).
  fs.writeFileSync(path.join(configDir, 'accounts/empty.github'), '', { mode: 0o600 });
  fs.writeFileSync(path.join(configDir, 'accounts/blank.token'), ' \n\t\n', { mode: 0o600 });

  return { root, repo, out: path.join(root, 'out'), claudeFrom, piFrom, toolDir, configDir, log, head };
}

// ---- the recording runner ----

interface Call { cmd: string; args: string[]; cwd?: string; env: Record<string, string> }
interface Fakes { tsconfig?: string; gypDir?: string; nodeModulesLinked?: boolean }

/** The script a call runs: args[0] when cmd is a node (o.node may be a fake) and args[0] a path, else cmd. */
function toolOf(c: Call): { tool: string; rest: string[] } {
  return path.basename(c.cmd) === 'node' && c.args[0] !== undefined && path.isAbsolute(c.args[0]) ? { tool: c.args[0], rest: c.args.slice(1) } : { tool: c.cmd, rest: c.args };
}
const isNpm = (c: Call): boolean => path.basename(toolOf(c).tool) === 'npm';
const isTsc = (c: Call): boolean => path.basename(toolOf(c).tool) === 'tsc';
const isGyp = (c: Call): boolean => path.basename(toolOf(c).tool) === 'node-gyp';
const isNpmLs = (c: Call): boolean => path.basename(toolOf(c).tool) === 'npm' && toolOf(c).rest.includes('ls');
const isArchive = (c: Call): boolean => path.basename(c.cmd) === 'git' && c.args.includes('archive');

function flag(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1];
      if (args[i]!.startsWith(`${n}=`)) return args[i]!.slice(n.length + 1);
    }
  }
  return undefined;
}

function recorder(): { calls: Call[]; fakes: Fakes; run: Runner } {
  const calls: Call[] = [];
  const fakes: Fakes = {};
  const run: Runner = async (cmd, args, o) => {
    const c: Call = { cmd, args: [...args], ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), env: { ...o.env } };
    calls.push(c);
    if (!path.isAbsolute(cmd)) return { status: 127, stdout: '', stderr: `recorder: ${cmd} is not an absolute path` };
    const cwd = o.cwd ?? process.cwd();
    const { rest } = toolOf(c);
    if (isTsc(c)) {
      const p = flag(rest, '-p', '--project');
      if (p === undefined) return { status: 1, stdout: '', stderr: 'fake tsc: no -p' };
      const tsconfig = path.resolve(cwd, p);
      fakes.tsconfig = tsconfig;
      const dir = path.dirname(tsconfig);
      if (!fs.existsSync(path.join(dir, 'src', 'main.ts'))) return { status: 2, stdout: '', stderr: 'fake tsc: no src/main.ts beside the tsconfig' };
      const types = [path.join(dir, 'node_modules/@types/node'), path.join(dir, '../node_modules/@types/node')];
      if (!types.some((t) => fs.existsSync(t))) return { status: 2, stdout: "error TS2688: Cannot find type definition file for 'node'.\n", stderr: '' };
      fakes.nodeModulesLinked = fs.lstatSync(path.join(dir, '../node_modules'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
      const outDir = path.resolve(cwd, flag(rest, '--outDir') ?? path.join(dir, 'dist'));
      for (const f of ['main.js', 'cli/fleet.js', 'cli/git-remote-fleet.js']) {
        fs.mkdirSync(path.dirname(path.join(outDir, f)), { recursive: true });
        fs.writeFileSync(path.join(outDir, f), `// emitted ${f}\nexport {};\n`);
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    if (isGyp(c)) {
      const dir = path.resolve(cwd, flag(rest, '-C', '--directory') ?? '.');
      fakes.gypDir = dir;
      if (!fs.existsSync(path.join(dir, 'binding.gyp'))) return { status: 1, stdout: '', stderr: 'gyp: binding.gyp not found' };
      if (fs.existsSync(path.join(dir, 'native', 'BROKEN'))) return { status: 1, stdout: '', stderr: 'gyp: make failed' };
      fs.mkdirSync(path.join(dir, 'build/Release/obj.target/fleet_native/native'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'build/Makefile'), `# built in ${dir}\n`);
      fs.writeFileSync(path.join(dir, 'build/Release/obj.target/fleet_native/native/fleet_native.o'), 'OBJ');
      fs.writeFileSync(path.join(dir, 'build/Release/fleet_native.node'), 'ADDON-BUILT-IN-EXPORT', { mode: 0o755 });
      return { status: 0, stdout: 'gyp info ok\n', stderr: '' };
    }
    if (isNpmLs(c)) {
      if (fs.existsSync(path.join(cwd, 'node_modules/.npm-ls-fail'))) return { status: 1, stdout: '', stderr: 'npm ERR! missing: left-pad@1.0.0\n' };
      const lines = ['', 'node_modules/zod', 'node_modules/external-subagents', 'node_modules/external-subagents/node_modules/eventsource', 'node_modules/fleetd']
        .map((r) => (r === '' ? cwd : path.join(cwd, r)));
      return { status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      const t = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('error', (e) => { clearTimeout(t); resolve({ status: 127, stdout, stderr: String(e) }); });
      child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
    });
  };
  return { calls, fakes, run };
}

function opts(w: World, r: { run: Runner }, extra: Partial<StageOpts> = {}): StageOpts {
  return { repo: w.repo, out: w.out, claudeFrom: w.claudeFrom, piFrom: w.piFrom, toolDirs: [w.toolDir], configDir: w.configDir, run: r.run, ...extra };
}

const DECOY = path.join(ROOT, 'decoy-repo');
/** The keys a child's env may hold (the validate line needs all three; the rest need at most PATH). */
const ENV_KEYS = new Set(['PATH', 'HOME', 'CLAUDE_CONFIG_DIR']);

/** stageRelease under a poisoned PATH and environment (both fake tokens included) and umask 002; restored after. */
async function stage(o: StageOpts): Promise<{ dir: string; manifest: ReleaseManifest }> {
  const poison: Record<string, string> = {
    PATH: `${POISON}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    ANTHROPIC_API_KEY: TOKEN_A,
    GH_TOKEN: TOKEN_G,
    NODE_OPTIONS: '--require /nonexistent/poison.cjs',
    GIT_DIR: path.join(DECOY, '.git'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.bare',
    GIT_CONFIG_VALUE_0: 'true',
    npm_config_userconfig: path.join(ROOT, 'poison.npmrc'),
  };
  const saved = Object.fromEntries(Object.keys(poison).map((k) => [k, process.env[k]]));
  const mask = process.umask(0o002);
  Object.assign(process.env, poison);
  try {
    return await stageRelease(o);
  } finally {
    process.umask(mask);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

interface Logged { who: string; self: string; argv: string[]; env: Record<string, string>; cwd: string }
function fakeLog(w: World): Logged[] {
  try {
    return fs.readFileSync(w.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Logged);
  } catch {
    return [];
  }
}

function poisonLines(): string[] {
  try {
    return fs.readFileSync(POISON_LOG, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

interface Entry { rel: string; abs: string; st: fs.Stats }
function walk(dir: string): Entry[] {
  const out: Entry[] = [];
  const go = (rel: string): void => {
    const abs = path.join(dir, rel);
    const st = fs.lstatSync(abs);
    out.push({ rel, abs, st });
    if (st.isDirectory()) for (const n of fs.readdirSync(abs).sort()) go(rel === '' ? n : path.join(rel, n));
  };
  go('');
  return out;
}

/** Paths, sizes and mtimes of the repo outside .git (git status may refresh .git/index). */
function snapshot(repo: string): string {
  return walk(repo).filter((e) => e.rel !== '.git' && !e.rel.startsWith(`.git${path.sep}`))
    .map((e) => `${e.rel} ${e.st.mode.toString(8)} ${e.st.isSymbolicLink() ? fs.readlinkSync(e.abs) : e.st.size} ${e.st.mtimeMs}`).join('\n');
}

const ls = (p: string): string[] => fs.readdirSync(p).sort();

async function refused(w: World, step: string, o: Partial<StageOpts> = {}, msg?: RegExp): Promise<ReturnType<typeof recorder>> {
  const r = recorder();
  await assert.rejects(stage(opts(w, r, o)), (e: unknown) => {
    assert.ok(e instanceof StageError, `not a StageError: ${String(e)}`);
    assert.equal(e.step, step, `step ${e.step}: ${e.message}`);
    if (msg) assert.match(e.message, msg);
    for (const t of [TOKEN_A, TOKEN_G, ROUTER_KEY]) assert.ok(!e.message.includes(t), 'a secret in the error');
    return true;
  });
  return r;
}

function assertNothingBuilt(r: ReturnType<typeof recorder>, w: World): void {
  assert.equal(fs.existsSync(w.out), false, 'out was created');
  const built = r.calls.filter((c) => isTsc(c) || isGyp(c) || isNpmLs(c) || isArchive(c));
  assert.deepEqual(built, [], 'an export or build step ran before the refusal');
}

before(() => {
  for (const n of ['git', 'tar', 'node', 'npm', 'tsc', 'node-gyp', 'claude', 'pi', 'fd', 'fdfind', 'rg', 'cp']) {
    exe(path.join(POISON, n), `#!/bin/sh\necho "$0 $*" >> '${POISON_LOG}'\nexit 99\n`);
  }
  fs.mkdirSync(DECOY);
  sh(DECOY, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(ROOT, 'poison.npmrc'), 'omit=\ninclude=dev\n');
});

describe('fleet deploy stage (7c)', { skip: SKIP }, () => {
  it('control: under the poisoned PATH, `git` and `node` resolve to the poison', () => {
    const env = { PATH: `${POISON}:/usr/bin:/bin` };
    assert.equal(spawnSync('/bin/sh', ['-c', 'git --version'], { env }).status, 99);
    assert.equal(spawnSync('/bin/sh', ['-c', 'node --version'], { env }).status, 99);
    fs.rmSync(POISON_LOG, { force: true });
  });

  describe('a stage of the fixture', () => {
    let w: World;
    let r: ReturnType<typeof recorder>;
    let res: { dir: string; manifest: ReleaseManifest };
    let t0 = 0;
    let t1 = 0;
    let before0 = '';

    before(async () => {
      w = world();
      r = recorder();
      before0 = snapshot(w.repo);
      t0 = Date.now();
      res = await stage(opts(w, r));
      t1 = Date.now();
    });

    it('returns out and the manifest RELEASE.json holds', () => {
      assert.equal(res.dir, w.out);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.out, 'RELEASE.json'), 'utf8')), res.manifest);
    });

    it('lays exactly the release tree (G533)', () => {
      assert.deepEqual(ls(w.out), ['RELEASE.json', 'bin', 'config.example', 'fleetd', 'mod', 'node_modules', 'pi', 'systemd']);
      assert.deepEqual(ls(path.join(w.out, 'fleetd')), ['assets', 'bin', 'build', 'dist', 'package.json']);
      assert.deepEqual(walk(path.join(w.out, 'fleetd/build')).filter((e) => !e.st.isDirectory()).map((e) => e.rel), [path.join('Release', 'fleet_native.node')]);
      assert.equal(fs.readFileSync(path.join(w.out, 'fleetd/build/Release/fleet_native.node'), 'utf8'), 'ADDON-BUILT-IN-EXPORT', 'the addon is rebuilt, not the checkout\'s');
      assert.deepEqual(walk(path.join(w.out, 'fleetd/dist')).filter((e) => !e.st.isDirectory()).map((e) => e.rel).sort(),
        ['cli/fleet.js', 'cli/git-remote-fleet.js', 'main.js'].map((f) => f.split('/').join(path.sep)), 'dist is the fresh build only');
      for (const s of SHIMS) {
        assert.equal(fs.readFileSync(path.join(w.out, 'fleetd/bin', s), 'utf8'), fs.readFileSync(path.join(FLEETD, 'bin', s), 'utf8'));
      }
      assert.ok(fs.statSync(path.join(w.out, 'fleetd/assets/git-hooks/pre-receive')).isFile());
      assert.ok(fs.statSync(path.join(w.out, 'mod/.claude-plugin/plugin.json')).isFile());
      assert.ok(fs.statSync(path.join(w.out, 'config.example/policy.json')).isFile());
      assert.ok(fs.statSync(path.join(w.out, 'systemd/fleetd.service')).isFile());
    });

    it('stages nothing beyond it: no .git, tests, docs, scripts, ignored or untracked files, .export', () => {
      const rels = walk(w.out).map((e) => e.rel);
      for (const bad of ['.export', 'DESIGN.md', 'scripts', 'package.json', '.npmrc', 'fleetd/test', 'fleetd/src', 'fleetd/native',
        'fleetd/binding.gyp', 'fleetd/tsconfig.json', 'fleetd/tsconfig.build.json', 'fleetd/dist/stale.js', 'mod/untracked.txt', 'mod/.claude-plugin/types']) {
        assert.ok(!rels.includes(bad.split('/').join(path.sep)), `${bad} was staged`);
      }
      assert.ok(!rels.some((p) => path.basename(p) === '.git'), 'a .git was staged');
      assert.ok(!rels.includes(path.join('node_modules', 'external-subagents', 'test')), 'ESA\'s test/ was staged');
    });

    it('node_modules: exactly the listed dirs, less the root and the workspace link; ESA with VENDORED.json', () => {
      const nm = path.join(w.out, 'node_modules');
      assert.deepEqual(ls(nm), ['external-subagents', 'zod']);
      assert.deepEqual(ls(path.join(nm, 'zod')), ['index.js', 'package.json'], 'an unlisted nested package came along');
      assert.deepEqual(ls(path.join(nm, 'external-subagents/node_modules')), ['eventsource']);
      assert.equal(fs.readFileSync(path.join(nm, 'external-subagents/VENDORED.json'), 'utf8'),
        fs.readFileSync(path.join(w.repo, 'node_modules/external-subagents/VENDORED.json'), 'utf8'));
      for (const d of ['zod', 'external-subagents']) assert.ok(fs.lstatSync(path.join(nm, d)).isDirectory(), `${d} is not a real dir`);
    });

    it('bin/: the pinned claude as a copy, the three shims as ../fleetd/bin links', () => {
      const claude = fs.lstatSync(path.join(w.out, 'bin/claude'));
      assert.ok(claude.isFile(), 'bin/claude is not a regular file');
      assert.ok(fs.readFileSync(path.join(w.out, 'bin/claude')).equals(fs.readFileSync(w.claudeFrom)));
      for (const s of SHIMS) assert.equal(fs.readlinkSync(path.join(w.out, 'bin', s)), `../fleetd/bin/${s}`);
      assert.deepEqual(ls(path.join(w.out, 'bin')), ['claude', ...SHIMS].sort());
    });

    it('pi in ESA\'s managed-install layout: ESA\'s own resolvePi and hostTool find pi, fd and rg in the release', async () => {
      const install = path.join(w.out, 'pi/install');
      assert.equal(fs.readFileSync(path.join(install, 'current-version'), 'utf8').trim(), PI_V);
      const esa = await import(pathToFileURL(path.join(REPO, 'node_modules/external-subagents/dist/pi.js')).href);
      const pi = esa.resolvePi({ pi: { install_dir: install } }) as { bin: string };
      assert.equal(pi.bin, path.join(install, 'releases', PI_V, 'node_modules/.bin/pi'));
      assert.ok(fs.realpathSync(pi.bin).startsWith(w.out + path.sep), 'pi resolves outside the release');
      assert.equal(esa.hostTool('fd', install, ''), fs.realpathSync(path.join(w.out, 'pi/bin/fd')));
      assert.equal(esa.hostTool('rg', install, ''), fs.realpathSync(path.join(w.out, 'pi/bin/rg')));
      assert.deepEqual(ls(path.join(w.out, 'pi/bin')), ['fd', 'rg']);
      assert.ok(fs.readFileSync(path.join(w.out, 'pi/bin/fd')).equals(fs.readFileSync(path.join(w.toolDir, 'fdfind'))), 'fd is not fdfind\'s copy');
    });

    it('every symlink is relative and resolves inside the stage (G560)', () => {
      const links = walk(w.out).filter((e) => e.st.isSymbolicLink());
      assert.ok(links.length >= 4, 'expected the shim links and pi\'s .bin/pi');
      for (const l of links) {
        const t = fs.readlinkSync(l.abs);
        assert.ok(!path.isAbsolute(t), `${l.rel} -> ${t} is absolute`);
        assert.ok(fs.realpathSync(l.abs).startsWith(w.out + path.sep), `${l.rel} -> ${t} leaves the stage`);
      }
    });

    it('modes: dirs 0750, files 0640 or 0750 when executable, under umask 002 (G534)', () => {
      const exec = new Set(['bin/claude', 'pi/bin/fd', 'pi/bin/rg', 'fleetd/assets/git-hooks/pre-receive', 'fleetd/build/Release/fleet_native.node',
        ...SHIMS.map((s) => `fleetd/bin/${s}`), `pi/install/releases/${PI_V}/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`].map((p) => p.split('/').join(path.sep)));
      const plain = new Set(['RELEASE.json', 'fleetd/package.json', 'mod/hooks/index.ts', 'node_modules/zod/index.js', 'pi/install/current-version',
        `pi/install/releases/${PI_V}/package.json`, 'fleetd/dist/main.js'].map((p) => p.split('/').join(path.sep)));
      for (const e of walk(w.out)) {
        if (e.st.isSymbolicLink()) continue;
        const m = e.st.mode & 0o7777;
        if (e.st.isDirectory()) assert.equal(m, 0o750, `${e.rel || '<out>'} is ${m.toString(8)}`);
        else if (exec.has(e.rel)) assert.equal(m, 0o750, `${e.rel} is ${m.toString(8)}`);
        else if (plain.has(e.rel)) assert.equal(m, 0o640, `${e.rel} is ${m.toString(8)}`);
        else assert.ok(m === 0o640 || m === 0o750, `${e.rel} is ${m.toString(8)}`);
      }
    });

    it('RELEASE.json: every §2.2 field, the node fields from /usr/bin/node', () => {
      const m = res.manifest;
      assert.deepEqual(Object.keys(m).sort(), ['claude', 'commit', 'esa_commit', 'fd', 'node', 'node_abi', 'pi', 'rg', 'schema_version', 'staged_at', 'version'].sort());
      assert.equal(m.commit, w.head);
      const at = Date.parse(m.staged_at);
      assert.ok(at >= t0 - 1000 && at <= t1 + 1000, `staged_at ${m.staged_at}`);
      assert.equal(new Date(at).toISOString(), m.staged_at, 'staged_at is ISO');
      assert.equal(m.version, releaseVersion(w.head, new Date(at)));
      assert.equal(m.esa_commit, ESA_PIN);
      assert.equal(m.claude, MEASURED_CLAUDE_VERSION);
      assert.equal(m.pi, PI_V);
      assert.match(m.fd, /10\.2\.0/);
      assert.match(m.rg, /14\.1\.1/);
      const nodeOut = (code: string): string => spawnSync(NODE, ['-p', code], { encoding: 'utf8' }).stdout.trim();
      assert.equal(m.node, nodeOut('process.version'));
      assert.equal(m.node_abi, nodeOut('process.versions.modules'));
      assert.equal(m.schema_version, SCHEMA_VERSION);
    });

    it('tools by absolute path, never PATH; children\'s env built from nothing', () => {
      assert.deepEqual(poisonLines(), [], 'a poisoned tool ran');
      for (const c of r.calls) {
        assert.ok(path.isAbsolute(c.cmd), `${c.cmd} is not absolute`);
        assert.ok(!c.cmd.startsWith(POISON), `${c.cmd} came from PATH`);
        if (c.env.PATH !== undefined) assert.equal(c.env.PATH, '/usr/bin:/bin', `${c.cmd}'s PATH`);
        for (const v of Object.values(c.env)) for (const t of [TOKEN_A, TOKEN_G]) assert.ok(!v.includes(t), `${c.cmd} inherited a token`);
        for (const k of Object.keys(c.env)) assert.ok(ENV_KEYS.has(k), `${c.cmd} ${c.args.join(' ')} got env ${k}`);
        if (c.cmd === NODE || path.basename(c.cmd) === 'node') assert.equal(c.cmd, NODE);
      }
      const tsc = r.calls.filter(isTsc);
      assert.equal(tsc.length, 1, 'one tsc');
      assert.equal(toolOf(tsc[0]!).tool, path.join(w.repo, 'node_modules/.bin/tsc'));
      const gyp = r.calls.filter(isGyp);
      assert.equal(gyp.length, 1, 'one node-gyp');
      assert.equal(toolOf(gyp[0]!).tool, '/usr/bin/node-gyp');
      assert.ok(toolOf(gyp[0]!).rest.includes('rebuild') && toolOf(gyp[0]!).rest.includes('--nodedir=/usr'), gyp[0]!.args.join(' '));
      const npm = r.calls.filter(isNpmLs);
      assert.equal(npm.length, 1, 'one npm ls');
      assert.equal(toolOf(npm[0]!).tool, '/usr/bin/npm');
      for (const f of ['--omit=dev', '--parseable', '--all']) assert.ok(toolOf(npm[0]!).rest.includes(f), `npm ls without ${f}`);
      const gits = r.calls.filter((c) => path.basename(c.cmd) === 'git');
      assert.ok(gits.length > 0 && gits.every((c) => c.cmd === '/usr/bin/git'));
      assert.ok(r.calls.some(isArchive), 'no git archive');
      const fakes = fakeLog(w);
      assert.ok(fakes.length >= 3, 'the fakes logged nothing');
      for (const f of fakes) for (const k of Object.keys(f.env)) assert.ok(ENV_KEYS.has(k), `${f.who} ${f.argv.join(' ')} got env ${k}`);
      for (const c of r.calls.filter(isNpm)) assert.ok(toolOf(c).rest.includes('ls'), `npm ran ${c.args.join(' ')}`);
      for (const c of r.calls.filter(isGyp)) assert.ok(toolOf(c).rest.includes('rebuild'), `node-gyp ran ${c.args.join(' ')}`);
      assert.ok(r.calls.some((c) => c.cmd === NODE && c.args[0] === '-p'), 'no `/usr/bin/node -p` for the node fields');
    });

    it('tsc ran on the export with node_modules linked to the repo\'s; node-gyp in the export; .export removed', () => {
      assert.equal(r.fakes.tsconfig, path.join(w.out, '.export', 'fleetd', 'tsconfig.build.json'));
      assert.equal(r.fakes.nodeModulesLinked, true);
      assert.equal(r.fakes.gypDir, path.join(w.out, '.export', 'fleetd'));
      assert.equal(fs.existsSync(path.join(w.out, '.export')), false);
    });

    it('claude --version under env {}; pi --version under PATH=/usr/bin:/bin', () => {
      const f = fakeLog(w);
      const cv = f.filter((x) => x.who === 'claude' && x.argv[0] === '--version' && x.self === w.claudeFrom);
      assert.ok(cv.length >= 1, `claudeFrom --version never ran: ${JSON.stringify(f.map((x) => [x.who, x.self, x.argv]))}`);
      for (const x of cv) assert.deepEqual(x.env, {}, 'claude --version ran with an environment');
      const pv = f.filter((x) => x.who === 'pi' && x.argv[0] === '--version');
      assert.ok(pv.length >= 1, 'pi --version never ran');
      for (const x of pv) assert.equal(x.env.PATH, '/usr/bin:/bin');
    });

    it('claude plugin validate <out>/mod, by the staged bin/claude, under a temp HOME and CLAUDE_CONFIG_DIR', () => {
      const v = fakeLog(w).filter((x) => x.who === 'claude' && x.argv[0] === 'plugin');
      assert.equal(v.length, 1, 'validate ran once');
      assert.equal(v[0]!.self, path.join(w.out, 'bin', 'claude'));
      assert.deepEqual(v[0]!.argv, ['plugin', 'validate', path.join(w.out, 'mod')]);
      const env = v[0]!.env;
      assert.equal(env.PATH, '/usr/bin:/bin');
      assert.ok(env.HOME && path.isAbsolute(env.HOME), 'no HOME');
      assert.equal(env.CLAUDE_CONFIG_DIR, path.join(env.HOME, 'cc'));
      for (const bad of [os.homedir(), w.out]) {
        assert.ok(env.HOME !== bad && !env.HOME.startsWith(bad + path.sep), `HOME ${env.HOME} is under ${bad}`);
      }
    });

    it('holds no secret and no owner path (the scan, from the test\'s side)', () => {
      const needles = [TOKEN_A, TOKEN_G, ROUTER_KEY, w.repo, w.configDir];
      // The fakes embed their log path (under ROOT): only a ROOT outside home leaves home's path a clean needle.
      if (!ROOT.startsWith(os.homedir() + path.sep)) needles.push(os.homedir() + path.sep);
      for (const e of walk(w.out)) {
        if (!e.st.isFile()) continue;
        const body = fs.readFileSync(e.abs, 'latin1');
        for (const n of needles) assert.ok(!body.includes(n), `${e.rel} holds ${n}`);
      }
    });

    it('only reads the owner\'s tree: the repo is unchanged', () => {
      assert.equal(snapshot(w.repo), before0);
    });

    it('passed with empty and whitespace-only secret files present, and stages token shapes alone (G558)', () => {
      assert.equal(fs.readFileSync(path.join(w.out, 'mod/shapes.md'), 'utf8'), BASE_TRACKED()['mod/shapes.md']);
    });
  });

  describe('HEAD only (G532)', () => {
    it('with allowDirty, a modified tracked file is staged at its HEAD content', async () => {
      const w = world();
      fs.writeFileSync(path.join(w.repo, 'mod/hooks/index.ts'), 'export const hooks = "WORKING-TREE";\n');
      await stage(opts(w, recorder(), { allowDirty: true }));
      assert.equal(fs.readFileSync(path.join(w.out, 'mod/hooks/index.ts'), 'utf8'), 'export const hooks = "HEAD";\n');
    });
  });

  describe('the pins are copies, and the node fields come from o.node', () => {
    it('claudeFrom as a symlink and fd as a link to fdfind come out as regular files (G535)', async () => {
      const w = world({ claudeLink: true, fdLink: true });
      await stage(opts(w, recorder()));
      assert.ok(fs.lstatSync(path.join(w.out, 'bin/claude')).isFile(), 'bin/claude is not a regular file');
      assert.ok(fs.readFileSync(path.join(w.out, 'bin/claude')).equals(fs.readFileSync(fs.realpathSync(w.claudeFrom))));
      assert.ok(fs.lstatSync(path.join(w.out, 'pi/bin/fd')).isFile(), 'pi/bin/fd is not a regular file');
      assert.ok(fs.readFileSync(path.join(w.out, 'pi/bin/fd')).equals(fs.readFileSync(path.join(w.toolDir, 'fdfind'))));
    });

    it('node and node_abi from running o.node: a fake node printing v22.99.0 and ABI 999', async () => {
      const w = world();
      const shim = path.join(w.root, 'fakenode', 'shim.cjs');
      fs.mkdirSync(path.dirname(shim), { recursive: true });
      fs.writeFileSync(shim, 'Object.defineProperty(process, "version", { value: "v22.99.0" });\n'
        + 'Object.defineProperty(process, "versions", { value: { ...process.versions, modules: "999" } });\n');
      const fake = path.join(w.root, 'fakenode', 'node');
      exe(fake, `#!/bin/sh\nif [ "$1" = --version ]; then echo v22.99.0; exit 0; fi\nexec ${NODE} --require '${shim}' "$@"\n`);
      const res = await stage(opts(w, recorder(), { node: fake }));
      assert.equal(res.manifest.node, 'v22.99.0');
      assert.equal(res.manifest.node_abi, '999');
    });
  });

  describe('refusals, before anything is written (G535)', () => {
    it('a modified tracked file without allowDirty', async () => {
      const w = world();
      fs.writeFileSync(path.join(w.repo, 'mod/hooks/index.ts'), 'changed\n');
      assertNothingBuilt(await refused(w, 'dirty'), w);
    });

    it('a staged but uncommitted file', async () => {
      const w = world();
      fs.writeFileSync(path.join(w.repo, 'mod/new.ts'), 'new\n');
      sh(w.repo, ['add', 'mod/new.ts']);
      assertNothingBuilt(await refused(w, 'dirty'), w);
    });

    for (const [name, vendored] of [
      ['VENDORED.json missing', null],
      ['VENDORED.json dirty', { commit: ESA_PIN, dirty: true, at: '2026-11-05T00:00:00.000Z', source_dirty: false }],
      ['VENDORED.json at another commit', { commit: 'f'.repeat(40), dirty: false, at: '2026-11-05T00:00:00.000Z', source_dirty: false }],
    ] as const) {
      it(name, async () => {
        const w = world({ vendored });
        assertNothingBuilt(await refused(w, 'esa'), w);
      });
    }

    it('claudeFrom missing', async () => {
      const w = world({ claudeVersion: null });
      assertNothingBuilt(await refused(w, 'claude'), w);
    });

    it('claude --version is not MEASURED_CLAUDE_VERSION', async () => {
      const w = world({ claudeVersion: '2.1.317' });
      assertNothingBuilt(await refused(w, 'claude'), w);
    });

    it('pi --version is not config.pi_version', async () => {
      const w = world({ piVersion: '1.4.9' });
      assertNothingBuilt(await refused(w, 'pi'), w);
    });

    it('piFrom missing', async () => {
      const w = world({ piVersion: null });
      assertNothingBuilt(await refused(w, 'pi'), w);
    });

    it('no fd or fdfind: names `sudo apt install fd-find` (G549)', async () => {
      const w = world({ fd: null });
      assertNothingBuilt(await refused(w, 'tools', {}, /sudo apt install fd-find/), w);
    });

    it('no rg', async () => {
      const w = world({ rg: false });
      assertNothingBuilt(await refused(w, 'tools'), w);
    });

    it('fd under its own name is taken as fd', async () => {
      const w = world({ fd: 'fd' });
      await stage(opts(w, recorder()));
      assert.ok(fs.readFileSync(path.join(w.out, 'pi/bin/fd')).equals(fs.readFileSync(path.join(w.toolDir, 'fd'))));
    });

    it('out exists, even empty, and is left as it was', async () => {
      const w = world();
      fs.mkdirSync(w.out);
      const r = await refused(w, 'out');
      assert.deepEqual(ls(w.out), []);
      assert.deepEqual(r.calls.filter((c) => isTsc(c) || isGyp(c) || isNpmLs(c) || isArchive(c)), []);
      fs.writeFileSync(path.join(w.out, 'mine'), 'mine');
      await refused(w, 'out');
      assert.equal(fs.readFileSync(path.join(w.out, 'mine'), 'utf8'), 'mine');
    });

    it('out as a dangling symlink, left as it was', async () => {
      const w = world();
      const target = path.join(w.root, 'nowhere');
      fs.symlinkSync(target, w.out);
      await refused(w, 'out');
      assert.equal(fs.readlinkSync(w.out), target);
      assert.equal(fs.existsSync(target), false, 'the stage wrote through the link');
    });
  });

  describe('failures after writing remove out (G559)', () => {
    const cases: [string, WorldOpts, string, RegExp?][] = [
      ['an Anthropic token in a tracked mod file', { tracked: { 'mod/notes.md': `token: ${TOKEN_A}\n` } }, 'secret'],
      ['an Anthropic token mid-line', { tracked: { 'config.example/x.json': `{"a":1,"token":"${TOKEN_A}","b":2}\n` } }, 'secret'],
      ['a GitHub token in a listed package', { zodExtra: `// ${TOKEN_G}\n` }, 'secret'],
      ['the router key in the pi release', { piExtra: `key ${ROUTER_KEY}\n` }, 'secret'],
      ['the repo\'s path in a tracked file', { tracked: { 'config.example/notes.md': '@@REPO@@/DESIGN.md\n' } }, 'secret'],
      ['the config dir\'s path in the pi release', { piExtra: '@@CONFIG@@/router.key\n' }, 'secret'],
      ['a failing claude plugin validate', { tracked: { 'mod/FAIL-VALIDATE': 'x\n' } }, 'validate'],
      ['a failing tsc', { noTypes: true }, 'build'],
      ['a failing node-gyp', { tracked: { 'fleetd/native/BROKEN': 'x\n' } }, 'native'],
      ['a failing export (a path of the archive set missing from HEAD)', { omit: ['systemd/fleetd.service'] }, 'export'],
      ['a failing npm ls', { npmFail: true }, 'deps'],
      ['an absolute link in a listed package', { nmLinks: { 'zod/abs-link': '@@ROOT@@/owner/config/fleet/accounts/owner.json' } }, 'link', /abs-link/],
      ['a link escaping the release from the pi release', { piLinks: { 'node_modules/esc-pi': '../../../../../../owner' } }, 'link', /esc-pi/],
      ['a committed link under mod/ escaping the release', { trackedLinks: { 'mod/esc-mod': '../../owner' } }, 'link', /esc-mod/],
      // 7d review: lexically inside, but the kernel resolves `up/..` from where `up` points, outside the release.
      ['a two-link chain under mod/ escaping the release', { trackedLinks: { 'mod/a/b/c/d/e/up': '../../../..', 'mod/a/b/c/d/e/esc': `up/${'../'.repeat(6)}owner` } }, 'link', /esc/],
      ['a dangling committed link under mod/', { trackedLinks: { 'mod/dangle': 'no-such-file' } }, 'link', /dangle/],
    ];
    for (const [name, wo, step, msg] of cases) {
      it(`${name} → ${step}`, async () => {
        // The repo's and config dir's paths are known only once the world exists: plant them after, then commit.
        const w = world(wo);
        const plant = (f: string): void => {
          const body = fs.readFileSync(f, 'utf8').replaceAll('@@REPO@@', w.repo).replaceAll('@@CONFIG@@', w.configDir);
          fs.writeFileSync(f, body);
        };
        if (wo.tracked?.['config.example/notes.md']) {
          plant(path.join(w.repo, 'config.example/notes.md'));
          sh(w.repo, ['commit', '-q', '-am', 'plant']);
        }
        if (wo.piExtra?.includes('@@CONFIG@@')) plant(path.join(w.piFrom, 'node_modules/@earendil-works/pi-coding-agent/README.md'));
        const before1 = snapshot(w.repo);
        await refused(w, step, {}, msg);
        assert.equal(fs.existsSync(w.out), false, 'out was left behind');
        assert.equal(snapshot(w.repo), before1, 'the cleanup touched the repo');
      });
    }
  });

  describe('group (G534)', () => {
    const gid = process.getgroups!().find((g) => g !== process.getgid!());
    const name = gid === undefined ? undefined
      : fs.readFileSync('/etc/group', 'utf8').split('\n').map((l) => l.split(':')).find((f) => Number(f[2]) === gid)?.[0];
    it('chgrps every entry to it, with the same modes', { skip: name === undefined ? 'the test process has no supplementary group with a name' : false }, async () => {
      const w = world();
      await stage(opts(w, recorder(), { group: name! }));
      for (const e of walk(w.out)) {
        if (e.st.isSymbolicLink()) continue;
        assert.equal(e.st.gid, gid, `${e.rel || '<out>'} is group ${e.st.gid}`);
        const m = e.st.mode & 0o7777;
        assert.ok(e.st.isDirectory() ? m === 0o750 : m === 0o640 || m === 0o750, `${e.rel} is ${m.toString(8)}`);
      }
    });
  });

  describe('CLI', () => {
    it('`fleet deploy stage` without --out exits 2 with the usage naming deploy stage', () => {
      const home = tmpDir('fleetd-stage-home-');
      const r = spawnSync(process.execPath, ['--import', 'tsx', FLEET_CLI, 'deploy', 'stage'], {
        cwd: REPO, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C' }, encoding: 'utf8', timeout: 30_000,
      });
      assert.equal(r.status, 2, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stderr, /fleet deploy stage --out <dir>/);
      assert.deepEqual(ls(home), [], 'the CLI wrote into HOME');
    });
  });
});
