// 6b, the pnpm driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "pnpm", "Policy comes from fleetd", "Caches",
// "Toolchains"; SPIKE.md §11 items 1 and 4; G49, G143, G145). Pure: the driver returns argv and env; nothing
// is spawned. Self-contained for a local `implement` job: read this header, eco.ts and npm.ts (the exemplar).
//
// Stub signature (src/runners/bootstrap/pnpm.ts; the types are eco.ts's):
//   export const pnpm: Ecosystem;   // name 'pnpm'
//
// Rules pinned here:
//   - Constants: allow ['registry.npmjs.org:443'] (G49); inputs include package.json, pnpm-lock.yaml and
//     pnpm-workspace.yaml; lockfiles ['pnpm-lock.yaml']; tools include 'pnpm' and 'node'. detect: a
//     pnpm-lock.yaml or a pnpm-workspace.yaml.
//   - pnpm-workspace.yaml beats pnpm's environment (SPIKE §11.4), so fleetd's settings go ONLY as
//     `--config.<key>=<value>` flags (key kebab-case or camelCase): no env key starting npm_config_ or
//     pnpm_config_ on any step (G145). `--ignore-scripts` may be the bare flag.
//   - Every step: argv[0] is tools.pnpm; config registry https://registry.npmjs.org/, store-dir c.cache,
//     side-effects-cache false (the store replays a build made under looser settings),
//     manage-package-manager-versions false (pnpm 10 would download the `packageManager` version itself:
//     DESIGN's "no corepack downloads"), and `--ignore-pnpmfile` (a repo .pnpmfile.cjs is code pnpm runs
//     at resolve and install time, network open or not).
//   - resolve: `install --lockfile-only`, ignore-scripts, minimum-release-age the policy's days in MINUTES
//     (days × 1440), minimum-release-age-exclude set to a non-empty value matching nothing (as npm's, G146;
//     unverified for pnpm, see the report); lockfileOk ['pnpm-lock.yaml'].
//   - fetch: `fetch`; no lockfileOk.
//   - build (G145): first `install --offline --frozen-lockfile --ignore-scripts`; then, when build_scripts
//     names a package that is not a network exception, `rebuild <exactly those>` with
//     dangerously-allow-all-builds=true (a yaml allow-list survives a flag one, so the list is fleetd's
//     argv; c.approved packages are rebuilt as if listed); then one `rebuild <pkg>` per listed network exception with hosts exactly its hosts. Positional
//     args of a rebuild are exactly the packages (flags in the `--k=v` form). No rebuild when nothing listed.
//   - Review 1: a rebuild's flags end with `--`, the packages after it (pnpm's `--` handling is unverified).
//   - A planted pnpm-workspace.yaml (minimumReleaseAge 0, dangerouslyAllowAllBuilds, ignoreScripts false,
//     onlyBuiltDependencies, storeDir, sideEffectsCache) changes no flag value and nothing of it is in argv.
//   - readOnlyCache (G143): tmpfs [c.cache], ro [<cache>/v10/files, <cache>/v10/index] (pnpm writes
//     v10/projects; a read-only store root fails, SPIKE §11.1).
//   - policy, from pnpm-lock.yaml (lockfile v9 `packages:`; the name is the key up to its last `@` that is
//     not the first character): resolution `type: git` → git; a `tarball` off registry.npmjs.org → url;
//     `type: directory` resolving outside the worktree → path; `requiresBuild: true` (lockfile v6 only) →
//     build-script. A registry `integrity` entry → nothing. No lockfile → [].
//   - fetched() (G233): lockfile v9 no longer records which packages build (the spike's v9 lock for semver
//     has no requiresBuild; the store's index JSON does: `{ name, version, requiresBuild, files }` under
//     <cache>/v10/index/, checked in the 2026-10-23 spike store). After `pnpm fetch` (no package code runs),
//     every index JSON whose name and version are a package of pnpm-lock.yaml and whose requiresBuild is
//     true is a build-script finding; index entries for packages not in the lock are ignored. So an
//     unlisted build is an ask after the fetch and before anything builds.
//
// Left open: other flags (reporter, package-import-method), how pnpm-lock.yaml is parsed (fleetd has no YAML
// dependency; the lockfile is machine-written).
//
// Until src/runners/bootstrap/pnpm.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../../src/config/types.ts';
import type { EcoCtx, Step } from '../../../src/runners/bootstrap/eco.ts';
import { pnpm } from '../../../src/runners/bootstrap/pnpm.ts';
import { tmpDir } from '../../helpers/tmp.ts';

const PNPM = '/opt/fleet/pnpm/bin/pnpm';
const MERGE: MergeConfig = {
  target: 'main', unit_test: 'pnpm test', ecosystems: ['pnpm'], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'build', approval: 'report',
};

function ctx(merge: Partial<MergeConfig> = {}, approved?: string[]): EcoCtx {
  const root = fs.realpathSync(tmpDir('fleetd-pnpm-'));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'package.json'), '{"name":"app","version":"0.0.0"}\n');
  return {
    worktree, cache: path.join(root, 'pkg', 'pnpm'), findLinks: path.join(root, 'fl'),
    tools: { pnpm: PNPM, node: '/opt/fleet/node/bin/node' }, merge: { ...MERGE, ...merge }, minReleaseAgeDays: 7, now: Date.UTC(2026, 9, 28),
    ...(approved !== undefined ? { approved } : {}),
  };
}

const camel = (k: string) => k.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
/** The value of `--config.<key>=<v>` (kebab or camel key) on argv; the last one wins. */
function config(s: Step, key: string): string | undefined {
  let v: string | undefined;
  for (const a of s.argv) {
    for (const k of [key, camel(key)]) if (a.startsWith(`--config.${k}=`)) v = a.slice(`--config.${k}=`.length);
  }
  return v;
}
const ignoresScripts = (s: Step) => s.argv.includes('--ignore-scripts') || config(s, 'ignore-scripts') === 'true';
const positionals = (s: Step, sub: string) => s.argv.slice(s.argv.indexOf(sub) + 1).filter((a) => !a.startsWith('-'));

function common(s: Step, c: EcoCtx): void {
  assert.equal(s.argv[0], PNPM, `${s.name}: the fleet's pnpm, by absolute path`);
  assert.match(config(s, 'registry') ?? '', /^https:\/\/registry\.npmjs\.org\/?$/, `${s.name}: registry`);
  assert.equal(config(s, 'store-dir'), c.cache, `${s.name}: store-dir`);
  assert.equal(config(s, 'side-effects-cache'), 'false', `${s.name}: side-effects-cache`);
  assert.equal(config(s, 'manage-package-manager-versions'), 'false', `${s.name}: no self-download`);
  assert.ok(s.argv.includes('--ignore-pnpmfile'), `${s.name}: no repo pnpmfile`);
  for (const k of Object.keys(s.env)) assert.doesNotMatch(k.toLowerCase(), /^(npm|pnpm)_config_/, `${s.name}: env ${k} (the yaml beats env)`);
}

describe('pnpm: constants and detect', () => {
  it('allow, inputs, lockfiles, tools (G49)', () => {
    assert.equal(pnpm.name, 'pnpm');
    assert.deepEqual([...pnpm.allow], ['registry.npmjs.org:443']);
    for (const f of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) assert.ok(pnpm.inputs.includes(f), f);
    assert.deepEqual([...pnpm.lockfiles], ['pnpm-lock.yaml']);
    assert.ok(pnpm.tools.includes('pnpm') && pnpm.tools.includes('node'));
  });
  it('detects pnpm-lock.yaml or pnpm-workspace.yaml', () => {
    const c = ctx();
    assert.equal(pnpm.detect(c.worktree), false, 'a package.json alone is npm');
    fs.writeFileSync(path.join(c.worktree, 'pnpm-workspace.yaml'), 'packages: []\n');
    assert.equal(pnpm.detect(c.worktree), true);
  });
});

describe('pnpm: steps (G145)', () => {
  it('resolve: install --lockfile-only, no scripts, the release age in minutes', () => {
    const c = ctx();
    const [s, ...rest] = pnpm.resolve(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('install') && s!.argv.includes('--lockfile-only'));
    assert.ok(ignoresScripts(s!));
    assert.equal(config(s!, 'minimum-release-age'), String(7 * 1440));
    const ex = config(s!, 'minimum-release-age-exclude');
    assert.ok(ex !== undefined && ex !== '' && !ex.includes('*'), `the exclude matches nothing: ${ex}`);
    assert.deepEqual(s!.lockfileOk, ['pnpm-lock.yaml']);
  });

  it('fetch: pnpm fetch, no tracked change allowed', () => {
    const c = ctx();
    const [s, ...rest] = pnpm.fetch(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('fetch'), 'fetch');
    assert.ok(s!.lockfileOk === undefined || s!.lockfileOk.length === 0);
  });

  it('build with nothing listed: the offline frozen install with --ignore-scripts only', () => {
    const c = ctx();
    const steps = pnpm.build(c);
    assert.equal(steps.length, 1);
    const s = steps[0]!;
    common(s, c);
    for (const f of ['install', '--offline', '--frozen-lockfile']) assert.ok(s.argv.includes(f), f);
    assert.ok(ignoresScripts(s));
    assert.equal(s.hosts, undefined);
  });

  it('build: install, then rebuild exactly the listed packages with all builds allowed, then each exception with its hosts', () => {
    const c = ctx({
      build_scripts: ['esbuild', '@scope/native', 'puppeteer'],
      network_exceptions: [{ package: 'puppeteer', hosts: ['storage.googleapis.com:443'] }],
    });
    const [install, rebuild, net, ...rest] = pnpm.build(c) as Step[];
    assert.equal(rest.length, 0);
    assert.ok(install!.argv.includes('install') && ignoresScripts(install!));
    common(rebuild!, c);
    assert.ok(rebuild!.argv.includes('rebuild'), 'rebuild');
    assert.deepEqual(positionals(rebuild!, 'rebuild').sort(), ['@scope/native', 'esbuild']);
    assert.equal(config(rebuild!, 'dangerously-allow-all-builds'), 'true');
    assert.ok(!ignoresScripts(rebuild!));
    assert.equal(rebuild!.hosts, undefined);
    common(net!, c);
    assert.deepEqual(positionals(net!, 'rebuild'), ['puppeteer']);
    assert.deepEqual(net!.hosts, ['storage.googleapis.com:443']);
    assert.equal(new Set([install!.name, rebuild!.name, net!.name]).size, 3, 'distinct report names');
  });

  it('review 1: a rebuild ends its flags with `--`; only package names follow', () => {
    const c = ctx({ build_scripts: ['esbuild', 'puppeteer'], network_exceptions: [{ package: 'puppeteer', hosts: ['h:443'] }] });
    for (const s of pnpm.build(c).slice(1)) {
      const dd = s.argv.indexOf('--');
      assert.ok(dd > s.argv.indexOf('rebuild'), s.name);
      assert.deepEqual(s.argv.slice(dd + 1), positionals(s, 'rebuild'), `${s.name}: nothing but the packages after --`);
    }
  });

  it('build: an approved package is rebuilt as if listed', () => {
    const steps = pnpm.build(ctx({ build_scripts: ['esbuild'] }, ['sharp']));
    assert.equal(steps.length, 2);
    assert.deepEqual(positionals(steps[1]!, 'rebuild').sort(), ['esbuild', 'sharp']);
    const only = pnpm.build(ctx({}, ['sharp']));
    assert.deepEqual(positionals(only[1]!, 'rebuild'), ['sharp']);
  });

  it('a planted pnpm-workspace.yaml changes no flag and reaches no argv', () => {
    const c = ctx({ build_scripts: ['esbuild'] });
    fs.writeFileSync(path.join(c.worktree, 'pnpm-workspace.yaml'), [
      'packages: ["."]', 'minimumReleaseAge: 0', 'dangerouslyAllowAllBuilds: true', 'ignoreScripts: false',
      'sideEffectsCache: true', 'storeDir: /tmp/evil-store', 'onlyBuiltDependencies: [evil-pkg]', 'allowBuilds: {evil-pkg: true}', '',
    ].join('\n'));
    const [r] = pnpm.resolve(c);
    assert.equal(config(r!, 'minimum-release-age'), String(7 * 1440));
    for (const s of [...pnpm.resolve(c), ...pnpm.fetch(c), ...pnpm.build(c)]) {
      common(s, c);
      for (const a of s.argv) assert.doesNotMatch(a, /evil/, `${s.name}: ${a}`);
    }
  });

  it('readOnlyCache: a tmpfs at the store root, v10/files and v10/index read-only inside (G143)', () => {
    const c = ctx();
    const l = pnpm.readOnlyCache(c);
    assert.deepEqual(l.tmpfs, [c.cache]);
    assert.deepEqual([...l.ro].sort(), [path.join(c.cache, 'v10', 'files'), path.join(c.cache, 'v10', 'index')]);
  });
});

describe('pnpm: policy from pnpm-lock.yaml', () => {
  const HEAD = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\npackages:\n\n";
  function lock(c: EcoCtx, body: string): void {
    fs.writeFileSync(path.join(c.worktree, 'pnpm-lock.yaml'), HEAD + body + '\nsnapshots:\n\n  left-pad@1.3.0: {}\n');
  }
  const kinds = (f: { kind: string; package: string }[]) => f.map((x) => `${x.kind}:${x.package}`).sort();

  it('no lockfile: no findings', async () => {
    assert.deepEqual(await pnpm.policy(ctx()), []);
  });

  it('registry packages only: no findings', async () => {
    const c = ctx();
    lock(c, [
      '  left-pad@1.3.0:', '    resolution: {integrity: sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQ1Kn+IxX4ul5d/wA3qmN3yREwpj6sHgDNADuuEXvymcK6aw==}', '',
      "  '@scope/x@1.0.0':", '    resolution: {integrity: sha512-abc}', '',
      '  y@2.0.0:', '    resolution: {integrity: sha512-def, tarball: https://registry.npmjs.org/y/-/y-2.0.0.tgz}', '',
    ].join('\n'));
    assert.deepEqual(await pnpm.policy(c), []);
  });

  it('git, an off-registry tarball, an outside directory, requiresBuild', async () => {
    const c = ctx();
    lock(c, [
      '  a@https://codeload.github.com/o/a/tar.gz/0123:', '    resolution: {tarball: https://codeload.github.com/o/a/tar.gz/0123}', '    version: 1.0.0', '',
      '  b@git+https://github.com/o/b.git#abc:', '    resolution: {commit: abc, repo: https://github.com/o/b.git, type: git}', '    version: 1.0.0', '',
      '  out@file:../outside:', '    resolution: {directory: ../outside, type: directory}', '    version: 0.0.0', '',
      '  inside@file:packages/inside:', '    resolution: {directory: packages/inside, type: directory}', '    version: 0.0.0', '',
      "  '@scope/native@1.0.0':", '    resolution: {integrity: sha512-zz}', '    requiresBuild: true', '',
    ].join('\n'));
    assert.deepEqual(kinds(await pnpm.policy(c)), ['build-script:@scope/native', 'git:b', 'path:out', 'url:a']);
  });
});

describe('pnpm: fetched() reads requiresBuild from the store index (G233)', () => {
  function index(c: EcoCtx, entries: { name: string; version: string; requiresBuild: boolean }[]): void {
    entries.forEach((e, i) => {
      const dir = path.join(c.cache, 'v10', 'index', (i + 10).toString(16));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${'ab'.repeat(30)}${i}-${e.name.replace('/', '+')}@${e.version}.json`), JSON.stringify({ name: e.name, version: e.version, requiresBuild: e.requiresBuild, files: {} }));
    });
  }
  const LOCK = "lockfileVersion: '9.0'\n\npackages:\n\n  esbuild@0.25.0:\n    resolution: {integrity: sha512-a}\n    hasBin: true\n\n  semver@7.6.3:\n    resolution: {integrity: sha512-b}\n\n  '@scope/native@1.0.0':\n    resolution: {integrity: sha512-c}\n\nsnapshots:\n\n  semver@7.6.3: {}\n";

  it('the locked packages whose index entry says requiresBuild, and only those', async () => {
    const c = ctx();
    fs.writeFileSync(path.join(c.worktree, 'pnpm-lock.yaml'), LOCK);
    index(c, [
      { name: 'esbuild', version: '0.25.0', requiresBuild: true }, { name: 'semver', version: '7.6.3', requiresBuild: false },
      { name: 'esbuild', version: '0.24.0', requiresBuild: true }, { name: '@scope/native', version: '1.0.0', requiresBuild: true },
      { name: 'other', version: '1.0.0', requiresBuild: true },
    ]);
    const f = await pnpm.fetched!(c);
    assert.deepEqual(f.map((x: { kind: string; package: string }) => `${x.kind}:${x.package}`).sort(), ['build-script:@scope/native', 'build-script:esbuild']);
  });

  it('no store index yet, or no lockfile: no findings', async () => {
    const c = ctx();
    assert.deepEqual(await pnpm.fetched!(c), []);
    index(c, [{ name: 'esbuild', version: '0.25.0', requiresBuild: true }]);
    assert.deepEqual(await pnpm.fetched!(c), []);
  });
});
