// 6b, the uv driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "uv", "Policy comes from fleetd", "Caches",
// "Toolchains"; SPIKE.md §11 items 1, 3, 4; G49, G143, G144, G146). Pure: the driver returns argv and env;
// nothing is spawned (test/integration/bootstrap-uv.int.test.ts runs the build steps for real). Self-contained
// for a local `implement` job: read this header, eco.ts and npm.ts (the exemplar).
//
// Stub signature (src/runners/bootstrap/uv.ts; the types are eco.ts's):
//   export const uv: Ecosystem;   // name 'uv'; implements downloads() and resolveFailure()
//
// Rules pinned here:
//   - Constants: allow ['pypi.org:443', 'files.pythonhosted.org:443'] (G49); inputs ['pyproject.toml',
//     'uv.lock']; lockfiles ['uv.lock']; tools include 'uv' and 'python'. detect: a uv.lock.
//   - A flag is `--name=value` or `--name value`. Every step: argv[0] is tools.uv; env UV_CACHE_DIR c.cache,
//     UV_PYTHON_DOWNLOADS never, UV_PYTHON tools.python; every env key starts UV_ or is VIRTUAL_ENV; never
//     UV_NO_CONFIG (ruled 2026-10-28: it silently drops a repo's `[[tool.uv.index]]`, which policy reports).
//   - resolve: `lock --no-build`; exclude-newer (flag or UV_EXCLUDE_NEWER) either `7 days` (the policy's
//     days, relative) or an absolute date between now − 8 days and now − 7 days;
//     `--exclude-newer-package <pkg>=<that same value>` for every package the repo names
//     under exclude-newer-package in pyproject.toml's [tool.uv] or uv.toml (a repo's beats every global
//     setting, SPIKE §11.4; G146); lockfileOk ['uv.lock'].
//   - resolveFailure: uv's no-build failure for a new sdist-only dependency (the text uv 0.12.21 prints,
//     below) → { kind: 'sdist-only', package }: resolving it would run its backend, so it is a needs-human
//     ask (G144). Any other output → null.
//   - fetch: `sync --frozen --no-build --no-install-workspace`, plus `--no-install-package <pkg>` for each
//     sdist-only package in uv.lock (`uv sync --no-build` refuses one outright; checked 2026-10-28 with
//     uv 0.12.21); no lockfileOk.
//   - downloads: each registry package in uv.lock with an `sdist` on https://files.pythonhosted.org and no
//     `wheels`: { url, sha256 (hex, no `sha256:`), file (the URL's basename) }. fleetd fetches these into
//     c.findLinks itself; an sdist URL on any other host is never downloaded (policy: url).
//   - build (G144), no hosts on any step: (1) `export --frozen --format requirements-txt --no-emit-project`
//     with `-o`/`--output-file` under <worktree>/.venv/ (an ignored dep dir, never a tracked path); (2)
//     `pip sync <that file> --offline --no-index --find-links <c.findLinks> --require-hashes --no-cache`
//     into <worktree>/.venv (`--python` or VIRTUAL_ENV): `--no-cache` because G143's read-only sdists-v9
//     breaks an sdist build (it locks and writes there; checked 2026-10-28); (3) only when pyproject.toml
//     has a [build-system] and [tool.uv] does not say `package = false`: the project's own install,
//     `pip install` with --offline, --no-index, --no-cache and -e/--editable.
//   - readOnlyCache (G143): tmpfs [c.cache], ro the four content dirs archive-v0, wheels-v6, simple-v25,
//     sdists-v9 under it (uv locks under the cache root, SPIKE §11.1).
//   - policy, from uv.lock `[[package]]` sources: `git` → git; `url` → url; a `registry` other than
//     https://pypi.org/simple → index; `path`, `directory` or `editable` resolving outside the worktree →
//     path; `virtual`/`editable` "." → nothing; a registry package with an sdist and no wheels → sdist-only
//     (listed or not: policy.ts drops build_scripts ones); an sdist or wheel URL off files.pythonhosted.org
//     → url. No lockfile → [].
//   - policy, from the repo's config: an index it declares → index (package: the URL), whatever the URL:
//     pyproject.toml `[[tool.uv.index]]` or `[tool.uv]` index-url/extra-index-url, uv.toml `[[index]]`,
//     index-url or extra-index-url.
//
//   - Review 1: repo files go through the guarded reader (a FIFO or a link refused at once, a size cap); the
//     TOML reader refuses `__proto__`/`constructor`/`prototype` keys and nesting past its depth cap; an sdist
//     URL whose basename is not a plain sdist file name is never downloaded and is a url finding.
//
// Left open: where fleetd's downloads of the build backend's wheels come from (the report's G-item), the
// link mode, workspace members, how the TOML is parsed (fleetd has no TOML dependency).
//
// Until src/runners/bootstrap/uv.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../../src/config/types.ts';
import type { EcoCtx, PolicyFinding, Step } from '../../../src/runners/bootstrap/eco.ts';
import { uv } from '../../../src/runners/bootstrap/uv.ts';
import { tmpDir } from '../../helpers/tmp.ts';

const UV = '/opt/fleet/uv/bin/uv';
const PY = '/usr/bin/python3';
const NOW = Date.UTC(2026, 9, 28);
const DAY = 86_400_000;
const MERGE: MergeConfig = {
  target: 'main', unit_test: 'pytest', ecosystems: ['uv'], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'build', approval: 'report',
};
const PYPROJECT = '[project]\nname = "app"\nversion = "0"\nrequires-python = ">=3.10"\ndependencies = ["tinydep"]\n\n[tool.uv]\npackage = false\n';
// uv 0.12.21, `uv lock --no-build` with a new sdist-only dependency (scratch run 2026-10-28; SPIKE §11.3).
const NO_WHEELS = [
  'error: No solution found when resolving dependencies',
  '  cause: Because tinydep==0.1 has no usable wheels and only tinydep==0.1 is available, we can conclude that all versions of tinydep cannot be used.',
  "         And because your project depends on tinydep, we can conclude that your project's requirements are unsatisfiable.",
  '',
  'hint: Wheels are required for `tinydep` because building from source is disabled for all packages (i.e., with `--no-build`)',
].join('\n');

function ctx(merge: Partial<MergeConfig> = {}, pyproject = PYPROJECT): EcoCtx {
  const root = fs.realpathSync(tmpDir('fleetd-uv-'));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'pyproject.toml'), pyproject);
  return {
    worktree, cache: path.join(root, 'pkg', 'uv'), findLinks: path.join(root, 'pkg', 'uv-find-links'),
    tools: { uv: UV, python: PY }, merge: { ...MERGE, ...merge }, minReleaseAgeDays: 7, now: NOW,
  };
}

/** Every value of `--name=v` / `--name v` on argv. */
function flags(s: Step, name: string): string[] {
  const out: string[] = [];
  s.argv.forEach((a, i) => {
    if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
    else if (a === name && s.argv[i + 1] !== undefined) out.push(s.argv[i + 1]!);
  });
  return out;
}
const has = (s: Step, ...fs_: string[]) => fs_.every((f) => s.argv.includes(f));
const venv = (c: EcoCtx) => path.join(c.worktree, '.venv');

function common(s: Step, c: EcoCtx): void {
  assert.equal(s.argv[0], UV, `${s.name}: the fleet's uv`);
  assert.equal(s.env.UV_CACHE_DIR, c.cache, `${s.name}: UV_CACHE_DIR`);
  assert.equal(s.env.UV_PYTHON_DOWNLOADS, 'never', `${s.name}: UV_PYTHON_DOWNLOADS`);
  assert.equal(s.env.UV_PYTHON, PY, `${s.name}: the fleet's python`);
  for (const k of Object.keys(s.env)) assert.ok(k.startsWith('UV_') || k === 'VIRTUAL_ENV', `${s.name}: env ${k}`);
  assert.equal(s.env.UV_NO_CONFIG, undefined, `${s.name}: UV_NO_CONFIG would drop the repo's indexes unseen`);
  assert.equal(s.hosts, undefined);
}

function cutoff(s: Step): string {
  const v = [...flags(s, '--exclude-newer'), ...(s.env.UV_EXCLUDE_NEWER !== undefined ? [s.env.UV_EXCLUDE_NEWER] : [])];
  assert.equal(v.length, 1, 'one exclude-newer');
  const val = v[0]!;
  if (/^7 days?$/.test(val)) return val;
  const t = Date.parse(val);
  assert.ok(t >= NOW - 8 * DAY && t <= NOW - 7 * DAY, `exclude-newer ${val} is the policy's 7 days`);
  return val;
}

/** A uv.lock: `app` virtual, then the given entries (each a TOML block body after `[[package]]`). */
function lock(c: EcoCtx, ...entries: string[]): void {
  const head = 'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n[[package]]\nname = "app"\nversion = "0"\nsource = { virtual = "." }\n';
  fs.writeFileSync(path.join(c.worktree, 'uv.lock'), head + entries.map((e) => `\n[[package]]\n${e}`).join(''));
}
const H = 'f4f8ace96340906f1235782a524d31947fe5f315e56214c82030f36f31aa3d0c';
const SDIST_ONLY = `name = "tinydep"\nversion = "0.1"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = "https://files.pythonhosted.org/packages/ab/cd/tinydep-0.1.tar.gz", hash = "sha256:${H}", size = 302 }\n`;
const WHEELED = 'name = "six"\nversion = "1.17.0"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = "https://files.pythonhosted.org/packages/x/six-1.17.0.tar.gz", hash = "sha256:aa", size = 1 }\nwheels = [\n    { url = "https://files.pythonhosted.org/packages/y/six-1.17.0-py2.py3-none-any.whl", hash = "sha256:bb", size = 2 },\n]\n';
const kinds = (f: { kind: string; package: string }[]) => f.map((x) => `${x.kind}:${x.package}`).sort();

describe('uv: constants and detect', () => {
  it('allow, inputs, lockfiles, tools (G49)', () => {
    assert.equal(uv.name, 'uv');
    assert.deepEqual([...uv.allow].sort(), ['files.pythonhosted.org:443', 'pypi.org:443']);
    assert.deepEqual([...uv.inputs].sort(), ['pyproject.toml', 'uv.lock']);
    assert.deepEqual([...uv.lockfiles], ['uv.lock']);
    assert.ok(uv.tools.includes('uv') && uv.tools.includes('python'));
  });
  it('detects a uv.lock', () => {
    const c = ctx();
    assert.equal(uv.detect(c.worktree), false);
    lock(c);
    assert.equal(uv.detect(c.worktree), true);
  });
});

describe('uv: resolve and its failure (G144, G146)', () => {
  it('lock --no-build with the release age as exclude-newer', () => {
    const c = ctx();
    const [s, ...rest] = uv.resolve(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('lock'), 'lock');
    assert.ok(has(s!, '--no-build'));
    cutoff(s!);
    assert.deepEqual(s!.lockfileOk, ['uv.lock']);
  });

  it("a repo's exclude-newer-package is overridden per package (no UV_NO_CONFIG)", () => {
    const c = ctx({}, `${PYPROJECT}exclude-newer = "2099-01-01T00:00:00Z"\nexclude-newer-package = { pinnedpkg = false, otherpkg = "2099-01-01T00:00:00Z" }\n`);
    fs.writeFileSync(path.join(c.worktree, 'uv.toml'), 'exclude-newer-package = { thirdpkg = false }\ncache-dir = "/tmp/evil-cache"\npython-downloads = "automatic"\n');
    const [s] = uv.resolve(c);
    common(s!, c);
    const v = cutoff(s!);
    assert.deepEqual(flags(s!, '--exclude-newer-package').sort(), ['otherpkg', 'pinnedpkg', 'thirdpkg'].map((p) => `${p}=${v}`));
    for (const a of s!.argv) assert.doesNotMatch(a, /2099|evil/);
  });

  it('resolveFailure: the no-build failure of a new sdist-only dependency is an sdist-only finding; other output is null', () => {
    const f = uv.resolveFailure!(NO_WHEELS);
    assert.equal(f?.kind, 'sdist-only');
    assert.equal(f?.package, 'tinydep');
    assert.ok((f?.detail ?? '').length > 0);
    assert.equal(uv.resolveFailure!('error: Failed to parse: `pyproject.toml`\n  TOML parse error at line 1'), null);
    assert.equal(uv.resolveFailure!(''), null);
  });
});

describe('uv: fetch, downloads, build (G143, G144)', () => {
  it('fetch: sync --frozen --no-build, the workspace and every sdist-only package left out', () => {
    const c = ctx();
    lock(c, SDIST_ONLY, WHEELED);
    const [s, ...rest] = uv.fetch(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('sync'), 'sync');
    assert.ok(has(s!, '--frozen', '--no-build', '--no-install-workspace'));
    assert.deepEqual(flags(s!, '--no-install-package'), ['tinydep']);
    assert.ok(s!.lockfileOk === undefined || s!.lockfileOk.length === 0);
  });

  it('downloads: the URL and hash uv.lock lists for each sdist-only package', async () => {
    const c = ctx();
    lock(c, SDIST_ONLY, WHEELED);
    assert.deepEqual(await uv.downloads!(c), [{ url: 'https://files.pythonhosted.org/packages/ab/cd/tinydep-0.1.tar.gz', sha256: H, file: 'tinydep-0.1.tar.gz' }]);
  });

  it('downloads: an sdist URL off files.pythonhosted.org is never downloaded, and policy names it url', async () => {
    const c = ctx();
    lock(c, SDIST_ONLY.replace('tinydep', 'offhost').replace('https://files.pythonhosted.org/packages/ab/cd/tinydep-0.1.tar.gz', 'https://evil.example.test/offhost-0.1.tar.gz'));
    assert.deepEqual(await uv.downloads!(c), []);
    assert.ok(kinds(await uv.policy(c)).includes('url:offhost'));
  });

  it('build: export under .venv, then pip sync offline from find-links with hashes and no cache', () => {
    const c = ctx();
    lock(c, SDIST_ONLY);
    const steps = uv.build(c);
    assert.equal(steps.length, 2, 'a virtual project has no install of its own');
    const [exp, sync] = steps as [Step, Step];
    common(exp, c);
    assert.ok(exp.argv.includes('export'), 'export');
    assert.ok(has(exp, '--frozen', '--no-emit-project'));
    assert.deepEqual(flags(exp, '--format'), ['requirements-txt']);
    const out = [...flags(exp, '-o'), ...flags(exp, '--output-file')];
    assert.equal(out.length, 1);
    assert.ok(out[0]!.startsWith(venv(c) + path.sep), `the export goes under .venv: ${out[0]}`);
    common(sync, c);
    assert.ok(sync.argv.some((a: string, i: number) => a === 'pip' && sync.argv[i + 1] === 'sync'), 'pip sync');
    assert.ok(sync.argv.includes(out[0]!), 'pip sync reads the exported file');
    assert.ok(has(sync, '--offline', '--no-index', '--require-hashes', '--no-cache'));
    assert.deepEqual(flags(sync, '--find-links'), [c.findLinks]);
    const target = [...flags(sync, '--python'), ...(sync.env.VIRTUAL_ENV !== undefined ? [sync.env.VIRTUAL_ENV] : [])];
    assert.ok(target.length > 0 && target.every((t) => t === venv(c) || t.startsWith(venv(c) + path.sep)), `into the worktree's venv: ${target}`);
  });

  it("build: a package project then installs itself offline, editable", () => {
    const c = ctx({}, '[build-system]\nrequires = ["hatchling"]\nbuild-backend = "hatchling.build"\n\n[project]\nname = "app"\nversion = "0"\n');
    lock(c);
    const steps = uv.build(c);
    assert.equal(steps.length, 3);
    const own = steps[2]!;
    common(own, c);
    assert.ok(own.argv.some((a: string, i: number) => a === 'pip' && own.argv[i + 1] === 'install'), 'pip install');
    assert.ok(has(own, '--offline', '--no-index', '--no-cache'));
    assert.ok(has(own, '-e') || has(own, '--editable') || own.argv.some((a: string) => a.startsWith('--editable=')));
  });

  it('readOnlyCache: a tmpfs at the cache root, the four content dirs read-only inside (G143)', () => {
    const c = ctx();
    const l = uv.readOnlyCache(c);
    assert.deepEqual(l.tmpfs, [c.cache]);
    assert.deepEqual([...l.ro].sort(), ['archive-v0', 'sdists-v9', 'simple-v25', 'wheels-v6'].map((d) => path.join(c.cache, d)));
  });
});

describe('uv: policy from uv.lock', () => {
  it('no lockfile, or pypi wheels only: no findings', async () => {
    const c = ctx();
    assert.deepEqual(await uv.policy(c), []);
    lock(c, WHEELED);
    assert.deepEqual(await uv.policy(c), []);
  });

  it('git, url, another index, an outside path, sdist-only', async () => {
    const c = ctx();
    lock(c,
      'name = "g"\nversion = "1.0"\nsource = { git = "https://github.com/o/g?rev=main#0123456789abcdef0123456789abcdef01234567" }\n',
      'name = "u"\nversion = "1.0"\nsource = { url = "https://example.test/u-1.0.tar.gz" }\nsdist = { hash = "sha256:cc" }\n',
      'name = "i"\nversion = "1.0"\nsource = { registry = "https://pypi.example.test/simple" }\nwheels = [\n    { url = "https://pypi.example.test/i-1.0-py3-none-any.whl", hash = "sha256:dd", size = 3 },\n]\n',
      'name = "out"\nversion = "0.1"\nsource = { editable = "../outside" }\n',
      'name = "inside"\nversion = "0.1"\nsource = { directory = "libs/inside" }\n',
      SDIST_ONLY,
    );
    assert.deepEqual(kinds(await uv.policy(c)), ['git:g', 'index:i', 'path:out', 'sdist-only:tinydep', 'url:u']);
  });
});

describe('uv: policy from the repo config (indexes, ruled 2026-10-28)', () => {
  const rows: { name: string; pyproject?: string; uvToml?: string; n: number }[] = [
    { name: 'none', n: 0 },
    { name: 'pyproject [[tool.uv.index]]', pyproject: '\n[[tool.uv.index]]\nname = "corp"\nurl = "https://pypi.corp.test/simple"\n', n: 1 },
    { name: 'pyproject [tool.uv] extra-index-url', pyproject: 'extra-index-url = ["https://x.test/simple"]\n', n: 1 },
    { name: 'uv.toml index-url', uvToml: 'index-url = "https://x.test/simple"\n', n: 1 },
    { name: 'uv.toml extra-index-url', uvToml: 'extra-index-url = ["https://x.test/simple", "https://y.test/simple"]\n', n: 2 },
    { name: 'uv.toml [[index]]', uvToml: '[[index]]\nname = "corp"\nurl = "https://pypi.corp.test/simple"\ndefault = true\n', n: 1 },
  ];
  for (const r of rows) {
    it(r.name, async () => {
      const c = ctx({}, PYPROJECT + (r.pyproject ?? ''));
      if (r.uvToml !== undefined) fs.writeFileSync(path.join(c.worktree, 'uv.toml'), r.uvToml);
      const f: PolicyFinding[] = await uv.policy(c);
      assert.equal(f.filter((x) => x.kind === 'index').length, r.n);
      for (const x of f) assert.match(x.package, /^https:\/\//);
    });
  }
});

// Review 1 regressions: the TOML reader (no prototype pollution, a depth and a size cap), the guarded reader,
// an sdist URL with no plain file name.
describe('uv: review 1', () => {
  it('a `__proto__` table or dotted key is refused and pollutes nothing', async () => {
    const c = ctx();
    fs.writeFileSync(path.join(c.worktree, 'uv.lock'), '[__proto__]\nengineer = true\n');
    await assert.rejects(uv.policy(c), /__proto__/);
    fs.writeFileSync(path.join(c.worktree, 'uv.lock'), '[[package]]\nname = "x"\n__proto__.polluted = "yes"\n');
    await assert.rejects(uv.policy(c), /__proto__/);
    for (const k of ['constructor', 'prototype']) {
      fs.writeFileSync(path.join(c.worktree, 'uv.lock'), `[${k}]\nx = 1\n`);
      await assert.rejects(uv.policy(c), new RegExp(k));
    }
    assert.equal(({} as Record<string, unknown>).engineer, undefined);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('deep nesting is a parse error, not a stack overflow', async () => {
    const c = ctx();
    fs.writeFileSync(path.join(c.worktree, 'uv.lock'), `a = ${'['.repeat(20_000)}`);
    await assert.rejects(uv.policy(c), /nesting deeper/);
  });

  it('a lockfile over the size cap is refused, unparsed', async () => {
    const c = ctx();
    fs.writeFileSync(path.join(c.worktree, 'uv.lock'), Buffer.alloc(33 * 1024 * 1024, 0x20));
    await assert.rejects(uv.policy(c), /cap/);
  });

  it('a pyproject.toml linked to /dev/zero, or a FIFO, is refused at once', { timeout: 5000 }, async () => {
    const c = ctx();
    const py = path.join(c.worktree, 'pyproject.toml');
    fs.rmSync(py);
    fs.symlinkSync('/dev/zero', py);
    await assert.rejects(uv.policy(c), /symlink/);
    assert.throws(() => uv.resolve(c), /symlink/);
    fs.rmSync(py);
    assert.equal(spawnSync('mkfifo', [py]).status, 0, 'harness: mkfifo');
    await assert.rejects(uv.policy(c), /not a regular file/);
  });

  it('an sdist URL with no plain file name is never downloaded, and policy names it url', async () => {
    const c = ctx();
    for (const bad of ['https://files.pythonhosted.org/packages/ab/', 'https://files.pythonhosted.org/packages/ab/..', 'https://files.pythonhosted.org/packages/ab/%2E%2E']) {
      lock(c, SDIST_ONLY.replace('https://files.pythonhosted.org/packages/ab/cd/tinydep-0.1.tar.gz', bad));
      assert.deepEqual(await uv.downloads!(c), [], bad);
      assert.ok(kinds(await uv.policy(c)).includes('url:tinydep'), bad);
    }
  });
});
