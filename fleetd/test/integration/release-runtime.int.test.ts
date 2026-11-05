// 7a, integration: the release runtime (STEP-7-PLAN §0 "Debian's Node cannot run the source", "tsc emits a runnable
// tree", "The addon is tied to Debian's Node"; §1 "A release", "The shims"; §3 7a; G531, G533; DESIGN §16 step 7).
//
// Seam (new files; an implementer builds them from this header):
//   fleetd/tsconfig.build.json   extends ./tsconfig.json; noEmit false, rootDir src, outDir dist, include ["src"].
//                                `tsc -p tsconfig.build.json` exits 0 and emits only under its outDir, `.ts` imports
//                                rewritten to `.js` (rewriteRelativeImportExtensions). tsconfig.json keeps noEmit.
//   fleetd/package.json          "build": "tsc -p tsconfig.build.json"; bin fleetd → ./bin/fleetd, fleet → ./bin/fleet.
//   .gitignore                   a `fleetd/dist/` line.
//   fleetd/bin/fleetd, bin/fleet (new sh shims) and bin/git-remote-fleet (changed). Each resolves its own REAL path
//     (`readlink -f "$0"`: a release's `<rel>/bin/x -> ../fleetd/bin/x`, reached through `current -> <version>` or
//     any other link, lands in the real `<rel>/fleetd/bin`); <fleetd> is that real dir's parent, <rel> its parent.
//     Never the unresolved $0's dirs. Then:
//       <rel>/RELEASE.json exists (content not read)  → exec /usr/bin/node <fleetd>/dist/<entry>.js   (a release)
//       else, dist/ present or not                     → exec /usr/bin/node --import <tsx loader by absolute path>
//                                                        <fleetd>/src/<entry>.ts   (a checkout; the loader as
//                                                        git-remote-fleet finds it today)
//     A checkout's dist/ (left by a manual `npm run build`) is never run (G553, ruling 2026-11-05).
//     entries: fleetd → main, fleet → cli/fleet, git-remote-fleet → cli/git-remote-fleet.
//     Always /usr/bin/node by absolute path, never `node` from PATH (the addon links Debian's libnode; the owner's
//     PATH has Node 24 first).
//     bin/fleetd only, in a release: it puts
//       --claude-bin <rel>/bin/claude --mod-dir <rel>/mod --pi-dir <rel>/pi/install
//     before "$@", <rel> the real release dir (so a running fleetd never follows `current` to the next release
//     after a deploy swaps it, G385), each value one argument whatever the path holds; a flag given by hand comes
//     later and wins. bin/fleet and bin/git-remote-fleet pass "$@" unchanged.
//
// Rules pinned, each with its source:
//   - the emitted tree, laid as a release beside a node_modules, starts from cwd / with PATH=/usr/bin:/bin under
//     /usr/bin/node: fleetd --bogus exits 2 with its usage (every static import and the addon loaded) [§0; G531].
//   - the release flags parse: the usage error names --bogus, not --pi-dir, and the usage lists --pi-dir [§3 7a].
//   - fleet with no command exits 2 with `fleet: no command` [§3 7a].
//   - argv through the shims, by stub entries that print { who, argv, exec }, in a release laid under a path with
//     a space: release flags first, then the caller's arguments unchanged (space, ' and * kept); none for fleet or
//     git-remote-fleet [§1 "The shims"].
//   - through `<root>/current -> <rel>` the flags name the real <rel>, not `current` [§2b Service; G385]. A decoy
//     link to a checkout's bin/fleetd, with a RELEASE.json beside the link's own dirs, adds no flags and runs src.
//   - every shim runs /usr/bin/node: a `node` that exits 99 is first on PATH (control: `sh -c node` picks it).
//   - without RELEASE.json (a checkout) every shim runs src/ through tsx found by absolute path, from cwd /, even
//     with a dist/ present [§0; §3 7a; G553].
//
// G536, checked 2026-11-05 on https://code.claude.com/docs/en/env-vars.md (fetched raw): the
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC row reads "Set to any non-empty value, such as `1`, to disable nonessential
// network traffic: auto-updates, telemetry, error reporting, the `/feedback` command, …"; the DISABLE_AUTOUPDATER row
// reads "Set to `1` to disable automatic background updates. Manual `claude update` still works. Use `DISABLE_UPDATES`
// to block both". So §11a's variable turns auto-update off; it is broader than DISABLE_AUTOUPDATER, not equivalent,
// and blocks no manual `claude update` (nothing runs one). Nothing to test here.
//
// Run: `PATH=/usr/bin:$PATH node --import tsx --test test/integration/release-runtime.int.test.ts` from fleetd/.
// Fails today: tsconfig.build.json, bin/fleetd and bin/fleet do not exist; bin/git-remote-fleet runs `node` from PATH
// and never dist/.

import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/tmp.ts';

const NODE = '/usr/bin/node';
const FLEETD = path.resolve(import.meta.dirname, '..', '..');
const REPO = path.dirname(FLEETD);
const TSC = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
const ADDON = path.join(FLEETD, 'build', 'Release', 'fleet_native.node');
const SHIMS = ['fleetd', 'fleet', 'git-remote-fleet'] as const;
type Shim = typeof SHIMS[number];
const ENTRY: Record<Shim, string> = { fleetd: 'main', fleet: 'cli/fleet', 'git-remote-fleet': 'cli/git-remote-fleet' };

function skip(): string | false {
  if (!fs.existsSync(NODE)) return `${NODE} is absent`;
  if (!fs.existsSync(ADDON)) return `the addon is not built (${ADDON}): npm run native`;
  return false;
}
const SKIP = skip();

const root = fs.realpathSync(tmpDir('fleetd-rel-'));
const built = path.join(root, 'built-dist');
// A `node` first on PATH that is not Debian's: a shim that runs it fails with 99.
const fakeBin = path.join(root, 'fakebin');
const ENV = { PATH: `${fakeBin}:/usr/bin:/bin` };
let emitted: string[] = [];

interface Ran { status: number | null; stdout: string; stderr: string }
function run(file: string, args: string[]): Ran {
  const r = spawnSync(file, args, { cwd: '/', env: ENV, encoding: 'utf8', timeout: 30_000 });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function printed(r: Ran): { who: string; argv: string[]; exec: string } {
  assert.equal(r.status, 0, `exit ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').at(-1) as string);
}

/** Copy the repo's shims (copied, not linked: readlink -f must land in the laid tree) and link the rest. */
function layCommon(dir: string): void {
  fs.mkdirSync(path.join(dir, 'fleetd', 'bin'), { recursive: true });
  for (const s of SHIMS) fs.cpSync(path.join(FLEETD, 'bin', s), path.join(dir, 'fleetd', 'bin', s));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
  fs.copyFileSync(path.join(FLEETD, 'package.json'), path.join(dir, 'fleetd', 'package.json'));
}

/** A release (§1): <rel>/bin/x -> ../fleetd/bin/x, fleetd/{dist,assets,bin,build,package.json}, RELEASE.json. */
function layRelease(name: string, dist: 'real' | 'stub', release: boolean): string {
  const rel = path.join(root, name);
  layCommon(rel);
  for (const d of ['assets', 'build']) fs.symlinkSync(path.join(FLEETD, d), path.join(rel, 'fleetd', d));
  fs.mkdirSync(path.join(rel, 'bin'));
  for (const s of SHIMS) fs.symlinkSync(`../fleetd/bin/${s}`, path.join(rel, 'bin', s));
  const distDir = path.join(rel, 'fleetd', 'dist');
  if (dist === 'real') {
    fs.cpSync(built, distDir, { recursive: true });
  } else {
    for (const s of SHIMS) {
      const f = path.join(distDir, `${ENTRY[s]}.js`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `console.log(JSON.stringify({ who: 'dist/${ENTRY[s]}', argv: process.argv.slice(2), exec: process.execPath }));\n`);
    }
  }
  if (release) fs.writeFileSync(path.join(rel, 'RELEASE.json'), JSON.stringify({ version: '20261105-000000000000' }));
  return rel;
}

/** A checkout: no RELEASE.json; src/ either stub entries that need tsx (a type annotation) or the repo's real src;
 * with `dist`, a stub dist/ and the bin/ links of a release too (only RELEASE.json is missing). */
function layCheckout(name: string, src: 'real' | 'stub', dist = false): string {
  const co = dist ? layRelease(name, 'stub', false) : path.join(root, name);
  if (!dist) layCommon(co);
  if (src === 'real') {
    fs.symlinkSync(path.join(FLEETD, 'src'), path.join(co, 'fleetd', 'src'));
    for (const d of ['assets', 'build']) fs.symlinkSync(path.join(FLEETD, d), path.join(co, 'fleetd', d));
  } else {
    for (const s of SHIMS) {
      const f = path.join(co, 'fleetd', 'src', `${ENTRY[s]}.ts`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `const argv: string[] = process.argv.slice(2);\nconsole.log(JSON.stringify({ who: 'src/${ENTRY[s]}', argv, exec: process.execPath }));\n`);
    }
  }
  return co;
}

describe('release runtime (7a, G531)', { skip: SKIP }, () => {
  before(() => {
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'node'), '#!/bin/sh\necho "fake node from PATH" >&2\nexit 99\n', { mode: 0o755 });
    const r = spawnSync(NODE, [TSC, '-p', path.join(FLEETD, 'tsconfig.build.json'), '--outDir', built, '--listEmittedFiles'],
      { cwd: FLEETD, encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, `tsc -p tsconfig.build.json failed:\n${r.stdout}\n${r.stderr}`);
    emitted = r.stdout.split('\n').filter((l) => l.startsWith('TSFILE: ')).map((l) => l.slice('TSFILE: '.length));
  });

  it('control: the fake node is what `node` from this PATH runs', () => {
    assert.equal(spawnSync('/bin/sh', ['-c', 'node --version'], { cwd: '/', env: ENV }).status, 99);
  });

  describe('the build', () => {
    it('emits only under its outDir: main.js, cli/fleet.js, cli/git-remote-fleet.js, no test/ and no .ts', () => {
      assert.ok(emitted.length > 0, 'tsc listed no emitted files');
      for (const f of emitted) assert.ok(f.startsWith(built + path.sep), `emitted outside the outDir: ${f}`);
      for (const e of Object.values(ENTRY)) assert.ok(fs.existsSync(path.join(built, `${e}.js`)), `no ${e}.js`);
      assert.equal(fs.existsSync(path.join(built, 'test')), false, 'tests were emitted (include must be src only)');
      assert.equal(fs.existsSync(path.join(built, 'src')), false, 'rootDir is not src');
      assert.ok(!emitted.some((f) => f.endsWith('.ts')), 'a .ts file was emitted');
      assert.match(fs.readFileSync(path.join(built, 'main.js'), 'utf8'), /from '\.\/daemon\/args\.js'/);
    });

    it('tsconfig.build.json: outDir fleetd/dist, rootDir src, include src, emitting; tsconfig.json still noEmit', () => {
      const r = spawnSync(NODE, [TSC, '-p', path.join(FLEETD, 'tsconfig.build.json'), '--showConfig'], { cwd: FLEETD, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const c = JSON.parse(r.stdout) as { compilerOptions: Record<string, unknown>; include?: string[] };
      assert.notEqual(c.compilerOptions.noEmit, true);
      assert.equal(path.resolve(FLEETD, c.compilerOptions.outDir as string), path.join(FLEETD, 'dist'));
      assert.equal(path.resolve(FLEETD, c.compilerOptions.rootDir as string), path.join(FLEETD, 'src'));
      assert.deepEqual((c.include ?? []).map((i) => path.resolve(FLEETD, i)), [path.join(FLEETD, 'src')]);
      assert.equal(JSON.parse(fs.readFileSync(path.join(FLEETD, 'tsconfig.json'), 'utf8')).compilerOptions.noEmit, true);
    });

    it('package.json build script and bin entries; .gitignore ignores fleetd/dist/', () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(FLEETD, 'package.json'), 'utf8'));
      assert.equal(pkg.scripts.build, 'tsc -p tsconfig.build.json');
      assert.deepEqual(pkg.bin, { fleetd: './bin/fleetd', fleet: './bin/fleet', 'git-remote-fleet': './bin/git-remote-fleet' });
      const ignore = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8').split('\n').map((l) => l.trim());
      assert.ok(ignore.includes('fleetd/dist/') || ignore.includes('fleetd/dist'), '.gitignore lacks fleetd/dist/');
    });
  });

  describe('a release of the emitted tree, from cwd / under PATH=/usr/bin:/bin', () => {
    let rel = '';
    before(() => { rel = layRelease('rel', 'real', true); });

    it('bin/fleetd --bogus exits 2 with the usage, which lists --pi-dir; the release flags parsed', () => {
      const r = run(path.join(rel, 'bin', 'fleetd'), ['--bogus']);
      assert.equal(r.status, 2, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stderr, /fleetd: unknown flag --bogus/);
      assert.doesNotMatch(r.stderr, /unknown flag --(pi-dir|claude-bin|mod-dir)/);
      assert.match(r.stderr, /--pi-dir/);
    });

    it('bin/fleet exits 2 with `fleet: no command`', () => {
      const r = run(path.join(rel, 'bin', 'fleet'), []);
      assert.equal(r.status, 2, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stderr, /^fleet: no command$/m);
    });
  });

  describe('argv and the runtime through the shims (stub entries)', () => {
    const CALLER = ['--dev', '--state-dir', '/tmp/a b', "it's *", '--pi-dir', '/by/hand'];
    const flags = (rel: string) => [
      '--claude-bin', path.join(rel, 'bin', 'claude'),
      '--mod-dir', path.join(rel, 'mod'),
      '--pi-dir', path.join(rel, 'pi', 'install'),
    ];

    it('bin/fleetd in a release (under a path with a space): the release flags, then the caller\'s arguments unchanged, under /usr/bin/node', () => {
      const rel = layRelease(path.join('a b', 'rel-stub'), 'stub', true);
      const out = printed(run(path.join(rel, 'bin', 'fleetd'), CALLER));
      assert.deepEqual(out, { who: 'dist/main', argv: [...flags(rel), ...CALLER], exec: NODE });
    });

    it('through `current -> <rel>` the flags name the real release dir, not `current` (G385)', () => {
      const rel = layRelease(path.join('share', 'a b 20261105-000000000000'), 'stub', true);
      const current = path.join(root, 'share', 'current');
      fs.symlinkSync(path.basename(rel), current);
      const out = printed(run(path.join(current, 'bin', 'fleetd'), CALLER));
      assert.deepEqual(out, { who: 'dist/main', argv: [...flags(rel), ...CALLER], exec: NODE });
      assert.ok(!out.argv.some((a) => a.includes('current')), `a flag names current: ${out.argv.join(' ')}`);
    });

    it('a decoy: a link to a checkout\'s bin/fleetd with a RELEASE.json beside the link\'s own dirs adds no flags and runs src', () => {
      const co = layCheckout('decoy-real', 'stub', true);
      const decoy = path.join(root, 'decoy');
      fs.mkdirSync(path.join(decoy, 'onpath'), { recursive: true });
      fs.writeFileSync(path.join(decoy, 'RELEASE.json'), '{}');
      fs.writeFileSync(path.join(decoy, 'onpath', 'RELEASE.json'), '{}');
      fs.symlinkSync(path.join(co, 'bin', 'fleetd'), path.join(decoy, 'onpath', 'fleetd'));
      const out = printed(run(path.join(decoy, 'onpath', 'fleetd'), CALLER));
      assert.deepEqual(out, { who: 'src/main', argv: CALLER, exec: NODE });
    });

    it('bin/fleet and bin/git-remote-fleet in a release run dist/ and add no release flags', () => {
      const rel = layRelease(path.join('a b', 'rel-stub-cli'), 'stub', true);
      const f = printed(run(path.join(rel, 'bin', 'fleet'), ['project', 'add', "/x y's *"]));
      assert.deepEqual(f, { who: 'dist/cli/fleet', argv: ['project', 'add', "/x y's *"], exec: NODE });
      const g = printed(run(path.join(rel, 'bin', 'git-remote-fleet'), ['origin', 'fleet::local/afward/scratch']));
      assert.deepEqual(g, { who: 'dist/cli/git-remote-fleet', argv: ['origin', 'fleet::local/afward/scratch'], exec: NODE });
    });

    it('in a checkout (no dist/) every shim runs src/ through tsx by absolute path, from cwd /, under /usr/bin/node', () => {
      const co = layCheckout('checkout-stub', 'stub');
      for (const s of SHIMS) {
        const out = printed(run(path.join(co, 'fleetd', 'bin', s), ['a', "b c'*"]));
        assert.deepEqual(out, { who: `src/${ENTRY[s]}`, argv: ['a', "b c'*"], exec: NODE }, s);
      }
    });

    it('a checkout with a stale dist/ but no RELEASE.json still runs src/ through tsx, with no release flags (G553)', () => {
      const co = layCheckout('checkout-with-dist', 'stub', true);
      for (const s of SHIMS) {
        for (const via of [path.join(co, 'fleetd', 'bin', s), path.join(co, 'bin', s)]) {
          const out = printed(run(via, ['a', "b c'*"]));
          assert.deepEqual(out, { who: `src/${ENTRY[s]}`, argv: ['a', "b c'*"], exec: NODE }, via);
        }
      }
    });

    it('in a checkout of the real src, bin/fleetd --bogus exits 2 with the usage', () => {
      const co = layCheckout('checkout-real', 'real');
      const r = run(path.join(co, 'fleetd', 'bin', 'fleetd'), ['--bogus']);
      assert.equal(r.status, 2, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stderr, /fleetd: unknown flag --bogus/);
      assert.match(r.stderr, /--pi-dir/);
    });
  });
});
