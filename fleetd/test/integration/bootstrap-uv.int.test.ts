// 6b, integration: uv's offline sdist build from a find-links dir (STEP-2-PLAN §0 step-0 checks "uv's offline
// sdist build from a find-links dir. Gates 6b's uv driver", §3 6b; DESIGN §4 Bootstrap "uv", "Caches"; SPIKE.md
// §11 items 1 and 3; G143, G144). The uv driver's own steps (test/runners/bootstrap/uv.test.ts pins their
// argv) run against the real uv: the fetch on the host (nothing is downloaded: the only dependency is
// sdist-only), the build in fleetd's real script line (no network) with the cache laid out as
// readOnlyCache() says. No network is used: the package and its build backend are made here, offline.
//
// Run by the orchestrator: `node --import tsx --test test/integration/bootstrap-uv.int.test.ts` from fleetd/.
// Skipped, with the reason, when uv, /usr/bin/python3 or a working bwrap is missing. The scratch root is
// under ~/.cache/fleet/int-tmp, not /tmp: the line mounts a tmpfs on /tmp (and on HOME, here a dir of the
// root), and a cache inside either would be writable by accident, hiding what G143 is about.
//
// Pinned here (2026-10-28, uv 0.12.21; the scratch checks behind them are in the report):
//   - downloads() lists the sdist uv.lock names with its hash; fleetd copies it (and, by hand here, the
//     backend's wheel: how fleetd learns those wheels is open, G223) into the find-links dir.
//   - The fetch step (`uv sync --frozen --no-build ... --no-install-package tinydep`) succeeds and installs
//     nothing it would have to build.
//   - Without `--no-cache`, `uv pip sync` fails under G143's layout (it locks and writes sdists-v9); the
//     driver's build steps (with it) succeed offline and the package imports (G144's route, G224).
//   - A test run under the same layout can run `uv run --offline --frozen --no-sync` (the tmpfs root takes
//     uv's lock; a plain read-only root fails with EROFS).
//   - A find-links sdist whose bytes differ from uv.lock's hash fails the build (--require-hashes).
//   - `uv lock --no-build` on a new sdist-only dependency fails; the driver's resolveFailure() turns uv's
//     real output into an sdist-only finding for it (G144's needs-human ask).
//
// Until src/runners/bootstrap/uv.ts exists (and bwrap.ts takes LineSpec.tmpfs, G220) this file fails.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MergeConfig } from '../../src/config/types.ts';
import type { EcoCtx, Step } from '../../src/runners/bootstrap/eco.ts';
import { uv } from '../../src/runners/bootstrap/uv.ts';
import { scriptLine, type LineSpec } from '../../src/sandbox/bwrap.ts';
import { removeTree } from '../helpers/tmp.ts';

const BWRAP = '/usr/bin/bwrap';
const PY = '/usr/bin/python3';
const UV = [...(process.env.PATH ?? '').split(':'), path.join(os.homedir(), '.local', 'bin')].map((d) => path.join(d, 'uv')).find((p) => p !== '/uv' && fs.existsSync(p));

function skip(): string | false {
  if (UV === undefined) return 'uv is not installed (not on PATH or in ~/.local/bin)';
  if (!fs.existsSync(PY)) return `${PY} is absent`;
  const r = spawnSync(BWRAP, ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  return r.status === 0 ? false : `bwrap cannot run here (${r.error?.message ?? `exit ${r.status}`})`;
}
const SKIP = skip();
if (SKIP) process.stdout.write(`SKIP bootstrap-uv: ${SKIP}\n`);

// A PEP 517 backend wheel (tinyback) and an sdist (tinydep 0.1) that needs it: made offline, by hand.
const MAKE = String.raw`
import base64, hashlib, io, os, sys, tarfile, zipfile
out = sys.argv[1]
def rec(d): return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(d).digest()).rstrip(b"=").decode()
backend = rb'''
import os, zipfile, base64, hashlib
def _rec(d): return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(d).digest()).rstrip(b"=").decode()
def get_requires_for_build_wheel(config_settings=None): return []
def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    di = "tinydep-0.1.dist-info"
    files = {"tinydep.py": open("tinydep.py", "rb").read(),
             di + "/METADATA": b"Metadata-Version: 2.1\nName: tinydep\nVersion: 0.1\n",
             di + "/WHEEL": b"Wheel-Version: 1.0\nGenerator: tinyback\nRoot-Is-Purelib: true\nTag: py3-none-any\n"}
    name = "tinydep-0.1-py3-none-any.whl"
    with zipfile.ZipFile(os.path.join(wheel_directory, name), "w") as z:
        for k, v in files.items(): z.writestr(k, v)
        z.writestr(di + "/RECORD", "".join(k + "," + _rec(v) + "," + str(len(v)) + "\n" for k, v in files.items()) + di + "/RECORD,,\n")
    return name
'''
files = {"tinyback.py": backend,
         "tinyback-1.0.dist-info/METADATA": b"Metadata-Version: 2.1\nName: tinyback\nVersion: 1.0\n",
         "tinyback-1.0.dist-info/WHEEL": b"Wheel-Version: 1.0\nGenerator: hand\nRoot-Is-Purelib: true\nTag: py3-none-any\n"}
with zipfile.ZipFile(os.path.join(out, "tinyback-1.0-py3-none-any.whl"), "w") as z:
    for k, v in files.items(): z.writestr(k, v)
    z.writestr("tinyback-1.0.dist-info/RECORD", "".join(k + "," + rec(v) + "," + str(len(v)) + "\n" for k, v in files.items()) + "tinyback-1.0.dist-info/RECORD,,\n")
with tarfile.open(os.path.join(out, "tinydep-0.1.tar.gz"), "w:gz") as t:
    for n, d in [("pyproject.toml", b'[build-system]\nrequires = ["tinyback"]\nbuild-backend = "tinyback"\n[project]\nname = "tinydep"\nversion = "0.1"\n'),
                 ("PKG-INFO", b"Metadata-Version: 2.1\nName: tinydep\nVersion: 0.1\n"), ("tinydep.py", b"VALUE = 42\n")]:
        i = tarfile.TarInfo("tinydep-0.1/" + n); i.size = len(d); t.addfile(i, io.BytesIO(d))
`;
const SDIST_URL = 'https://files.pythonhosted.org/packages/00/00/tinydep-0.1.tar.gz';
const PYPROJECT = '[project]\nname = "app"\nversion = "0"\nrequires-python = ">=3.10"\ndependencies = ["tinydep"]\n\n[tool.uv]\npackage = false\n';
const MERGE: MergeConfig = { target: 'main', unit_test: 'true', ecosystems: ['uv'], inputs: [], build_scripts: ['tinydep'], network_exceptions: [], land: 'build', approval: 'report' };

interface Fx { root: string; dists: string; home: string; hash: string }
let fx: Fx;

function lockFor(hash: string, size: number): string {
  return `version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n[[package]]\nname = "app"\nversion = "0"\nsource = { virtual = "." }\ndependencies = [\n    { name = "tinydep" },\n]\n\n[package.metadata]\nrequires-dist = [{ name = "tinydep" }]\n\n[[package]]\nname = "tinydep"\nversion = "0.1"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = "${SDIST_URL}", hash = "sha256:${hash}", size = ${size} }\n`;
}

/** A worktree with the project and uv.lock, a cache and find-links dir; `tamper` corrupts the downloaded sdist. */
async function project(name: string, o: { tamper?: boolean } = {}): Promise<EcoCtx> {
  const base = path.join(fx.root, name);
  const c: EcoCtx = {
    worktree: path.join(base, 'wt'), cache: path.join(base, 'pkg', 'uv'), findLinks: path.join(base, 'pkg', 'find-links', 'uv'),
    tools: { uv: UV!, python: PY }, merge: MERGE, minReleaseAgeDays: 7, now: Date.now(),
  };
  for (const d of [c.worktree, c.cache, c.findLinks]) fs.mkdirSync(d, { recursive: true });
  const sdist = path.join(fx.dists, 'tinydep-0.1.tar.gz');
  fs.writeFileSync(path.join(c.worktree, 'pyproject.toml'), PYPROJECT);
  fs.writeFileSync(path.join(c.worktree, 'uv.lock'), lockFor(fx.hash, fs.statSync(sdist).size));
  const dl = await uv.downloads!(c);
  assert.deepEqual(dl, [{ url: SDIST_URL, sha256: fx.hash, file: 'tinydep-0.1.tar.gz' }]);
  fs.copyFileSync(sdist, path.join(c.findLinks, dl[0]!.file)); // fleetd's download, stood in for
  if (o.tamper) fs.appendFileSync(path.join(c.findLinks, dl[0]!.file), 'X');
  fs.copyFileSync(path.join(fx.dists, 'tinyback-1.0-py3-none-any.whl'), path.join(c.findLinks, 'tinyback-1.0-py3-none-any.whl')); // G223
  return c;
}

const PATH_INSIDE = () => `${path.dirname(UV!)}:/usr/bin:/bin`;

/** A step on the host (the fetch: nothing to download here). */
function onHost(c: EcoCtx, s: Step) {
  return spawnSync(s.argv[0]!, s.argv.slice(1), { cwd: c.worktree, env: { PATH: PATH_INSIDE(), HOME: fx.home, ...s.env }, encoding: 'utf8' });
}

/** A step in fleetd's script line: no network, the worktree rw, the cache as readOnlyCache, find-links ro. */
function inLine(c: EcoCtx, argv: string[], env: Record<string, string>) {
  const layout = uv.readOnlyCache(c);
  const spec: LineSpec & { tmpfs: string[] } = {
    cwd: c.worktree, ro: [c.findLinks, ...layout.ro], rw: [c.worktree], homeBinds: [], masked: [],
    env: { PATH: PATH_INSIDE(), HOME: fx.home, ...env }, command: argv, home: fx.home, tmpfs: layout.tmpfs,
  };
  return spawnSync(BWRAP, scriptLine(spec), { cwd: '/', env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 120_000 });
}
const out = (r: { stdout: string; stderr: string }) => `${r.stdout}${r.stderr}`;
const importsTinydep = (c: EcoCtx) => spawnSync(path.join(c.worktree, '.venv', 'bin', 'python'), ['-c', 'import tinydep; print(tinydep.VALUE)'], { encoding: 'utf8' });

describe("uv's offline sdist build from a find-links dir (G144) under G143's cache layout", { skip: SKIP, timeout: 300_000 }, () => {
  before(() => {
    const parent = path.join(os.homedir(), '.cache', 'fleet', 'int-tmp');
    fs.mkdirSync(parent, { recursive: true });
    const root = fs.mkdtempSync(path.join(parent, 'bootstrap-uv-'));
    const dists = path.join(root, 'dists');
    const home = path.join(root, 'home');
    fs.mkdirSync(dists);
    fs.mkdirSync(home);
    const r = spawnSync(PY, ['-I', '-c', MAKE, dists], { encoding: 'utf8' });
    assert.equal(r.status, 0, `harness: making the dists: ${out(r)}`);
    const hash = createHash('sha256').update(fs.readFileSync(path.join(dists, 'tinydep-0.1.tar.gz'))).digest('hex');
    fx = { root, dists, home, hash };
  });
  after(() => { if (fx) removeTree(fx.root); });

  it('the fetch installs nothing it would have to build', async () => {
    const c = await project('fetch');
    for (const s of uv.fetch(c) as Step[]) {
      const r = onHost(c, s);
      assert.equal(r.status, 0, `${s.name}: ${out(r)}`);
    }
    assert.ok(fs.existsSync(path.join(c.worktree, '.venv')), 'the venv exists');
    assert.notEqual(importsTinydep(c).status, 0, 'tinydep is not installed yet');
  });

  it('without --no-cache, pip sync fails under the read-only layout (why the driver passes it, G224)', async () => {
    const c = await project('guard');
    for (const s of uv.fetch(c) as Step[]) assert.equal(onHost(c, s).status, 0);
    const [exp, sync] = uv.build(c) as Step[];
    assert.equal(inLine(c, exp!.argv, exp!.env).status, 0, 'harness: the export');
    assert.ok(sync!.argv.includes('--no-cache'));
    const r = inLine(c, sync!.argv.filter((a: string) => a !== '--no-cache'), sync!.env);
    assert.notEqual(r.status, 0, `it should fail: ${out(r)}`);
    assert.match(out(r), /Read-only file system/, 'for the read-only sdists-v9, not something else');
  });

  it("the driver's build steps, offline in the line: tinydep is built from find-links and imports", async () => {
    const c = await project('build');
    for (const s of uv.fetch(c) as Step[]) assert.equal(onHost(c, s).status, 0);
    for (const s of uv.build(c) as Step[]) {
      const r = inLine(c, s.argv, s.env);
      assert.equal(r.status, 0, `${s.name}: ${out(r)}`);
    }
    const r = importsTinydep(c);
    assert.equal(r.stdout.trim(), '42', out(r));
    const exported = [...(uv.build(c) as Step[])[0]!.argv].find((a, i, all) => all[i - 1] === '-o' || all[i - 1] === '--output-file' || a.startsWith('--output-file='))!.replace(/^--output-file=/, '');
    assert.ok(fs.existsSync(exported) && exported.startsWith(path.join(c.worktree, '.venv') + path.sep), `the export went under .venv: ${exported}`);
    const run = inLine(c, [UV!, 'run', '--offline', '--frozen', '--no-sync', 'python', '-c', 'import tinydep'], { UV_CACHE_DIR: c.cache, UV_PYTHON_DOWNLOADS: 'never', UV_PYTHON: PY });
    assert.equal(run.status, 0, `a test run under readOnlyCache: ${out(run)}`);
  });

  it('a find-links sdist that does not match the lock fails the build', async () => {
    const c = await project('tamper', { tamper: true });
    for (const s of uv.fetch(c) as Step[]) assert.equal(onHost(c, s).status, 0);
    const codes = (uv.build(c) as Step[]).map((s) => inLine(c, s.argv, s.env));
    assert.ok(codes.some((r) => r.status !== 0), 'a step failed');
    assert.match(codes.map(out).join('\n'), /hash/i);
    assert.notEqual(importsTinydep(c).status, 0);
  });

  it('a new sdist-only dependency: uv lock --no-build fails and resolveFailure names it (G144)', async () => {
    const c = await project('resolve');
    fs.rmSync(path.join(c.worktree, 'uv.lock'));
    const r = inLine(c, [UV!, 'lock', '--no-build', '--offline', '--no-index', '--find-links', c.findLinks], { UV_CACHE_DIR: path.join(c.worktree, '.uvc'), UV_PYTHON_DOWNLOADS: 'never', UV_PYTHON: PY });
    assert.notEqual(r.status, 0, out(r));
    const f = uv.resolveFailure!(out(r));
    assert.equal(f?.kind, 'sdist-only', out(r));
    assert.equal(f?.package, 'tinydep');
  });
});
