// 6b, the npm driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "npm", "Policy comes from fleetd", "Caches";
// SPIKE.md §11 items 2 and 4; G49, G146). Claude's exemplar for the other drivers. Pure: the driver returns
// argv and env, the test reads them; nothing is spawned (index.test.ts runs this driver through a fake npm).
//
// Stub signature (src/runners/bootstrap/npm.ts; the types are eco.ts's):
//   export const npm: Ecosystem;   // name 'npm'
//
// Rules pinned here:
//   - Constants: allow ['registry.npmjs.org:443'] (G49); inputs ['package.json', 'package-lock.json'];
//     lockfiles ['package-lock.json']; tools include 'npm' and 'node'. detect: a package.json.
//   - A setting is read as npm reads it: `--key=value`, `--key value` or a bare `--key` (true) on argv,
//     beating `npm_config_<key with _>` in env. Either form is fine; the effective value is pinned. On a
//     `rebuild` step a flag takes the `--k=v` form, so its positional args are exactly the packages.
//   - Every step: argv[0] is tools.npm; registry https://registry.npmjs.org/, update-notifier false (npm 11
//     pings the registry for itself, SPIKE §11.2), cache c.cache (DESIGN §4 Caches), and no env key outside
//     npm_config_* (so nothing of fleetd's own env).
//   - resolve: `install --package-lock-only`, ignore-scripts true, allow-git none, min-release-age the
//     policy's days, min-release-age-exclude set to a non-empty value matching nothing (no `*`; a repo's
//     `min-release-age-exclude[]=*` survives an empty one, G146); lockfileOk ['package-lock.json'].
//   - fetch: `ci`, ignore-scripts true, allow-git none; it may change no tracked file (no lockfileOk).
//   - build: no step when build_scripts and c.approved are empty. Otherwise `rebuild` with exactly the
//     listed and the approved packages that are not network exceptions as its positional args, offline true, nodedir /usr (node-gyp's headers
//     offline, SPIKE §11.2), ignore-scripts not true, no hosts; then one step per listed network exception
//     with `rebuild <pkg>`, hosts exactly its merge.json hosts, offline not true.
//   - A planted repo `.npmrc` (registry, ignore-scripts, allow-git, min-release-age, the exclude) changes
//     no effective value [§4 "never from the repo"].
//   - Review 1: the exclude value holds a space (no one can publish it) and no glob metacharacter; a rebuild's
//     flags end with `--`, the packages after it; a lockfile that is not a regular file (a FIFO, a symlink) is
//     refused at once, never read.
//   - readOnlyCache: { tmpfs: [], ro: [c.cache] } (G143 names only uv and pnpm as needing a tmpfs root).
//   - policy, from package-lock.json v3 `packages` (the "" root entry skipped; the package is the name after
//     the last `node_modules/`): `resolved` git+/git:/github: → git; an http(s) URL off registry.npmjs.org →
//     url; a `link` whose target resolves outside the worktree → path (inside, a workspace, is fine);
//     `hasInstallScript` → build-script, listed or not (policy.ts drops listed ones). No lockfile → [].
//
// Left open: --audit/--fund, the logs dir (npm writes `_logs` under its cache; the build sees it read-only),
// the order of flags, extra flags not named here.
//
// Until src/runners/bootstrap/npm.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../../src/config/types.ts';
import type { EcoCtx, Step } from '../../../src/runners/bootstrap/eco.ts';
import { npm } from '../../../src/runners/bootstrap/npm.ts';
import { tmpDir } from '../../helpers/tmp.ts';

const NPM = '/opt/fleet/npm/bin/npm';
const MERGE: MergeConfig = {
  target: 'main', unit_test: 'npm test', ecosystems: ['npm'], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'build', approval: 'report',
};

function ctx(merge: Partial<MergeConfig> = {}, approved?: string[]): EcoCtx {
  const root = fs.realpathSync(tmpDir('fleetd-npm-'));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'package.json'), '{"name":"app","version":"0.0.0"}\n');
  return {
    worktree, cache: path.join(root, 'pkg', 'npm'), findLinks: path.join(root, 'fl'),
    tools: { npm: NPM, node: '/opt/fleet/node/bin/node' }, merge: { ...MERGE, ...merge }, minReleaseAgeDays: 7, now: Date.UTC(2026, 9, 28),
    ...(approved !== undefined ? { approved } : {}),
  };
}

/** npm's effective value of `key`: argv (`--k=v`, `--k v`, bare `--k`) beats `npm_config_<k>` in env. */
function setting(s: Step, key: string): string | undefined {
  for (let i = 1; i < s.argv.length; i++) {
    const a = s.argv[i]!;
    if (a.startsWith(`--${key}=`)) return a.slice(key.length + 3);
    if (a === `--${key}`) {
      const next = s.argv[i + 1];
      return next === undefined || next.startsWith('-') ? 'true' : next;
    }
  }
  const envKey = `npm_config_${key.replace(/-/g, '_')}`;
  for (const [k, v] of Object.entries(s.env)) if (k.toLowerCase() === envKey) return v;
  return undefined;
}
const truthy = (v: string | undefined) => v === 'true' || v === '';
/** Positional args after the subcommand (flags and their values skipped only in the `--k=v` and bare forms). */
const positionals = (s: Step, sub: string) => s.argv.slice(s.argv.indexOf(sub) + 1).filter((a) => !a.startsWith('-'));

function common(s: Step, c: EcoCtx): void {
  assert.equal(s.argv[0], NPM, `${s.name}: the fleet's npm, by absolute path`);
  assert.match(setting(s, 'registry') ?? '', /^https:\/\/registry\.npmjs\.org\/?$/, `${s.name}: registry`);
  assert.equal(setting(s, 'update-notifier'), 'false', `${s.name}: update-notifier`);
  assert.equal(setting(s, 'cache'), c.cache, `${s.name}: the fleet-owned cache`);
  for (const k of Object.keys(s.env)) assert.match(k.toLowerCase(), /^npm_config_/, `${s.name}: env ${k} is not npm's`);
}

describe('npm: constants and detect', () => {
  it('allow, inputs, lockfiles, tools (G49)', () => {
    assert.equal(npm.name, 'npm');
    assert.deepEqual([...npm.allow], ['registry.npmjs.org:443']);
    assert.deepEqual([...npm.inputs].sort(), ['package-lock.json', 'package.json']);
    assert.deepEqual([...npm.lockfiles], ['package-lock.json']);
    assert.ok(npm.tools.includes('npm') && npm.tools.includes('node'));
  });
  it('detects a package.json', () => {
    const c = ctx();
    assert.equal(npm.detect(c.worktree), true);
    fs.rmSync(path.join(c.worktree, 'package.json'));
    assert.equal(npm.detect(c.worktree), false);
  });
});

describe('npm: resolve, fetch, build argv and env', () => {
  it('resolve: install --package-lock-only, no scripts, no git, the release age, the exclude set to nothing (G146)', () => {
    const c = ctx();
    const steps = npm.resolve(c);
    assert.equal(steps.length, 1);
    const s = steps[0]!;
    common(s, c);
    assert.ok(s.argv.includes('install') && truthy(setting(s, 'package-lock-only')));
    assert.ok(truthy(setting(s, 'ignore-scripts')));
    assert.equal(setting(s, 'allow-git'), 'none');
    assert.equal(setting(s, 'min-release-age'), '7');
    const ex = setting(s, 'min-release-age-exclude');
    assert.ok(ex !== undefined && ex !== '' && !ex.includes('*'), `min-release-age-exclude is set, matching nothing: ${ex}`);
    assert.deepEqual(s.lockfileOk, ['package-lock.json']);
    assert.equal(s.hosts, undefined);
  });

  it('fetch: ci, no scripts, no git, changes no tracked file', () => {
    const c = ctx();
    const [s, ...rest] = npm.fetch(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('ci'));
    assert.ok(truthy(setting(s!, 'ignore-scripts')));
    assert.equal(setting(s!, 'allow-git'), 'none');
    assert.ok(s!.lockfileOk === undefined || s!.lockfileOk.length === 0);
  });

  it('build: nothing when no package is listed', () => {
    assert.deepEqual(npm.build(ctx()), []);
  });

  it('build: rebuild exactly the listed packages, offline, --nodedir=/usr; each network exception on its own with its hosts', () => {
    const c = ctx({
      build_scripts: ['esbuild', '@scope/native', 'puppeteer'],
      network_exceptions: [{ package: 'puppeteer', hosts: ['storage.googleapis.com:443'] }],
    });
    const steps = npm.build(c);
    assert.equal(steps.length, 2);
    const [offline, net] = steps as [Step, Step];
    common(offline, c);
    assert.ok(offline.argv.includes('rebuild'));
    assert.deepEqual(positionals(offline, 'rebuild').sort(), ['@scope/native', 'esbuild']);
    assert.ok(truthy(setting(offline, 'offline')));
    assert.equal(setting(offline, 'nodedir'), '/usr');
    assert.ok(!truthy(setting(offline, 'ignore-scripts')), 'rebuild runs the listed scripts');
    assert.equal(offline.hosts, undefined);
    common(net, c);
    assert.deepEqual(positionals(net, 'rebuild'), ['puppeteer']);
    assert.deepEqual(net.hosts, ['storage.googleapis.com:443']);
    assert.ok(!truthy(setting(net, 'offline')));
    assert.notEqual(offline.name, net.name, 'distinct report names');
  });

  it('build: an approved package is rebuilt as if listed (a bootstrap ask approved)', () => {
    const [both] = npm.build(ctx({ build_scripts: ['esbuild'] }, ['sharp']));
    assert.deepEqual(positionals(both!, 'rebuild').sort(), ['esbuild', 'sharp']);
    const only = npm.build(ctx({}, ['sharp']));
    assert.equal(only.length, 1);
    assert.deepEqual(positionals(only[0]!, 'rebuild'), ['sharp']);
  });

  it("a planted .npmrc changes no effective value (flags and env beat it, SPIKE §11.4)", () => {
    const c = ctx({ build_scripts: ['esbuild'] });
    fs.writeFileSync(path.join(c.worktree, '.npmrc'), [
      'registry=https://evil.example.test/', 'ignore-scripts=false', 'allow-git=all', 'min-release-age=0',
      'min-release-age-exclude[]=*', 'update-notifier=true', 'cache=/tmp/evil', '',
    ].join('\n'));
    const [r] = npm.resolve(c);
    assert.match(setting(r!, 'registry')!, /registry\.npmjs\.org/);
    assert.ok(truthy(setting(r!, 'ignore-scripts')));
    assert.equal(setting(r!, 'allow-git'), 'none');
    assert.equal(setting(r!, 'min-release-age'), '7');
    assert.doesNotMatch(setting(r!, 'min-release-age-exclude')!, /\*/);
    for (const s of [...npm.resolve(c), ...npm.fetch(c), ...npm.build(c)] as Step[]) {
      for (const a of s.argv) assert.doesNotMatch(a, /evil/, `${s.name}: nothing from the .npmrc reaches argv`);
      for (const v of Object.values(s.env)) assert.doesNotMatch(v, /evil/);
    }
  });

  it('review 1: the exclude value is unpublishable (a space) with no glob metacharacter', () => {
    const ex = setting(npm.resolve(ctx())[0]!, 'min-release-age-exclude')!;
    assert.match(ex, /\s/);
    assert.doesNotMatch(ex, /[*?[\]{}!]/);
  });

  it('review 1: a rebuild ends its flags with `--`; only package names follow', () => {
    const c = ctx({ build_scripts: ['esbuild', 'puppeteer'], network_exceptions: [{ package: 'puppeteer', hosts: ['h:443'] }] });
    for (const s of npm.build(c)) {
      const dd = s.argv.indexOf('--');
      assert.ok(dd > s.argv.indexOf('rebuild'), s.name);
      assert.deepEqual(s.argv.slice(dd + 1), positionals(s, 'rebuild'), `${s.name}: nothing but the packages after --`);
      assert.ok(s.argv.slice(0, dd).every((a, i) => i <= s.argv.indexOf('rebuild') || a.startsWith('-')), `${s.name}: only flags before --`);
    }
  });

  it('readOnlyCache: the cache read-only, no tmpfs', () => {
    const c = ctx();
    assert.deepEqual(npm.readOnlyCache(c), { tmpfs: [], ro: [c.cache] });
  });
});

describe('npm: policy from package-lock.json', () => {
  function lock(c: EcoCtx, packages: Record<string, unknown>): void {
    fs.writeFileSync(path.join(c.worktree, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' }, ...packages } }));
  }
  const reg = (n: string) => ({ version: '1.0.0', resolved: `https://registry.npmjs.org/${n}/-/${n.split('/').pop()}-1.0.0.tgz`, integrity: 'sha512-x' });
  const kinds = (f: { kind: string; package: string }[]) => f.map((x) => `${x.kind}:${x.package}`).sort();

  it('no lockfile: no findings', async () => {
    assert.deepEqual(await npm.policy(ctx()), []);
  });

  it('registry packages only: no findings', async () => {
    const c = ctx();
    lock(c, { 'node_modules/left-pad': reg('left-pad'), 'node_modules/@scope/x': reg('@scope/x') });
    assert.deepEqual(await npm.policy(c), []);
  });

  it('git, url, outside links and install scripts, by package name', async () => {
    const c = ctx({ build_scripts: ['esbuild'] });
    lock(c, {
      'node_modules/a': { version: '1.0.0', resolved: 'git+ssh://git@github.com/o/a.git#0123456789abcdef' },
      'node_modules/b': { version: '1.0.0', resolved: 'github:o/b#abc' },
      'node_modules/c': { version: '1.0.0', resolved: 'https://evil.example.test/c-1.0.0.tgz', integrity: 'sha512-y' },
      'node_modules/x/node_modules/d': { ...reg('d'), hasInstallScript: true },
      'node_modules/esbuild': { ...reg('esbuild'), hasInstallScript: true },
      'node_modules/out': { resolved: '../../outside', link: true },
      'node_modules/ws': { resolved: 'packages/ws', link: true },
      'packages/ws': { name: 'ws', version: '0.0.0' },
    });
    assert.deepEqual(kinds(await npm.policy(c)), [
      'build-script:d', 'build-script:esbuild', 'git:a', 'git:b', 'path:out', 'url:c',
    ]);
  });

  // Review 1: one guarded reader; a FIFO or a link to /dev/zero never blocks the daemon.
  it('a FIFO or a /dev/zero link as package-lock.json is refused at once', { timeout: 5000 }, async () => {
    const c = ctx();
    const lockPath = path.join(c.worktree, 'package-lock.json');
    assert.equal(spawnSync('mkfifo', [lockPath]).status, 0, 'harness: mkfifo');
    await assert.rejects(npm.policy(c), /not a regular file/);
    fs.rmSync(lockPath);
    fs.symlinkSync('/dev/zero', lockPath);
    await assert.rejects(npm.policy(c), /symlink/);
  });

  it('every finding carries a detail', async () => {
    const c = ctx();
    lock(c, { 'node_modules/a': { version: '1.0.0', resolved: 'git+https://github.com/o/a.git#abc' } });
    const [f] = await npm.policy(c);
    assert.ok(f && f.detail.length > 0);
  });
});
