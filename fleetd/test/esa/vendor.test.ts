// Sub-item 0a: vendoring ESA from a named commit (STEP-2-PLAN §0 "The vendored ESA copy cannot run a job",
// "ESA's tree is dirty"; §3 0a; §6 G36; STEP-1-PLAN §1 "As built").
//
// Contract this file relies on, from ../../../scripts/vendor-esa.mjs (run as `node scripts/vendor-esa.mjs`
// from any cwd; the root postinstall and fleetd's `esa:build` run it with no flags):
//   --src <dir>      ESA's repo (default: <repo root>/../external-subagents)
//   --dest <dir>     where the package goes (default: <repo root>/node_modules/external-subagents)
//   --commit <rev>   the ESA commit to vendor (default: the pin, below); any rev git resolves to a commit
//   exit 0 on success; non-zero, with a message on stderr, on any failure.
// <repo root> is the parent of the script's own directory (import.meta.dirname/..), never the cwd or an npm_* /
// INIT_CWD variable. Every fixture run below runs a COPY of scripts/ inside a temp root (<tmp>/fleet/scripts/,
// <tmp>/fleet/package.json with its own pin, the fixture at <tmp>/external-subagents), so a wrong default can
// only land in the temp root, never in this repo's node_modules. The script may import only node builtins and
// files under scripts/ (the copy takes the whole directory).
//
// Rules pinned here that DESIGN.md and the plan leave implicit (the brief: vendor from a named commit exported
// elsewhere, never ESA's working tree, which is someone else's work in progress):
//   - The pin is the repo root package.json's `config.esa_commit`: a full 40-hex commit id in ESA's repo.
//     Moving the pin is a reviewed edit of that one field; no flag, no env var replaces it for postinstall.
//   - The copy is built from the commit's tree only: the commit is exported to a temp dir outside the source repo
//     (under os.tmpdir(), so $TMPDIR), the export's own `npm run build` (its package.json `build` script) makes
//     dist/, and the temp dir is removed afterwards, success or failure. The source's dist/, working-tree edits,
//     untracked files and later commits never reach the copy. A source with no node_modules/ still vendors (the
//     script may make the source's node_modules visible to the build, read-only; it never installs into it).
//   - Nothing in the source repo changes: no file outside .git is created, removed or touched (ignored ones
//     included, so no build into the source's dist/), and HEAD, refs, stashes and worktrees are as they were.
//     The index is not rewritten either: the dirty check reads status without optional locks
//     (`git --no-optional-locks status --porcelain`, or GIT_OPTIONAL_LOCKS=0), so a stat refresh never writes
//     another writer's index.
//   - The copy is exactly: package.json, dist/ (the whole build output), extensions/, assets/,
//     test/fake-router.ts, and VENDORED.json. Nothing else from the commit (no src/, docs/, scripts/, other tests,
//     no node_modules/, no .git).
//   - VENDORED.json is `{ commit, dirty, at, source_dirty }` (ruling on G36, 2026-10-20): `commit` the full
//     40-hex id the rev resolved to; `dirty` describes the vendored copy, so it is always false (the copy is the
//     commit's tree, exported, whatever the source's working tree holds); `at` an ISO 8601 time of the run;
//     `source_dirty` a boolean, true when the source's `git --no-optional-locks status --porcelain` lists
//     anything (ignored files are not listed, so a stale ignored dist/ alone is not dirty).
//   - A source whose working tree has uncommitted changes still vendors, with a warning on stderr that names
//     them as uncommitted (or dirty) and not vendored (G36). A clean source vendors with no such words on stderr.
//   - The copy replaces the old one (no stale file survives), and replaces npm's `file:` symlink at dest without
//     writing through it. A failed run (an unknown rev, a failing build, a failure while copying the build into
//     place) leaves the old copy exactly as it was: the copy is assembled aside and swapped in only when complete.
//     This holds with $TMPDIR on another device than dest (the real case: /tmp is tmpfs, the repo is not), so a
//     plain rename from the build dir into dest is not enough. After any run, success or failure, dest's parent
//     holds dest and nothing else (no staging or old copy left beside it), and $TMPDIR holds nothing new.
//   - fleetd's `esa:build` no longer runs ESA's build in ESA's tree (`npm --prefix ... run build`); it runs
//     vendor-esa.mjs, which builds the export.
//
// The "installed copy" tests check node_modules/external-subagents as the last `npm install` left it, against
// ESA's repo read-only (`git show`, `git ls-tree`, `git cat-file`; never `git status` there, which can rewrite
// the index). They fail until 0a is built and `npm install` (or `npm run esa:build`) is re-run.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { removeTree, tmpDir } from '../helpers/tmp.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const INSTALLED = path.join(REPO, 'node_modules', 'external-subagents');
const ESA = path.resolve(REPO, '..', 'external-subagents');
const ESA_PRESENT = fs.existsSync(path.join(ESA, '.git'));
const NO_ESA = ESA_PRESENT ? false : `ESA's repo is not at ${ESA}`;
const HEX40 = /^[0-9a-f]{40}$/;

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The environment for a script run: no npm_* or INIT_CWD from an outer `npm test`, TMPDIR as given. */
function scriptEnv(tmp?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('npm_') && k !== 'INIT_CWD') env[k] = v;
  if (tmp) env.TMPDIR = tmp;
  return env;
}

/**
 * Runs the fixture's copy of scripts/vendor-esa.mjs (<tmp>/fleet/scripts/), never the repo's: its defaults
 * resolve inside the temp root, so even a script that ignores the flags cannot reach this repo's node_modules.
 */
function runVendor(f: Fixture, args: string[], tmp?: string) {
  const r = spawnSync(process.execPath, [path.join(f.root, 'scripts', 'vendor-esa.mjs'), ...args], {
    cwd: tmpDir('fleetd-vendor-cwd-'), env: scriptEnv(tmp), encoding: 'utf8', timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

const why = (r: { status: number | null; stdout: string; stderr: string }) =>
  `exit ${r.status}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

/** After any run: dest's parent holds dest alone (present) or nothing (absent): no staging, no old copy beside it. */
function onlyDest(dest: string, present: boolean): void {
  assert.deepEqual(fs.readdirSync(path.dirname(dest)).sort(), present ? [path.basename(dest)] : [],
    `${path.dirname(dest)} holds ${present ? 'dest alone' : 'nothing'}`);
}

/**
 * A fresh temp dir on another device than `than` (for $TMPDIR, so the build dir and dest cannot be renamed into
 * one another), removed after the calling test; null when no candidate is on another device.
 */
function otherDeviceTmp(than: string): string | null {
  const dev = fs.statSync(than).dev;
  for (const base of ['/dev/shm', path.join(os.homedir(), '.cache')]) {
    try {
      if (fs.statSync(base).dev === dev) continue;
      const d = fs.mkdtempSync(path.join(base, 'fleetd-vendor-xdev-'));
      after(() => removeTree(d));
      if (fs.statSync(d).dev === dev) continue;
      return d;
    } catch {
      continue;
    }
  }
  return null;
}

/** The source repo's on-disk and git-side state, to compare after a run. */
function sourceStamp(src: string) {
  return { files: treeStamp(src), git: gitStamp(src) };
}

/** Every file under dir, relative, sorted (directories not listed). */
function filesUnder(dir: string, skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(r)) continue;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

/** path → size:mtimeNs for every file outside .git: any create, remove or touch shows. */
function treeStamp(dir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const rel of filesUnder(dir, (r) => r === '.git')) {
    const st = fs.statSync(path.join(dir, rel), { bigint: true });
    m.set(rel, `${st.size}:${st.mtimeNs}`);
  }
  return m;
}

/** The repo's git-side state a vendor run must leave alone. */
function gitStamp(dir: string) {
  return {
    head: git(dir, 'rev-parse', 'HEAD'),
    refs: git(dir, 'for-each-ref', '--format=%(refname) %(objectname)'),
    stash: git(dir, 'stash', 'list'),
    worktrees: git(dir, 'worktree', 'list', '--porcelain'),
    index: (() => { const st = fs.statSync(path.join(dir, '.git', 'index'), { bigint: true }); return `${st.size}:${st.mtimeNs}`; })(),
  };
}

/** dist/pi.js's EXTENSION and dist/sandbox.js's FORWARDER, as the vendored modules compute them. */
async function resolvedAssets(pkg: string): Promise<{ extension: string; forwarder: string }> {
  const pi = await import(pathToFileURL(path.join(pkg, 'dist', 'pi.js')).href);
  const sandbox = await import(pathToFileURL(path.join(pkg, 'dist', 'sandbox.js')).href);
  return { extension: pi.EXTENSION, forwarder: sandbox.FORWARDER };
}

function readVendored(pkg: string): { commit: unknown; dirty: unknown; at: unknown; source_dirty: unknown } {
  const f = path.join(pkg, 'VENDORED.json');
  assert.ok(fs.existsSync(f), `${f} is missing`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// ---------------------------------------------------------------------------------------------------------
// A fixture ESA repo: the files the vendor copies, plus ones it must not, and a build that is plain node
// (no dependencies), so the export's `npm run build` works without a node_modules/.

// marker BREAK: the build fails. Marker UNREADABLE: the build succeeds but leaves dist/zz-unreadable.js mode 000
// (named to sort last, so a copy that writes into dest file by file has clobbered the rest before it fails):
// copying the build out of the build dir then fails, which a rename within one device would not notice.
// dist/marker.js records the build's cwd (BUILT_IN), so a test can see where the build ran.
const BUILD_MJS = `import fs from 'node:fs';
const marker = fs.readFileSync('src/marker.ts', 'utf8').trim();
if (marker === 'BREAK') { console.error('fixture build: broken on purpose'); process.exit(1); }
fs.mkdirSync('dist/mcp', { recursive: true });
fs.writeFileSync('dist/index.js', 'export const x = 1;\\n');
fs.writeFileSync('dist/index.d.ts', 'export declare const x = 1;\\n');
fs.writeFileSync('dist/marker.js', 'export const MARKER = ' + JSON.stringify(marker) + ';\\nexport const BUILT_IN = ' + JSON.stringify(process.cwd()) + ';\\n');
fs.writeFileSync('dist/mcp/server.js', 'export {};\\n');
fs.writeFileSync('dist/pi.js', 'import { fileURLToPath } from "node:url";\\nexport const EXTENSION = fileURLToPath(new URL("../extensions/esa.ts", import.meta.url));\\n');
fs.writeFileSync('dist/sandbox.js', 'import { fileURLToPath } from "node:url";\\nexport const FORWARDER = fileURLToPath(new URL("../assets/forwarder.mjs", import.meta.url));\\n');
if (marker === 'UNREADABLE') { fs.writeFileSync('dist/zz-unreadable.js', '// unreadable\\n'); fs.chmodSync('dist/zz-unreadable.js', 0); }
`;

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
}

function commitAll(dir: string, msg: string): string {
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD').trim();
}

function versionFiles(v: string): Record<string, string> {
  return {
    'src/marker.ts': `${v}\n`,
    'extensions/esa.ts': `// extension ${v}\nimport { x } from "./spill-rule.ts";\nexport default x;\n`,
    'extensions/spill-rule.ts': `// spill rule ${v}\nexport const x = 1;\n`,
    'assets/forwarder.mjs': `// forwarder ${v}\n`,
    'test/fake-router.ts': `// fake router ${v}\nexport class FakeRouter {}\n`,
    'package.json': JSON.stringify({
      name: 'external-subagents', version: `0.0.${v === 'A' ? 1 : 2}`, type: 'module',
      exports: { './core': './dist/index.js' }, scripts: { build: 'node build.mjs' }, marker: v,
    }, null, 2) + '\n',
  };
}

interface Fixture { src: string; root: string; a: string; b: string; broken: string; unreadable: string }

/**
 * Commit A, commit B (HEAD; every vendored file differs from A), a stale ignored dist/ that is neither commit's
 * build, and (dirty, the default) a dirty working tree on top: edited tracked files, an untracked src file.
 * `broken` and `unreadable` are commits on side branches off A (see BUILD_MJS).
 * `root` is the temp repo root beside it: <tmp>/fleet with a copy of this repo's scripts/ and a package.json
 * pinning commit A (so the pin is neither HEAD nor the working tree).
 */
function fixture({ dirty = true }: { dirty?: boolean } = {}): Fixture {
  const base = tmpDir('fleetd-vendor-src-');
  const src = path.join(base, 'external-subagents');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  writeTree(src, {
    '.gitignore': 'node_modules/\ndist/\n.esa/\n',
    'README.md': '# fixture esa\n',
    'build.mjs': BUILD_MJS,
    'docs/DESIGN.md': '# design\n',
    'scripts/deploy.sh': '#!/bin/sh\n',
    'test/helpers.ts': '// not vendored\n',
    'test/other.test.ts': '// not vendored\n',
    'tsconfig.json': '{}\n',
    ...versionFiles('A'),
  });
  const a = commitAll(src, 'A');
  git(src, 'checkout', '-q', '-b', 'side');
  writeTree(src, { 'src/marker.ts': 'BREAK\n' });
  const broken = commitAll(src, 'broken build');
  git(src, 'checkout', '-q', '-b', 'side-unreadable', a);
  writeTree(src, { 'src/marker.ts': 'UNREADABLE\n' });
  const unreadable = commitAll(src, 'build leaves an unreadable file');
  git(src, 'checkout', '-q', 'main');
  writeTree(src, versionFiles('B'));
  const b = commitAll(src, 'B');
  writeTree(src, {
    'dist/index.js': 'export const x = "STALE";\n',
    'dist/marker.js': 'export const MARKER = "STALE";\n',
    'dist/stale-only.js': '// only in the stale build\n',
  });
  if (dirty) {
    writeTree(src, {
      'src/marker.ts': 'DIRTY\n',
      'extensions/esa.ts': '// extension DIRTY\n',
      'src/extra.ts': '// untracked\n',
    });
    // A tracked file whose content is unchanged but whose mtime moved: a plain `git status` would refresh the
    // index and rewrite it; one without optional locks does not.
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(src, 'README.md'), later, later);
  }
  const root = path.join(base, 'fleet');
  fs.cpSync(path.join(REPO, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'),
    JSON.stringify({ name: 'fleet-vendor-fixture', private: true, config: { esa_commit: a } }, null, 2) + '\n');
  return { src, root, a, b, broken, unreadable };
}

const VENDORED_LAYOUT = ['VENDORED.json', 'assets', 'dist', 'extensions', 'package.json', 'test'];

/** The real install as it was when this file loaded: the fixture runs must never touch it. */
const INSTALLED_BEFORE = fs.existsSync(INSTALLED) ? treeStamp(INSTALLED) : null;

describe('vendor-esa.mjs against a fixture ESA repo', () => {
  it('vendors the named commit: its files and its build, not HEAD, the working tree or the stale dist/', async () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.a.slice(0, 7)]);
    assert.equal(r.status, 0, why(r));
    assert.equal(fs.readFileSync(path.join(dest, 'extensions', 'esa.ts'), 'utf8'), versionFiles('A')['extensions/esa.ts']);
    assert.equal(fs.readFileSync(path.join(dest, 'extensions', 'spill-rule.ts'), 'utf8'), versionFiles('A')['extensions/spill-rule.ts']);
    assert.equal(fs.readFileSync(path.join(dest, 'assets', 'forwarder.mjs'), 'utf8'), '// forwarder A\n');
    assert.equal(fs.readFileSync(path.join(dest, 'test', 'fake-router.ts'), 'utf8'), versionFiles('A')['test/fake-router.ts']);
    assert.equal(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'), versionFiles('A')['package.json']);
    const { MARKER } = await import(pathToFileURL(path.join(dest, 'dist', 'marker.js')).href);
    assert.equal(MARKER, 'A', 'dist/ is the export\'s own build of commit A');
    assert.ok(!fs.existsSync(path.join(dest, 'dist', 'stale-only.js')), 'the source\'s stale dist/ is not copied');
    onlyDest(dest, true);
  });

  it('with no flags: vendors the pin from <root>/../external-subagents into <root>/node_modules/external-subagents, replacing npm\'s symlink', async () => {
    const f = fixture();
    const dest = path.join(f.root, 'node_modules', 'external-subagents');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(f.src, dest); // as npm leaves a `file:` dependency before postinstall
    const before = sourceStamp(f.src);
    const r = runVendor(f, []);
    assert.equal(r.status, 0, why(r));
    assert.ok(!fs.lstatSync(dest).isSymbolicLink(), 'the symlink is replaced by a copy');
    assert.equal(readVendored(dest).commit, f.a, 'the pin (config.esa_commit), not HEAD');
    assert.equal(fs.readFileSync(path.join(dest, 'extensions', 'esa.ts'), 'utf8'), versionFiles('A')['extensions/esa.ts']);
    const { MARKER } = await import(pathToFileURL(path.join(dest, 'dist', 'marker.js')).href);
    assert.equal(MARKER, 'A');
    onlyDest(dest, true);
    assert.deepEqual(sourceStamp(f.src), before, 'nothing written through the symlink into the source');
  });

  it('the copy is exactly package.json, dist/, extensions/, assets/, test/fake-router.ts and VENDORED.json', () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r.status, 0, why(r));
    assert.deepEqual(fs.readdirSync(dest).sort(), VENDORED_LAYOUT);
    assert.deepEqual(fs.readdirSync(path.join(dest, 'test')), ['fake-router.ts']);
    assert.deepEqual(filesUnder(path.join(dest, 'extensions')), ['esa.ts', 'spill-rule.ts']);
    assert.deepEqual(filesUnder(path.join(dest, 'assets')), ['forwarder.mjs']);
    assert.deepEqual(filesUnder(path.join(dest, 'dist')),
      ['index.d.ts', 'index.js', 'marker.js', 'mcp/server.js', 'pi.js', 'sandbox.js'], 'the whole build output, nothing else');
    onlyDest(dest, true);
  });

  it('dist/pi.js and dist/sandbox.js resolve to the vendored extensions/esa.ts and assets/forwarder.mjs', async () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r.status, 0, why(r));
    const { extension, forwarder } = await resolvedAssets(dest);
    assert.equal(extension, path.join(dest, 'extensions', 'esa.ts'));
    assert.equal(forwarder, path.join(dest, 'assets', 'forwarder.mjs'));
    assert.ok(fs.existsSync(extension) && fs.existsSync(forwarder));
    onlyDest(dest, true);
  });

  it('VENDORED.json records the full commit id the rev resolved to, dirty false, source_dirty true, and the time', () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const before = Date.now();
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', 'main~1']);
    const afterT = Date.now();
    assert.equal(r.status, 0, why(r));
    const v = readVendored(dest);
    assert.equal(v.commit, f.a, 'main~1 is commit A, recorded as its full id');
    assert.equal(v.dirty, false, 'dirty describes the copy: the commit\'s tree, whatever the source\'s working tree holds');
    assert.equal(v.source_dirty, true, 'the source\'s working tree has uncommitted changes');
    assert.equal(typeof v.at, 'string');
    const at = Date.parse(v.at as string);
    assert.ok(Number.isFinite(at), `at is an ISO time: ${String(v.at)}`);
    assert.ok(at >= before - 1000 && at <= afterT + 1000, `at is the run's time: ${String(v.at)}`);
    onlyDest(dest, true);
  });

  it('warns that the source\'s uncommitted changes are not vendored', () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r.status, 0, why(r));
    assert.match(r.stderr, /uncommitted|dirty/i, why(r));
    onlyDest(dest, true);
  });

  it('a clean source (a stale ignored dist/ only) vendors with no dirty warning and source_dirty false', () => {
    const f = fixture({ dirty: false });
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r.status, 0, why(r));
    assert.doesNotMatch(r.stderr, /uncommitted|dirty/i, why(r));
    const v = readVendored(dest);
    assert.equal(v.dirty, false);
    assert.equal(v.source_dirty, false);
    onlyDest(dest, true);
  });

  it('leaves the source repo as it was: no file outside .git touched (ignored ones included), HEAD, refs, stashes, worktrees, index', () => {
    const f = fixture();
    const before = sourceStamp(f.src);
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.a]);
    assert.equal(r.status, 0, why(r));
    assert.deepEqual(sourceStamp(f.src), before);
    assert.equal(fs.readFileSync(path.join(f.src, 'dist', 'marker.js'), 'utf8'), 'export const MARKER = "STALE";\n');
    onlyDest(dest, true);
  });

  it('builds in a temp dir under $TMPDIR and removes it afterwards', async () => {
    const f = fixture();
    const tmp = tmpDir('fleetd-vendor-tmp-');
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.a], tmp);
    assert.equal(r.status, 0, why(r));
    const { BUILT_IN } = await import(pathToFileURL(path.join(dest, 'dist', 'marker.js')).href);
    assert.ok(String(BUILT_IN).startsWith(fs.realpathSync(tmp) + path.sep), `the build ran under $TMPDIR: ${BUILT_IN}`);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing left under TMPDIR');
    onlyDest(dest, true);
  });

  it('with $TMPDIR on another device than dest: vendors, then replaces the copy, building under $TMPDIR', async (t) => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const tmp = otherDeviceTmp(path.dirname(dest));
    if (!tmp) return t.skip(`no writable dir on another device than ${path.dirname(dest)}`);
    assert.notEqual(fs.statSync(tmp).dev, fs.statSync(path.dirname(dest)).dev);
    const r1 = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.a], tmp);
    assert.equal(r1.status, 0, why(r1));
    onlyDest(dest, true);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing left under TMPDIR');
    const r2 = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b], tmp);
    assert.equal(r2.status, 0, why(r2));
    assert.equal(readVendored(dest).commit, f.b);
    const { MARKER, BUILT_IN } = await import(pathToFileURL(path.join(dest, 'dist', 'marker.js')).href);
    assert.equal(MARKER, 'B');
    assert.ok(String(BUILT_IN).startsWith(fs.realpathSync(tmp) + path.sep), `the build ran under $TMPDIR: ${BUILT_IN}`);
    onlyDest(dest, true);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing left under TMPDIR');
  });

  it('a second run replaces the copy: no stale file survives', () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r1 = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r1.status, 0, why(r1));
    onlyDest(dest, true);
    fs.writeFileSync(path.join(dest, 'dist', 'leftover.js'), '// stale\n');
    fs.writeFileSync(path.join(dest, 'leftover.txt'), 'stale\n');
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.a]);
    assert.equal(r.status, 0, why(r));
    assert.deepEqual(fs.readdirSync(dest).sort(), VENDORED_LAYOUT);
    assert.ok(!fs.existsSync(path.join(dest, 'dist', 'leftover.js')));
    assert.equal(readVendored(dest).commit, f.a);
    onlyDest(dest, true);
  });

  it('an unknown rev fails, names the rev, and leaves the old copy and the source exactly as they were', () => {
    const f = fixture();
    const tmp = tmpDir('fleetd-vendor-tmp-');
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r1 = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r1.status, 0, why(r1));
    const before = treeStamp(dest);
    const src = sourceStamp(f.src);
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', 'no-such-rev-0a'], tmp);
    assert.notEqual(r.status, 0, why(r));
    assert.match(r.stderr, /no-such-rev-0a/, why(r));
    assert.deepEqual(treeStamp(dest), before);
    onlyDest(dest, true);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing left under TMPDIR');
    assert.deepEqual(sourceStamp(f.src), src);
  });

  it('a failing build fails the run and leaves the old copy and the source exactly as they were', () => {
    const f = fixture();
    const tmp = tmpDir('fleetd-vendor-tmp-');
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const r1 = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b]);
    assert.equal(r1.status, 0, why(r1));
    const before = treeStamp(dest);
    const src = sourceStamp(f.src);
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.broken], tmp);
    assert.notEqual(r.status, 0, why(r));
    assert.deepEqual(treeStamp(dest), before);
    onlyDest(dest, true);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing left under TMPDIR');
    assert.deepEqual(sourceStamp(f.src), src);
  });

  it('a failure while copying the build into place ($TMPDIR on another device) leaves the old copy exactly as it was', (t) => {
    if (process.getuid?.() === 0) return t.skip('root reads a mode-000 file, so the copy would not fail');
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const tmp = otherDeviceTmp(path.dirname(dest));
    if (!tmp) return t.skip(`no writable dir on another device than ${path.dirname(dest)}`);
    const r1 = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.b], tmp);
    assert.equal(r1.status, 0, why(r1));
    onlyDest(dest, true);
    const before = treeStamp(dest);
    const src = sourceStamp(f.src);
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.unreadable], tmp);
    assert.notEqual(r.status, 0, `a build with an unreadable dist/ file cannot be copied across devices\n${why(r)}`);
    assert.deepEqual(treeStamp(dest), before, 'the old copy is untouched: the new one was assembled aside');
    assert.equal(readVendored(dest).commit, f.b);
    onlyDest(dest, true);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing left under TMPDIR');
    assert.deepEqual(sourceStamp(f.src), src);
  });

  it('a first run that fails creates no copy', () => {
    const f = fixture();
    const dest = path.join(tmpDir('fleetd-vendor-dest-'), 'external-subagents');
    const src = sourceStamp(f.src);
    const r = runVendor(f, ['--src', f.src, '--dest', dest, '--commit', f.broken]);
    assert.notEqual(r.status, 0, why(r));
    assert.ok(!fs.existsSync(dest), 'no half-built package at dest');
    onlyDest(dest, false);
    assert.deepEqual(sourceStamp(f.src), src);
  });

  it('(last) none of these runs touched the real node_modules/external-subagents', () => {
    assert.deepEqual(fs.existsSync(INSTALLED) ? treeStamp(INSTALLED) : null, INSTALLED_BEFORE);
  });
});

// ---------------------------------------------------------------------------------------------------------

function rootPackage(): { config?: { esa_commit?: unknown }; scripts?: Record<string, string> } {
  return JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
}

function pin(): string {
  const c = rootPackage().config?.esa_commit;
  assert.equal(typeof c, 'string', 'package.json config.esa_commit is set');
  assert.match(c as string, HEX40, 'the pin is a full 40-hex commit id');
  return c as string;
}

describe('the commit pin and the scripts that vendor', () => {
  it('the root package.json pins ESA by a full commit id that exists in ESA\'s repo', { skip: NO_ESA }, () => {
    const c = pin();
    assert.equal(git(ESA, 'cat-file', '-t', c).trim(), 'commit');
  });

  it('postinstall and fleetd\'s esa:build run vendor-esa.mjs; esa:build no longer builds ESA\'s working tree', () => {
    assert.match(rootPackage().scripts?.postinstall ?? '', /vendor-esa\.mjs/);
    const fleetd = JSON.parse(fs.readFileSync(path.join(REPO, 'fleetd', 'package.json'), 'utf8'));
    const build: string = fleetd.scripts?.['esa:build'] ?? '';
    assert.match(build, /vendor-esa\.mjs/);
    assert.doesNotMatch(build, /--prefix\s+\S*external-subagents/, 'no `npm --prefix <ESA> run build` in ESA\'s tree');
  });
});

describe('the installed copy (node_modules/external-subagents)', () => {
  it('has the vendored layout', () => {
    assert.deepEqual(fs.readdirSync(INSTALLED).sort(), VENDORED_LAYOUT);
    assert.deepEqual(fs.readdirSync(path.join(INSTALLED, 'test')), ['fake-router.ts']);
  });

  it('dist/pi.js and dist/sandbox.js resolve to files that exist (extensions/esa.ts, assets/forwarder.mjs)', async () => {
    const { extension, forwarder } = await resolvedAssets(INSTALLED);
    assert.equal(extension, path.join(INSTALLED, 'extensions', 'esa.ts'));
    assert.equal(forwarder, path.join(INSTALLED, 'assets', 'forwarder.mjs'));
    assert.ok(fs.existsSync(extension), `${extension} exists`);
    assert.ok(fs.existsSync(forwarder), `${forwarder} exists`);
  });

  it('every relative import in extensions/ resolves inside the copy', () => {
    const dir = path.join(INSTALLED, 'extensions');
    assert.ok(fs.existsSync(dir), `${dir} exists`);
    for (const rel of filesUnder(dir)) {
      const body = fs.readFileSync(path.join(dir, rel), 'utf8');
      for (const m of body.matchAll(/\bfrom\s+["'](\.{1,2}\/[^"']+)["']/g)) {
        const target = path.resolve(dir, path.dirname(rel), m[1]!);
        assert.ok(fs.existsSync(target), `extensions/${rel} imports ${m[1]}: ${target} is missing`);
      }
    }
  });

  it('VENDORED.json names the pinned commit, the copy clean, the source\'s state recorded', () => {
    const v = readVendored(INSTALLED);
    assert.equal(v.commit, pin());
    assert.equal(v.dirty, false);
    assert.equal(typeof v.source_dirty, 'boolean', 'source_dirty records ESA\'s working tree at the run (not ours to pin)');
    assert.ok(Number.isFinite(Date.parse(String(v.at))), `at is an ISO time: ${String(v.at)}`);
  });

  it('its package.json, extensions/, assets/ and test/fake-router.ts are the pinned commit\'s', { skip: NO_ESA }, () => {
    const c = pin();
    const tracked = git(ESA, 'ls-tree', '-r', '--name-only', c).split('\n').filter(Boolean);
    const want = tracked.filter((p) => p === 'package.json' || p === 'test/fake-router.ts' || p.startsWith('extensions/') || p.startsWith('assets/'));
    assert.ok(want.includes('extensions/esa.ts') && want.includes('assets/forwarder.mjs'), `the pin has both: ${want.join(', ')}`);
    for (const p of want) {
      const there = path.join(INSTALLED, p);
      assert.ok(fs.existsSync(there), `${p} is vendored`);
      assert.equal(fs.readFileSync(there, 'utf8'), git(ESA, 'show', `${c}:${p}`), `${p} matches ${c.slice(0, 7)}`);
    }
    const got = [
      ...filesUnder(path.join(INSTALLED, 'extensions')).map((p) => `extensions/${p}`),
      ...filesUnder(path.join(INSTALLED, 'assets')).map((p) => `assets/${p}`),
    ].sort();
    assert.deepEqual(got, want.filter((p) => p !== 'package.json' && p !== 'test/fake-router.ts').sort(), 'no file the commit lacks');
  });

  it('dist/ is a build of the pinned commit\'s src/: one .js per src .ts, none for a file the commit lacks', { skip: NO_ESA }, () => {
    const c = pin();
    const srcTs = git(ESA, 'ls-tree', '-r', '--name-only', c, 'src').split('\n')
      .filter((p) => p.endsWith('.ts') && !p.endsWith('.d.ts'))
      .map((p) => p.replace(/^src\//, '').replace(/\.ts$/, '.js')).sort();
    const distJs = filesUnder(path.join(INSTALLED, 'dist')).filter((p) => p.endsWith('.js')).sort();
    assert.deepEqual(distJs, srcTs);
  });
});
